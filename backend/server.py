#!/usr/bin/env python3
"""OpenCadX local build123d backend (stdlib + build123d only).

Binds loopback by default. Executes build123d code in a subprocess by
design -- only run/trust code you intend to execute locally.
"""
import argparse
import json
import os
import platform
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

SERVICE = "opencadx-build123d"
PROMPT_PATH = Path(__file__).with_name("prompt_build123d.txt")
BUILD_LOCK = threading.Lock()
_BUILD123D_VERSION = "unset"  # cached sentinel; see get_build123d_version()


class BuildError(Exception):
    pass


def get_build123d_version():
    global _BUILD123D_VERSION
    if _BUILD123D_VERSION != "unset":
        return _BUILD123D_VERSION
    version = None
    try:
        import build123d as bd
        version = getattr(bd, "__version__", None)
        if not version:
            try:
                import importlib.metadata as md
                version = md.version("build123d")
            except Exception:
                version = None
    except Exception:
        version = None
    _BUILD123D_VERSION = version
    return version


def build_timeout():
    raw = os.environ.get("OCX_BUILD_TIMEOUT", "120")
    try:
        val = float(raw)
    except (TypeError, ValueError):
        val = 120.0
    return val


def fmt_secs(val):
    return str(int(val)) if float(val).is_integer() else str(val)


RUNNER_SOURCE = r'''
import contextlib
import json
import sys
import traceback

import build123d as bd

user_path = sys.argv[1]
mode = sys.argv[2] if len(sys.argv) > 2 else "mesh"
out_path = sys.argv[3] if len(sys.argv) > 3 else ""


def unwrap(obj):
    for _ in range(5):
        if obj is not None and hasattr(obj, "tessellate") and hasattr(obj, "volume"):
            return obj
        if obj is not None and hasattr(obj, "shape"):
            obj = obj.shape
            continue
        break
    return obj


def vec_xyz(v):
    try:
        return [float(v.X), float(v.Y), float(v.Z)]
    except Exception:
        t = tuple(v)
        return [float(t[0]), float(t[1]), float(t[2])]


def main():
    with open(user_path, "r", encoding="utf-8") as f:
        code = f.read()
    ns = {"__name__": "__main__", "bd": bd}
    # Keep user prints off stdout so the final JSON line is the only stdout line.
    with contextlib.redirect_stdout(sys.stderr):
        exec(compile(code, user_path, "exec"), ns)

    candidate = None
    found = False
    for key in ("result", "part", "shape"):
        if key in ns:
            candidate = ns[key]
            found = True
            break
    if not found:
        for key in ("build", "model"):
            fn = ns.get(key)
            if callable(fn):
                candidate = fn()
                found = True
                break
    if not found:
        raise ValueError(
            "No result found: define result/part/shape at top level, "
            "or a build()/model() callable returning a shape"
        )

    shape = unwrap(candidate)
    if shape is None or not hasattr(shape, "tessellate") or not hasattr(shape, "volume"):
        raise TypeError(
            "Result must be a build123d shape with .tessellate() and .volume; "
            "got %r" % (type(shape),)
        )

    if mode in ("step", "stl"):
        if mode == "step":
            bd.export_step(shape, out_path)
        else:
            bd.export_stl(shape, out_path)
        print(json.dumps({"ok": True, "mode": mode}, separators=(",", ":")))
        return

    vol = shape.volume
    if callable(vol):
        vol = vol()
    vol = float(vol)

    tol = 0.1
    verts = tris = None
    for _ in range(4):
        verts, tris = shape.tessellate(tol)
        if len(tris) <= 300000:
            break
        tol *= 3

    flat_v = []
    for v in verts:
        flat_v.extend(vec_xyz(v))
    flat_t = []
    for t in tris:
        flat_t.extend(int(i) for i in t)

    bb = shape.bounding_box()
    mesh = {
        "vertices": flat_v,
        "triangles": flat_t,
        "bbox": {"min": vec_xyz(bb.min), "max": vec_xyz(bb.max)},
        "volume": vol,
    }
    print(json.dumps({"ok": True, "mesh": mesh}, separators=(",", ":")))


try:
    main()
except Exception as e:
    tb = traceback.format_exc()
    payload = {"ok": False, "error": "%s: %s" % (type(e).__name__, e), "traceback": tb[-4000:]}
    print(json.dumps(payload, separators=(",", ":")))
    sys.exit(1)
'''


