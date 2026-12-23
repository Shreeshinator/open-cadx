# OpenCadX

A local-only clone of the CadXStudio Design Engine concept —
**"prompt → parametric B-Rep → feature tree → drawing → export"**, running
entirely in your browser. No account, no backend, no build step.

- **Landing page** (`index.html`) — blueprint-style page with live
  kernel-drawn showcase parts (spur gear, flange, bracket, shell) and a
  prompt box that hands off straight into the workbench.
- **Workbench** (`workbench.html`) — the CAD app itself.

> Rebranded original implementation inspired by cadxstudio.in. No CadX
> assets, logos, fonts, or copy are included (landing type is Archivo /
> Instrument Serif / IBM Plex Mono via Google Fonts).

## Run it

```bash
# easiest — launches backend + app server together, opens your browser,
# Ctrl+C stops both:
./launch.sh                     # options: --port 8000 --backend-port 8765 --no-open

# or manually, from this directory (Node not required):
python3 -m http.server 8000
# landing:   http://localhost:8000        (includes a Getting Started guide)
# workbench: http://localhost:8000/workbench.html

# optional local build123d backend (second kernel, terminal 2):
pip3 install --user --break-system-packages build123d   # once
python3 backend/server.py                                # http://127.0.0.1:8765
```

The landing page's **Getting Started** section walks through first use
(servers → describe → build/tweak → export, plus LLM/backend options and
troubleshooting).

First load downloads the OpenCascade WASM kernel (~23 MB, cached afterwards).
The kernel runs in a Web Worker so the UI stays responsive.

## What's inside

- **Real CAD kernel** — [Replicad](https://github.com/mattdharmon/replicad)
  1.2.2 on OpenCascade (vendored under `vendor/`, MIT + LGPL-2.1 — see
  `vendor/*/LICENSE`), single-threaded build (no COOP/COEP headers needed).
  True B-Rep: booleans, selective fillet/chamfer, shell, STEP export.
- **Prompt-to-CAD** — type a part description ("rectangular plate
  100×60×8 mm with 4× Ø6 holes, 10 mm from edges", "L-bracket …", "spur
  gear 20 teeth …") and it plans geometry into an editable feature list,
  like CadX's Understand → Plan → Generate pipeline. Two engines:
  - **Local parser** (default, offline, no key): deterministic keyword +
    dimension parsing; follow-ups like *"make it taller"*, *"add a 2 mm
    fillet"*, *"remove the holes"* edit the current design.
  - **Your LLM** (optional): tick *"Use my LLM"* and add an
    OpenAI-compatible endpoint + key under **LLM settings** — one-click
    presets for OpenAI, **OpenCode (Zen)**, **OpenCode Go**, OpenRouter and
    local Ollama (`http://localhost:11434/v1`). The model writes Replicad
    code `const main = (cad) => …` (or a feature JSON list) which executes
    locally on the kernel. The key lives only in your browser's
    `localStorage` and is sent only to your endpoint.
- **Two kernels** — the same feature tree builds on either:
  - *Browser kernel* (default): vendored OpenCascade WASM, instant, no server.
  - *Local build123d backend* (`backend/server.py`, loopback only): LLM (or
    the feature translator) writes build123d Python — prompt/rules adapted
    from the MIT-licensed [text-to-cad](https://github.com/earthtojake/text-to-cad)
    CAD skill — executed in a subprocess; returns mesh + STEP/STL. Switch
    via *LLM settings → CAD kernel*. Both kernels produce identical solids
    (verified: same gear/flange volumes to the mm³).
  Either way the generated code is shown in the Code panel (editable,
  copyable, runnable) and becomes ordinary features/parameters.
- **Feature tree** — box / cylinder / sphere / sketch-extrude (rect, circle,
  polygon) / revolve / hole (+counterbore) / fillet / chamfer / shell /
  linear + circular patterns. Reorder, suppress, delete; every numeric
  parameter is a live slider; undo/redo; rebuilds on the kernel instantly.
- **Viewport** — Three.js orbit/pan/zoom, grid + edge overlays, iso/top/
  front/right views, XY/XZ/YZ section cut, PBR-ish materials (preset +
  custom color/metalness/roughness), live dimensions + volume readout.
- **Exports** — STEP, STL (binary, straight from the kernel), GLB (Three.js),
  JSON project (import/export), and a **drawing sheet**: kernel-projected
  front/top/right/iso views with dimensions + title block, downloadable as
  SVG or printable to PDF.
- **Persistence** — projects and named branches ("Git for CAD", local
  edition) autosave to `localStorage`. Nothing leaves your machine.

## Layout

```
index.html          landing page (blueprint style)
landing.css         landing theme
js/landing.js       landing: gear art, counters, kernel-drawn gallery
workbench.html      workbench shell
styles.css          workbench theme/layout
js/app.js           Three.js viewport + UI state + exports/drawing + LLM wiring
js/llm.js           OpenAI-compatible LLM client (endpoint/key/model + presets)
js/backend.js       local build123d backend client (health/build/export/generate)
js/build123d.js     feature list -> build123d Python translator (backend mode)
backend/server.py   local build123d server (loopback; see backend/README.md)
js/prompt.js        local prompt parser + feature->code generator (pure)
js/design-build.js  feature list -> Replicad shapes (worker side)
js/kernel-worker.js OpenCascade worker protocol (build/export/project/code)
vendor/             replicad + replicad-opencascadejs (single-thread) + licenses
```

## Honest limitations (v1)

- The built-in prompt parser is keyword/dimension based — it handles the
  documented CadX example parts (brackets, plates, enclosures, gears,
  flanges) well; exotic free-form requests fall back to a plate + guidance.
  For free-form parts, configure an LLM (above) — generated code runs
  locally, but treat model output like any code you run yourself.
- Sketching is parametric profiles (rect/circle/polygon with numeric points),
  not a full freehand sketcher with trim/extend/spline/text.
- No accounts/teams/cloud, no CAM/slicer, no FEA — by design (local-only).
- "Run code" executes your JavaScript locally in the worker (your browser,
  your code — don't paste untrusted code).

## License

Apache-2.0 (see `LICENSE`). Vendored kernel components keep their own
licenses (MIT for Replicad, LGPL-2.1 for the OpenCascade build) — see
`vendor/replicad/LICENSE` and `vendor/replicad-opencascadejs/LICENSE`.
