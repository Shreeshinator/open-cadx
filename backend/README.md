# OpenCadX local build123d backend

A tiny local Python backend that mirrors the server-side "Deep Think" path:
it executes [build123d](https://github.com/gumyr/build123d) code in a
subprocess, returns a tessellated mesh (STEP/STL export is also supported),
and can ask an LLM (server-side, with your endpoint/key) to write build123d
code from a text prompt, then build it.

Stdlib only, plus build123d. No other dependencies.

## Run

```bash
pip install build123d          # or: pip install -r backend/requirements.txt
python3 backend/server.py      # binds 127.0.0.1:8765
```

Optional venv:

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install -r backend/requirements.txt
python3 backend/server.py --port 8765
```

Flags: `--host HOST` (default `127.0.0.1`), `--port PORT` (default `8765`).
Build timeout: env `OCX_BUILD_TIMEOUT` (seconds, default `120`).

Smoke test (from repo root):

```bash
python3 backend/test_smoke.py
```

## Endpoints

All JSON errors look like `{"ok":false,"error":"..."}` (400 bad request,
404 unknown path, 405 wrong method, 422 build error, 502 LLM failure).
CORS is wide open (`Access-Control-Allow-Origin: *`, headers
`Content-Type, Authorization, X-OpenCadX-Session`, methods `GET, POST, OPTIONS`)
because the workbench page may be served from a different local origin.

| Endpoint | Method | Body | Response |
| --- | --- | --- | --- |
| `/health` | GET | — | `{"ok":true,"service":"opencadx-build123d","build123d":"0.15.0","python":"3.12.x","busy":false}` (`build123d:null` + `hint` if build123d is missing) |
| `/build` | POST | `{"code": "..."}` | `{"ok":true,"mesh":{"vertices":[...flat floats],"triangles":[...flat ints],"bbox":{"min":[x,y,z],"max":[x,y,z]},"volume":123.4},"buildMs":123}` |
| `/export` | POST | `{"code":"...","format":"step"\|"stl"}` | Binary file bytes; `Content-Disposition: attachment; filename="opencadx.step"` (STEP `Content-Type: model/step`, STL `application/octet-stream`) |
| `/generate` | POST | `{"prompt":"...","llm":{"endpoint":"...","model":"...","apiKey":"..."}}` | `{"ok":true,"code":"<python>","source":"llm","mesh":{...}}`; 400 if `llm` missing/invalid; 502 on LLM HTTP error; 422 (with `code`) if generated code fails to build |

### Examples

```bash
curl -s http://127.0.0.1:8765/health

curl -s -X POST http://127.0.0.1:8765/build \
  -H 'Content-Type: application/json' \
  -d '{"code":"import build123d as bd\nresult = bd.Box(100, 60, 8) - bd.Pos(0,0,0) * bd.Cylinder(3, 20)"}'

curl -s -X POST http://127.0.0.1:8765/export \
  -H 'Content-Type: application/json' \
  -d '{"code":"import build123d as bd\nresult = bd.Box(10,10,10)","format":"step"}' \
  -o opencadx.step

curl -s -X POST http://127.0.0.1:8765/generate \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"a 40mm flange, 6mm thick, 4 holes","llm":{"endpoint":"https://example-llm/v1","model":"some-model","apiKey":"..."}}'
```

`/generate` normalises the endpoint (trailing `/` and a `/chat/completions`
suffix are stripped), then POSTs an OpenAI-style chat-completions request
with `temperature: 0.2`, the system prompt from `prompt_build123d.txt`, and
your prompt. It extracts the first fenced python block containing `bd.` or
`result` (falling back to unfenced text from the first `import build123d` /
`result =` line), then builds it via the same subprocess path as `/build`.

## Code contract

User/LLM code is executed in a subprocess: `import build123d as bd` is
preloaded, `bd` is seeded into the namespace, and the code is `exec`d.
Afterwards the result is picked in this order: `result`, `part`, `shape`,
then a `build()` / `model()` callable. Objects with `.shape` are unwrapped
to `.shape`; anything with `.tessellate` + `.volume` is used directly.
Tessellation starts at tolerance 0.1 and coarsens (x3, up to 4 tries) while
triangles exceed 300k. Builds are serialised with a lock (one kernel build
at a time; `/health.busy` reflects it) and killed after `OCX_BUILD_TIMEOUT`.

The LLM system prompt (`prompt_build123d.txt`) instructs the model to reply
with a single ```` ```python ```` block defining top-level `result = <shape>`
in build123d algebra mode, mm / +Z up, centred primitives, `bd.Pos(...)`,
`bd.Rot(0,0,deg)` (lowercase `bd.Rot(z=...)` fails on 0.15), re-selecting
edges after the last boolean for `bd.fillet`/`bd.chamfer`, polygon extrusion
via `bd.extrude(bd.Polygon(*pts), amount=..., both=True)`, and hollow shells
via `bd.offset(..., amount=-wall, openings=[top])` — all verified against
build123d 0.15.0.

## Security

**This backend executes arbitrary Python by design.** It binds to loopback
(`127.0.0.1`) by default — do not expose it on a shared/public interface,
and only submit prompts/code you trust. The LLM key you pass to `/generate`
is forwarded to your chosen endpoint and never stored. CORS is permissive,
so it is intended as a developer-local service, not a hosted one.

## Licences / attribution

- The system prompt in `prompt_build123d.txt` is an edited adaptation of the
  CAD skill from [earthtojake/text-to-cad](https://github.com/earthtojake/text-to-cad),
  MIT licensed, Copyright Thompson Labs Inc. Its `cad.*` library references
  were removed and the modelling rules were rewritten for this backend's
  contract and re-verified against build123d 0.15.0.
- [build123d](https://github.com/gumyr/build123d) is Apache-2.0 licensed.