def _run_subprocess(code, mode, out_name=None):
    """Run code in subprocess under BUILD_LOCK. Returns (payload, out_bytes, build_ms)."""
    timeout = build_timeout()
    start = time.time()
    with BUILD_LOCK:
        with tempfile.TemporaryDirectory(prefix="opencadx-build-") as td:
            td = Path(td)
            user_path = td / "user.py"
            runner_path = td / "runner.py"
            out_path = td / out_name if out_name else None
            user_path.write_text(code, encoding="utf-8")
            runner_path.write_text(RUNNER_SOURCE, encoding="utf-8")
            cmd = [sys.executable, str(runner_path), str(user_path), mode,
                   str(out_path) if out_path else ""]
            try:
                proc = subprocess.run(
                    cmd, capture_output=True, text=True, timeout=timeout, cwd=str(td)
                )
            except subprocess.TimeoutExpired:
                raise BuildError("Build timed out after %ss" % fmt_secs(timeout))
            build_ms = int(round((time.time() - start) * 1000))
            # Runner prints exactly one JSON line (last non-empty stdout line).
            stdout_lines = [ln for ln in (proc.stdout or "").splitlines() if ln.strip()]
            payload = None
            if stdout_lines:
                try:
                    payload = json.loads(stdout_lines[-1])
                except Exception:
                    payload = None
            if payload is None:
                err = (proc.stderr or "").strip()[-2000:]
                raise BuildError(err or "Build subprocess produced no output (exit %s)" % proc.returncode)
            if not payload.get("ok"):
                err = str(payload.get("error") or "Build failed")
                tb = str(payload.get("traceback") or "").strip()
                if tb:
                    # Keep message concise but include tail of traceback.
                    tail = "\n".join(tb.splitlines()[-6:])
                    if tail and tail not in err:
                        err = err + "\n" + tail
                raise BuildError(err)
            out_bytes = None
            if out_path is not None:
                if not out_path.exists():
                    raise BuildError("Export produced no file")
                out_bytes = out_path.read_bytes()
            return payload, out_bytes, build_ms


def build_mesh(code):
    payload, _b, build_ms = _run_subprocess(code, "mesh")
    return payload["mesh"], build_ms


def export_bytes(code, fmt):
    _payload, data, _ms = _run_subprocess(code, fmt, out_name=("opencadx." + fmt))
    return data


def load_system_prompt():
    try:
        return PROMPT_PATH.read_text(encoding="utf-8").strip()
    except Exception:
        return (
            "You are a CAD modeler. Reply ONLY with one ```python fenced block. "
            "Code must `import build123d as bd` and define top-level "
            "`result = <shape>` in algebra mode (bd.Box/Cylinder/Sphere, "
            "bd.Pos(...)*shape, + - & operators). Units mm, +Z up."
        )


def extract_code(text):
    if not text:
        return None
    import re
    blocks = re.findall(r"```(?:python|py)?[ \t]*\r?\n(.*?)```", text, flags=re.DOTALL | re.IGNORECASE)
    for blk in blocks:
        if "bd." in blk or "result" in blk:
            return blk.strip()
    # Unfenced fallback: take from first import/result line.
    lines = text.splitlines()
    start = None
    for i, line in enumerate(lines):
        if "import build123d" in line or "result" in line and ("=" in line):
            start = i
            break
        if start is None and "bd.Box" in line:
            # Remember as possible start only if no import/result found earlier;
            # simpler: treat as start if nothing earlier.
            start = i
            break
    if start is not None:
        snippet = "\n".join(lines[start:]).strip()
        # Strip a trailing fence if present.
        snippet = re.sub(r"```\s*$", "", snippet).strip()
        return snippet or None
    return None


