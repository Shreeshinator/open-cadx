#!/usr/bin/env bash
# OpenCadX launcher — starts the local build123d backend AND the static
# app server together, then opens the landing page in your browser.
#
# Usage:
#   ./launch.sh [--port 8000] [--backend-port 8765] [--no-open]
#
# Stop everything with Ctrl+C (both servers are shut down together).
set -u

cd "$(dirname "$0")"

STATIC_PORT=8000
BACKEND_PORT=8765
OPEN_BROWSER=1

while [ $# -gt 0 ]; do
  case "$1" in
    --port) STATIC_PORT="$2"; shift 2 ;;
    --backend-port) BACKEND_PORT="$2"; shift 2 ;;
    --no-open) OPEN_BROWSER=0; shift ;;
    -h|--help)
      echo "Usage: ./launch.sh [--port 8000] [--backend-port 8765] [--no-open]"
      exit 0 ;;
    *) echo "Unknown option: $1 (try --help)"; exit 1 ;;
  esac
done

if ! command -v python3 >/dev/null 2>&1; then
  echo "error: python3 not found. Install Python 3.10+ first." >&2
  exit 1
fi

if ! python3 -c "import build123d" >/dev/null 2>&1; then
  echo "warning: build123d is not installed — the backend will start but builds will fail."
  echo "         Install it with:  pip3 install --user --break-system-packages build123d"
  echo "         (The browser kernel works without the backend in the meantime.)"
fi

PIDS=()
cleanup() {
  trap - INT TERM EXIT
  for pid in "${PIDS[@]:-}"; do
    [ -n "$pid" ] && kill "$pid" >/dev/null 2>&1
  done
  wait >/dev/null 2>&1
  echo "Stopped."
}
trap cleanup INT TERM EXIT

echo "Starting build123d backend  -> http://127.0.0.1:${BACKEND_PORT} (health: /health)"
python3 backend/server.py --port "$BACKEND_PORT" &
PIDS+=($!)

echo "Starting app server         -> http://localhost:${STATIC_PORT}"
python3 -m http.server "$STATIC_PORT" --bind 127.0.0.1 &
PIDS+=($!)

sleep 1
for pid in "${PIDS[@]}"; do
  if ! kill -0 "$pid" >/dev/null 2>&1; then
    echo "error: a server failed to start (port ${STATIC_PORT} or ${BACKEND_PORT} already in use?)." >&2
    echo "       Try: ./launch.sh --port 8001 --backend-port 8766" >&2
    exit 1
  fi
done

APP_URL="http://localhost:${STATIC_PORT}"
echo
echo "  OpenCadX is running:"
echo "    Landing:   ${APP_URL}"
echo "    Workbench: ${APP_URL}/workbench.html"
echo "    Backend:   http://127.0.0.1:${BACKEND_PORT}/health"
echo
echo "Press Ctrl+C to stop both servers."

if [ "$OPEN_BROWSER" = "1" ]; then
  if command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$APP_URL" >/dev/null 2>&1 &
  elif command -v explorer.exe >/dev/null 2>&1; then
    explorer.exe "$APP_URL" >/dev/null 2>&1 &
  fi
fi

wait
