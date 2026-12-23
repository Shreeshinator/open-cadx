#!/usr/bin/env python3
"""Smoke test for backend/server.py. Run from repo root: python3 backend/test_smoke.py"""
import json
import math
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

BACKEND = Path(__file__).resolve().parent
SERVER = BACKEND / "server.py"
ROOT = BACKEND.parent
PORT = 18765
BASE = "http://127.0.0.1:%d" % PORT

PLATE_CODE = (
    "import build123d as bd\n"
    "result = bd.Box(100, 60, 8) - bd.Pos(0, 0, 0) * bd.Cylinder(3, 20)\n"
)

GEAR_CODE = (
    "import build123d as bd, math\n"
    "pts = []\n"
    "teeth, ro, ri = 12, 30, 24\n"
    "for i in range(teeth):\n"
    "    for frac, r in [(0, ri), (0.25, ri), (0.35, ro), (0.6, ro), (0.7, ri)]:\n"
    "        a = 2 * math.pi * (i + frac) / teeth\n"
    "        pts.append((r * math.cos(a), r * math.sin(a)))\n"
    "result = bd.extrude(bd.Polygon(*pts), amount=5, both=True) - bd.Cylinder(8, 20)\n"
)


def request(method, path, obj=None):
    data = json.dumps(obj).encode() if obj is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method,
                                   headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=180) as resp:
            return resp.status, resp.read(), resp.headers
    except urllib.error.HTTPError as e:
        return e.code, e.read(), e.headers


def request_json(method, path, obj=None):
    status, body, headers = request(method, path, obj)
    return status, json.loads(body.decode()), headers


def approx(a, b, tol=0.01):
    return abs(a - b) <= max(tol, abs(b) * tol)


def main():
    proc = subprocess.Popen(
        [sys.executable, str(SERVER), "--port", str(PORT)],
        cwd=str(ROOT),
    )
    try:
        # Wait for /health
        deadline = time.time() + 60
        health = None
        while time.time() < deadline:
            if proc.poll() is not None:
                raise RuntimeError("server exited early rc=%s" % proc.returncode)
            try:
                status, health, _ = request_json("GET", "/health")
                if status == 200 and health.get("ok"):
                    break
            except Exception:
                pass
            time.sleep(0.5)
        assert health and health.get("ok"), "health failed: %r" % health
        assert health.get("service") == "opencadx-build123d", health
        print("PASS health %s build123d=%s busy=%s" % (health, health.get("build123d"), health.get("busy")))

        # /build plate with hole: 100x60x8 centred, vol 48000-pi*9*8
        status, obj, _ = request_json("POST", "/build", {"code": PLATE_CODE})
        assert status == 200 and obj.get("ok"), (status, obj)
        mesh = obj["mesh"]
        bb = mesh["bbox"]
        for got, exp in zip(bb["min"], [-50, -30, -4]):
            assert approx(got, exp, 1e-6), ("bbox min", bb)
        for got, exp in zip(bb["max"], [50, 30, 4]):
            assert approx(got, exp, 1e-6), ("bbox max", bb)
        expected_vol = 48000 - math.pi * 9 * 8
        assert approx(mesh["volume"], expected_vol, 0.01), (mesh["volume"], expected_vol)
        assert mesh["vertices"] and mesh["triangles"], "empty mesh"
        print("PASS build plate bbox=%s volume=%.2f buildMs=%s" % (bb, mesh["volume"], obj.get("buildMs")))

        # /export step
        status, body, headers = request("POST", "/export", {"code": PLATE_CODE, "format": "step"})
        assert status == 200, (status, body[:200])
        assert body.startswith(b"ISO-10303-21"), body[:60]
        print("PASS export step bytes=%d content-disposition=%s" % (len(body), headers.get("Content-Disposition")))

        # /export stl
        status, body, headers = request("POST", "/export", {"code": PLATE_CODE, "format": "stl"})
        assert status == 200 and len(body) > 0, (status, len(body))
        print("PASS export stl bytes=%d" % len(body))

        # /generate without llm -> 400
        status, obj, _ = request_json("POST", "/generate", {"prompt": "a box"})
        assert status == 400 and not obj.get("ok") and "LLM not configured" in obj.get("error", ""), (status, obj)
        print("PASS generate without llm -> 400 %s" % obj.get("error"))

        # polygon extrude gear -> volume > 0
        status, obj, _ = request_json("POST", "/build", {"code": GEAR_CODE})
        assert status == 200 and obj.get("ok"), (status, obj)
        assert obj["mesh"]["volume"] > 0, obj["mesh"]["volume"]
        print("PASS gear polygon extrude volume=%.2f bbox=%s" % (obj["mesh"]["volume"], obj["mesh"]["bbox"]))

        # bad code -> 422 (extra guard)
        status, obj, _ = request_json("POST", "/build", {"code": "raise ValueError('boom')"})
        assert status == 422 and not obj.get("ok"), (status, obj)
        print("PASS bad code -> 422 %s" % str(obj.get("error"))[:120])

        print("ALL PASS")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except Exception:
            proc.kill()
            proc.wait(timeout=10)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print("FAIL: %s: %s" % (type(e).__name__, e), file=sys.stderr)
        sys.exit(1)