class Handler(BaseHTTPRequestHandler):
    server_version = "OpenCadXBackend/1.0"

    def log_message(self, fmt, *args):
        pass

    # -- helpers ---------------------------------------------------------
    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers",
                         "Content-Type, Authorization, X-OpenCadX-Session")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

    def send_json(self, status, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self._cors()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_error_json(self, status, message):
        self.send_json(status, {"ok": False, "error": str(message)})

    def read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length > 0 else b""
        if not raw.strip():
            return {}
        return json.loads(raw.decode("utf-8"))

    # -- routing ---------------------------------------------------------
    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _path(self):
        return urlparse(self.path).path

    def do_GET(self):
        path = self._path()
        if path == "/health":
            version = get_build123d_version()
            obj = {
                "ok": True,
                "service": SERVICE,
                "build123d": version,
                "python": platform.python_version(),
                "busy": BUILD_LOCK.locked(),
            }
            if version is None:
                obj["hint"] = "build123d not installed; run: pip install build123d"
            self.send_json(200, obj)
        elif path in ("/build", "/export", "/generate"):
            self.send_error_json(405, "Method not allowed: use POST %s" % path)
        else:
            self.send_error_json(404, "Not found: %s" % path)

    def _method_not_allowed(self):
        path = self._path()
        if path in ("/health", "/build", "/export", "/generate"):
            self.send_error_json(405, "Method not allowed: %s %s" % (self.command, path))
        else:
            self.send_error_json(404, "Not found: %s" % path)

    do_PUT = _method_not_allowed
    do_DELETE = _method_not_allowed
    do_PATCH = _method_not_allowed

    def do_POST(self):
        path = self._path()
        if path not in ("/build", "/export", "/generate"):
            self.send_error_json(404, "Not found: %s" % path)
            return
        try:
            data = self.read_json()
        except Exception as e:
            self.send_error_json(400, "Invalid JSON: %s" % e)
            return
        if not isinstance(data, dict):
            self.send_error_json(400, "JSON body must be an object")
            return
        if path == "/build":
            self._handle_build(data)
        elif path == "/export":
            self._handle_export(data)
        else:
            self._handle_generate(data)

    # -- endpoints -------------------------------------------------------
    @staticmethod
    def _code_from(data):
        code = data.get("code")
        if not isinstance(code, str) or not code.strip():
            return None
        return code

    def _handle_build(self, data):
        code = self._code_from(data)
        if code is None:
            self.send_error_json(400, "code is required (non-empty string)")
            return
        try:
            mesh, build_ms = build_mesh(code)
        except BuildError as e:
            self.send_error_json(422, str(e))
            return
        except Exception as e:
            self.send_error_json(422, "%s: %s" % (type(e).__name__, e))
            return
        self.send_json(200, {"ok": True, "mesh": mesh, "buildMs": build_ms})

    def _handle_export(self, data):
        code = self._code_from(data)
        if code is None:
            self.send_error_json(400, "code is required (non-empty string)")
            return
        fmt = data.get("format")
        if not isinstance(fmt, str) or fmt.lower() not in ("step", "stl"):
            self.send_error_json(400, "format must be \"step\" or \"stl\"")
            return
        fmt = fmt.lower()
        try:
            blob = export_bytes(code, fmt)
        except BuildError as e:
            self.send_error_json(422, str(e))
            return
        except Exception as e:
            self.send_error_json(422, "%s: %s" % (type(e).__name__, e))
            return
        ctype = "model/step" if fmt == "step" else "application/octet-stream"
        self.send_response(200)
        self._cors()
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Disposition",
                         'attachment; filename="opencadx.%s"' % fmt)
        self.send_header("Content-Length", str(len(blob)))
        self.end_headers()
        self.wfile.write(blob)

    def _handle_generate(self, data):
        prompt = data.get("prompt")
        if not isinstance(prompt, str) or not prompt.strip():
            self.send_error_json(400, "prompt is required (non-empty string)")
            return
        llm = data.get("llm")
        # apiKey optional: local endpoints (Ollama/LM Studio) often need none.
        if (not isinstance(llm, dict)
                or not isinstance(llm.get("endpoint"), str) or not llm.get("endpoint").strip()
                or not isinstance(llm.get("model"), str) or not llm.get("model").strip()):
            self.send_error_json(
                400, "LLM not configured: pass llm {endpoint, model, apiKey?}")
            return
        api_key = llm.get("apiKey").strip() if isinstance(llm.get("apiKey"), str) else ""

        endpoint = llm["endpoint"].strip().rstrip("/")
        if endpoint.endswith("/chat/completions"):
            endpoint = endpoint[: -len("/chat/completions")].rstrip("/")
        url = endpoint + "/chat/completions"
        payload = {
            "model": llm["model"].strip(),
            "temperature": 0.2,
            "messages": [
                {"role": "system", "content": load_system_prompt()},
                {"role": "user", "content": prompt},
            ],
        }
        req = urllib.request.Request(
            url,
            data=json.dumps(payload).encode("utf-8"),
            method="POST",
            headers={
                "Content-Type": "application/json",
                **({"Authorization": "Bearer %s" % api_key} if api_key else {}),
                "x-opencode-session": "opencadx-backend",
                "User-Agent": "opencadx-backend/1.0",
            },
        )
        try:
            with urllib.request.urlopen(req, timeout=120) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as e:
            snippet = ""
            try:
                snippet = e.read().decode("utf-8", errors="replace")[:500].strip()
            except Exception:
                snippet = str(e)[:500]
            self.send_error_json(502, "LLM %s: %s" % (e.code, snippet))
            return
        except Exception as e:
            self.send_error_json(502, "LLM request failed: %s" % e)
            return

        try:
            resp_obj = json.loads(raw)
            choices = resp_obj.get("choices") or []
            content = ""
            if choices:
                msg = choices[0].get("message") or {}
                c = msg.get("content", "")
                if isinstance(c, str):
                    content = c
                elif isinstance(c, list):
                    parts = []
                    for item in c:
                        if isinstance(item, dict):
                            parts.append(str(item.get("text") or item.get("content") or ""))
                        else:
                            parts.append(str(item))
                    content = "".join(parts)
                else:
                    content = str(c)
        except Exception as e:
            self.send_error_json(502, "LLM bad response: %s" % e)
            return

        code = extract_code(content)
        if not code:
            self.send_error_json(502, "LLM response contained no Python code")
            return
        try:
            mesh, _ms = build_mesh(code)
        except BuildError as e:
            self.send_json(422, {
                "ok": False,
                "error": "Generated code failed to build: %s" % e,
                "code": code,
            })
            return
        except Exception as e:
            self.send_json(422, {
                "ok": False,
                "error": "Generated code failed to build: %s: %s" % (type(e).__name__, e),
                "code": code,
            })
            return
        self.send_json(200, {"ok": True, "code": code, "source": "llm", "mesh": mesh})


def main():
    ap = argparse.ArgumentParser(description="OpenCadX local build123d backend")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8765)
    args = ap.parse_args()
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.daemon_threads = True
    print("%s listening on http://%s:%d" % (SERVICE, args.host, args.port), flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()
