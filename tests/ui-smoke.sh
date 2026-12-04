#!/usr/bin/env bash
# UI smoke test: boot a throwaway Chia server, render /app in REAL headless
# Chrome (JS executed, SPA booted), and assert the shell the user sees is
# actually there — brand, every nav tab, the grid, and zero console errors.
#
# Run: npm run test:ui          (optionally PORT=xxxx)
set -euo pipefail
cd "$(dirname "$0")/.."

CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
if [ ! -x "$CHROME" ]; then
  echo "SKIP: Chrome not found at $CHROME (set CHROME=/path/to/chrome)"; exit 0
fi

PORT="${PORT:-$((9600 + RANDOM % 200))}"
DATA_DIR="$(mktemp -d -t chia-ui-smoke)"
PROFILE="$(mktemp -d -t chia-ui-profile)"
cleanup() {
  kill "$SERVER_PID" 2>/dev/null || true
  rm -rf "$DATA_DIR" "$PROFILE"
}
trap cleanup EXIT

PORT="$PORT" JIRASHEETS_DATA_DIR="$DATA_DIR" NODE_ENV=test \
  node --no-warnings=ExperimentalWarning --experimental-strip-types src/server/index.ts \
  >"$DATA_DIR/server.log" 2>&1 &
SERVER_PID=$!

for i in $(seq 1 100); do
  if curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1; then break; fi
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "FAIL: server died during boot"; cat "$DATA_DIR/server.log"; exit 1
  fi
  sleep 0.2
done
curl -fsS -X POST "http://127.0.0.1:$PORT/api/setup/skip" >/dev/null

DOM="$("$CHROME" --headless=new --disable-gpu --no-first-run \
  --user-data-dir="$PROFILE" \
  --virtual-time-budget=6000 \
  --dump-dom "http://127.0.0.1:$PORT/app" 2>"$DATA_DIR/chrome.log")"

fail=0
check() { # check <label> <needle>
  if grep -qF "$2" <<<"$DOM"; then echo "  ok: $1"
  else echo "  FAIL: $1 (missing: $2)"; fail=1; fi
}

echo "UI smoke on port $PORT:"
check "brand"             'Chia'
check "sheet rail"        'Unified Auth'
check "kanban is landing" 'committed work only'
check "dashboard strip"   'dashstrip'
check "board rendered"    'class="col'
check "feat filter"       'FEATs:'
check "kanban nav"        'Kanban'
check "commit board nav"  'Commit board'
check "gantt nav"         'Gantt'
check "pinned board nav"  'Pinned'
check "git nav"           'Git'
check "admin nav"         'Admin'
check "stage pipeline"    'To start'
check "export control"    'Export'

# The SPA writes any window.onerror into #errbar; a rendered page must not have one.
if grep -qF 'id="errbar"' <<<"$DOM" && grep -qiE 'errbar[^>]*>[^<]+<' <<<"$DOM"; then
  echo "  FAIL: error bar has content"; fail=1
else
  echo "  ok: no client-side errors surfaced"
fi

[ "$fail" -eq 0 ] && echo "UI SMOKE PASS" || { echo "UI SMOKE FAIL"; exit 1; }
