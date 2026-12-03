#!/usr/bin/env bash
# JiraSheets installer — SPEC §15. One script. Port is a parameter.
#
#   ./install.sh --port 8080
#
# Idempotent: re-running an existing install upgrades it (backup, migrate,
# rebuild, restart) and leaves secrets and data alone.
set -Eeuo pipefail

APP_NAME="Chia"
MIN_NODE_MAJOR=22
MIN_NODE_MINOR=5
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

# ---- defaults (overridden by flags, then env, then .env) -------------------
PORT="${PORT:-8080}"
HOST="${HOST:-0.0.0.0}"
DATA_DIR="${JIRASHEETS_DATA_DIR:-./data}"
JIRA_URL="${JIRASHEETS_JIRA_URL:-}"
JIRA_PAT="${JIRASHEETS_JIRA_PAT:-}"
JIRA_EMAIL="${JIRASHEETS_JIRA_EMAIL:-}"
GIT_TOKEN="${JIRASHEETS_GIT_TOKEN:-}"
GIT_USER="${JIRASHEETS_GIT_USER:-}"
COMPONENT="${JIRASHEETS_COMPONENT:-}"
SUBCOMPONENT="${JIRASHEETS_SUBCOMPONENT:-}"
ADMIN_PASSWORD="${JIRASHEETS_ADMIN_PASSWORD:-}"
KEK="${JIRASHEETS_KEK:-}"
PROJECT_KEY=""
SERVICE="auto"
NON_INTERACTIVE=0
DRY_RUN=0
UPGRADE_ONLY=0
TLS_CERT=""; TLS_KEY=""

usage() {
  cat <<EOF
$APP_NAME installer  (service/internal name stays "jirasheets" for upgrade compatibility)

  ./install.sh [--port N] [options]

Options
  --port N                 HTTP port (default 8080)
  --host ADDR              bind address (default 0.0.0.0; use 127.0.0.1 for local only)
  --data-dir PATH          SQLite file, backups, exports (default ./data)
  --jira-url URL           Jira DC base URL
  --jira-pat TOKEN         Jira Personal Access Token (consumed once, then encrypted)
  --jira-email ADDR        your Jira account email (recorded; used for Basic auth if needed)
  --git-token TOKEN        GitHub token for the Git dashboard (optional; encrypted, never shown)
  --git-user LOGIN         your GitHub username — the token is checked to belong to it
  --component NAME         default Jira Component — stamped on every new epic, inherited down
  --subcomponent NAME      default Sub-component, same treatment
  --admin-password PW      gates the admin dashboard
  --kek KEY                32-byte base64 token-encryption key (generated if omitted)
  --project KEY            seeds schema discovery with a project
  --tls-cert / --tls-key   paths; omit when terminating TLS at a proxy
  --service MODE           systemd | launchd | none   (default: auto-detect)
  --non-interactive        fail on a missing value instead of prompting
  --dry-run                print the plan, change nothing
  --upgrade                skip setup prompts, migrate and restart only
  -h, --help               this
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) PORT="${2:?--port needs a value}"; shift 2 ;;
    --host) HOST="${2:?}"; shift 2 ;;
    --data-dir) DATA_DIR="${2:?}"; shift 2 ;;
    --jira-url) JIRA_URL="${2:?}"; shift 2 ;;
    --jira-pat) JIRA_PAT="${2:?}"; shift 2 ;;
    --jira-email) JIRA_EMAIL="${2:?}"; shift 2 ;;
    --git-token) GIT_TOKEN="${2:?}"; shift 2 ;;
    --git-user) GIT_USER="${2:?}"; shift 2 ;;
    --component) COMPONENT="${2:?}"; shift 2 ;;
    --subcomponent) SUBCOMPONENT="${2:?}"; shift 2 ;;
    --admin-password) ADMIN_PASSWORD="${2:?}"; shift 2 ;;
    --kek) KEK="${2:?}"; shift 2 ;;
    --project) PROJECT_KEY="${2:?}"; shift 2 ;;
    --tls-cert) TLS_CERT="${2:?}"; shift 2 ;;
    --tls-key) TLS_KEY="${2:?}"; shift 2 ;;
    --service) SERVICE="${2:?}"; shift 2 ;;
    --non-interactive) NON_INTERACTIVE=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --upgrade) UPGRADE_ONLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done
if [[ "${CI:-}" == "1" ]]; then NON_INTERACTIVE=1; fi

# ---- output helpers --------------------------------------------------------
if [[ -t 1 ]]; then B=$'\e[1m'; G=$'\e[32m'; Y=$'\e[33m'; R=$'\e[31m'; D=$'\e[2m'; N=$'\e[0m'
else B=""; G=""; Y=""; R=""; D=""; N=""; fi
ok()   { printf '  %s✓%s %-22s %s\n' "$G" "$N" "$1" "${2-}"; }
warn() { printf '  %s⚠%s %-22s %s\n' "$Y" "$N" "$1" "${2-}"; }
die()  { printf '  %s✗%s %-22s %s\n' "$R" "$N" "$1" "${2-}" >&2; exit 1; }
step() { printf '\n%s%s%s\n' "$B" "$1" "$N"; }

trap 'echo; echo "${R}Install failed at line $LINENO.${N} Nothing further was changed." >&2' ERR

# ===========================================================================
# 1. Preflight — before any mutation (§15 property 1)
# ===========================================================================
step "Preflight"

command -v node >/dev/null 2>&1 || die "node" "not found — install Node >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}"
NODE_V="$(node -p 'process.versions.node')"
NODE_MAJ="${NODE_V%%.*}"; NODE_REST="${NODE_V#*.}"; NODE_MIN="${NODE_REST%%.*}"
if (( NODE_MAJ < MIN_NODE_MAJOR )) || { (( NODE_MAJ == MIN_NODE_MAJOR )) && (( NODE_MIN < MIN_NODE_MINOR )); }; then
  die "node" "v$NODE_V is too old — need >= ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} for the built-in SQLite"
fi
node -e 'require("node:sqlite")' >/dev/null 2>&1 || die "node:sqlite" "unavailable in this Node build"
ok "node" "v$NODE_V  ${D}built-in sqlite, no native deps${N}"

command -v npm >/dev/null 2>&1 || die "npm" "not found"
ok "npm" "v$(npm -v)"

if ! [[ "$PORT" =~ ^[0-9]+$ ]] || (( PORT < 1 || PORT > 65535 )); then
  die "port" "'$PORT' is not a valid port (1-65535)"
fi

# Port availability, named — not discovered four minutes later after the build.
if command -v lsof >/dev/null 2>&1; then
  HOLDER="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | awk 'NR==2 {print $1" (pid "$2")"}' || true)"
  if [[ -n "$HOLDER" ]]; then
    die "port $PORT" "already in use by $HOLDER — pick another with --port"
  fi
fi
ok "port $PORT" "free"

AVAIL_KB="$(df -k . | awk 'NR==2 {print $4}')"
if (( AVAIL_KB <= 300000 )); then warn "disk" "only $((AVAIL_KB/1024)) MB free — 300 MB recommended"; fi
ok "disk" "$((AVAIL_KB/1024)) MB available"

if (( DRY_RUN )); then
  # A dry run must not create anything — check the nearest existing ancestor instead.
  PROBE="$DATA_DIR"
  while [[ ! -e "$PROBE" && "$PROBE" != "/" && "$PROBE" != "." ]]; do PROBE="$(dirname "$PROBE")"; done
  [[ -w "$PROBE" ]] || die "data dir" "$PROBE is not writable"
  DATA_ABS="$(cd "$(dirname "$DATA_DIR")" 2>/dev/null && pwd)/$(basename "$DATA_DIR")"
  ok "data dir" "$DATA_ABS ${D}(would be created)${N}"
else
  mkdir -p "$DATA_DIR" 2>/dev/null || die "data dir" "cannot create $DATA_DIR"
  [[ -w "$DATA_DIR" ]] || die "data dir" "$DATA_DIR is not writable"
  DATA_ABS="$(cd "$DATA_DIR" && pwd)"
  ok "data dir" "$DATA_ABS"
fi

IS_UPGRADE=0
if [[ -f "$DATA_ABS/jirasheets.db" ]]; then IS_UPGRADE=1; fi
if (( IS_UPGRADE )); then
  ok "existing install" "detected — will upgrade, keeping data and secrets"
fi

if (( DRY_RUN )); then
  step "Dry run — the plan"
  cat <<EOF
  install deps        npm ci (or npm install)
  write .env          PORT=$PORT HOST=$HOST JIRASHEETS_DATA_DIR=$DATA_ABS
  secrets             $([[ -n "$KEK" ]] && echo "use supplied KEK" || echo "generate $DATA_ABS/.kek if absent")
  database            $([[ $IS_UPGRADE == 1 ]] && echo "backup, then apply new migrations" || echo "create and migrate")
  jira                $([[ -n "$JIRA_URL" ]] && echo "$JIRA_URL" || echo "prompt in browser at /")
  admin password      $([[ -n "$ADMIN_PASSWORD" ]] && echo "set from flag/env" || echo "prompt in browser at /")
  service             $SERVICE
  health check        GET http://localhost:$PORT/healthz
EOF
  echo; echo "  ${D}nothing was changed${N}"; exit 0
fi

# ===========================================================================
# 2. Dependencies + config
# ===========================================================================
step "Dependencies"
if [[ -f package-lock.json ]]; then
  npm ci --no-audit --no-fund >/dev/null 2>&1 || npm install --no-audit --no-fund >/dev/null
else
  npm install --no-audit --no-fund >/dev/null
fi
ok "npm" "$(node -p 'Object.keys(require("./package.json").dependencies||{}).length') direct deps installed"

step "Configuration"
# The port propagates from one value: .env, service unit, health check, URLs (§15 property 5).
{
  echo "# Written by install.sh on $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  echo "PORT=$PORT"
  echo "HOST=$HOST"
  echo "JIRASHEETS_DATA_DIR=$DATA_ABS"
  if [[ -n "$JIRA_URL" ]]; then echo "JIRASHEETS_JIRA_URL=$JIRA_URL"; fi
  if [[ -n "$TLS_CERT" ]]; then echo "JIRASHEETS_TLS_CERT=$TLS_CERT"; fi
  if [[ -n "$TLS_KEY"  ]]; then echo "JIRASHEETS_TLS_KEY=$TLS_KEY"; fi
  echo "NODE_ENV=production"
} > .env
chmod 600 .env
ok ".env" "PORT=$PORT HOST=$HOST"

# ---- secrets (§15 property 3) ---------------------------------------------
if [[ -n "$KEK" ]]; then
  ok "KEK" "supplied via flag/env ${D}(not written to disk)${N}"
elif [[ -f "$DATA_ABS/.kek" ]]; then
  ok "KEK" "existing key reused"
else
  node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64")+"\n")' > "$DATA_ABS/.kek"
  chmod 600 "$DATA_ABS/.kek"
  ok "KEK" "generated"
  warn "BACK THIS UP" "$DATA_ABS/.kek — losing it means re-entering the Jira PAT"
fi

# ===========================================================================
# 3. Database
# ===========================================================================
step "Database"
MIGRATE_OUT="$(JIRASHEETS_DATA_DIR="$DATA_ABS" npm run --silent migrate 2>&1 | grep -v '^{' || true)"
ok "schema" "${MIGRATE_OUT:-up to date}"
if (( IS_UPGRADE )); then
  LATEST_BACKUP="$(ls -t "$DATA_ABS/backups" 2>/dev/null | head -1 || true)"
  if [[ -n "$LATEST_BACKUP" ]]; then ok "backup" "backups/$LATEST_BACKUP"; fi
fi

# ===========================================================================
# 4. Service
# ===========================================================================
step "Service"
if [[ "$SERVICE" == "auto" ]]; then
  if [[ "$(uname -s)" == "Linux" ]] && command -v systemctl >/dev/null 2>&1; then SERVICE="systemd"
  elif [[ "$(uname -s)" == "Darwin" ]]; then SERVICE="launchd"
  else SERVICE="none"; fi
fi

START_CMD="$(command -v npm) start"
case "$SERVICE" in
  systemd)
    UNIT="/etc/systemd/system/jirasheets.service"
    if [[ -w /etc/systemd/system ]] || [[ "$(id -u)" == "0" ]]; then
      cat > "$UNIT" <<EOF
[Unit]
Description=$APP_NAME
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$HERE
EnvironmentFile=$HERE/.env
ExecStart=$START_CMD
Restart=on-failure
RestartSec=5
User=$(id -un)
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ReadWritePaths=$DATA_ABS

[Install]
WantedBy=multi-user.target
EOF
      systemctl daemon-reload
      systemctl enable --now jirasheets.service >/dev/null 2>&1
      ok "systemd" "jirasheets.service enabled and started"
    else
      warn "systemd" "needs root — unit not installed; starting in the background instead"
      SERVICE="none"
    fi
    ;;
  launchd)
    # A user LaunchAgent needs no sudo and survives reboots: RunAtLoad brings
    # the server back when the Mac does, KeepAlive restarts it if it dies.
    # The DATA was always persistent (SQLite on disk) — this makes the
    # *service* persistent too.
    PLIST="$HOME/Library/LaunchAgents/com.jirasheets.app.plist"
    mkdir -p "$HOME/Library/LaunchAgents"
    # launchd gives agents a bare PATH, so the npm location is baked in
    NPM_BIN="$(command -v npm)"
    NODE_DIR="$(dirname "$NPM_BIN")"
    cat > "$PLIST" <<PLISTEOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.jirasheets.app</string>
  <key>ProgramArguments</key><array>
    <string>/bin/zsh</string><string>-c</string>
    <string>export PATH="$NODE_DIR:\$PATH"; cd $HERE &amp;&amp; set -a &amp;&amp; . ./.env &amp;&amp; set +a &amp;&amp; exec "$NPM_BIN" start</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$DATA_ABS/jirasheets.log</string>
  <key>StandardErrorPath</key><string>$DATA_ABS/jirasheets.log</string>
</dict></plist>
PLISTEOF
    launchctl bootout "gui/$(id -u)/com.jirasheets.app" 2>/dev/null || true
    if launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null; then
      ok "launchd" "com.jirasheets.app installed — starts at login/boot, restarts on crash"
      SERVICE="launchd-done"
    else
      warn "launchd" "could not bootstrap the agent — starting in the background instead"
      SERVICE="none"
    fi
    ;;
  launchd-done) ;;
  none) ;;
  *) die "service" "unknown mode '$SERVICE' (systemd|launchd|none)" ;;
esac

if [[ "$SERVICE" == "none" ]]; then
  # shellcheck disable=SC2086
  (set -a; . ./.env; set +a; nohup $START_CMD > "$DATA_ABS/jirasheets.log" 2>&1 & echo $! > "$DATA_ABS/jirasheets.pid")
  ok "process" "started, pid $(cat "$DATA_ABS/jirasheets.pid"), logging to data/jirasheets.log"
fi

# ===========================================================================
# 5. Health check — not "done" (§15 property 6)
# ===========================================================================
step "Health"
HEALTH_URL="http://localhost:$PORT/healthz"
HEALTH_JSON=""
for _ in $(seq 1 40); do
  HEALTH_JSON="$(curl -fsS --max-time 2 "$HEALTH_URL" 2>/dev/null || true)"
  if [[ -n "$HEALTH_JSON" ]]; then break; fi
  sleep 0.25
done

if [[ -z "$HEALTH_JSON" ]]; then
  echo
  echo "  ${R}✗ health check failed${N} — $HEALTH_URL did not return 200"
  echo "  ${D}last 40 log lines:${N}"
  tail -40 "$DATA_ABS/jirasheets.log" 2>/dev/null | sed 's/^/    /' || echo "    (no log file)"
  echo
  echo "  Likely causes: port $PORT taken by another process, a bad value in .env,"
  echo "  or an unreadable $DATA_ABS. Fix, then re-run ./install.sh --port $PORT"
  exit 1
fi

eval "$(printf '%s' "$HEALTH_JSON" | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const h=JSON.parse(s);
console.log(`H_SCHEMA=${h.schemaVersion}`);
console.log(`H_JIRA=${h.jira.configured?1:0}`);
console.log(`H_TODO=${h.unresolvedPlaceholders}`);
})')"
ok "healthz" "200 · schema v$H_SCHEMA"

# ---- Jira configuration -----------------------------------------------------
# Asked here, once the API is up, so the token can be verified against the live
# instance before it is stored. Skipped entirely with --non-interactive.
if [[ "$H_JIRA" == "0" && $NON_INTERACTIVE -eq 0 ]]; then
  echo
  printf '%sConfigure Jira%s  %s(press Enter at the URL to skip and use demo data)%s\n' "$B" "$N" "$D" "$N"
  if [[ -z "$JIRA_URL" ]]; then
    read -r -p "  Jira base URL      (https://jira.corp.example.com): " JIRA_URL
  else
    echo "  Jira base URL      $JIRA_URL"
  fi
  if [[ -n "$JIRA_URL" ]]; then
    if [[ -z "$PROJECT_KEY" ]]; then
      read -r -p "  Project key        (e.g. PROJ): " PROJECT_KEY
    else
      echo "  Project key        $PROJECT_KEY"
    fi
    if [[ -z "$JIRA_EMAIL" ]]; then
      read -r -p "  Your Jira email    : " JIRA_EMAIL
    else
      echo "  Your Jira email    $JIRA_EMAIL"
    fi
    if [[ -z "$COMPONENT" ]]; then
      read -r -p "  Default Component  (Enter to skip): " COMPONENT
    else
      echo "  Default Component  $COMPONENT"
    fi
    if [[ -z "$SUBCOMPONENT" ]]; then
      read -r -p "  Default Sub-component (Enter to skip): " SUBCOMPONENT
    else
      echo "  Default Sub-comp.  $SUBCOMPONENT"
    fi
    if [[ -z "$JIRA_PAT" ]]; then
      read -rs -p "  Personal Access Token (hidden): " JIRA_PAT
      echo
    else
      echo "  Personal Access Token  (supplied)"
    fi
  fi
fi

# ---- GitHub configuration ---------------------------------------------------
# The Git dashboard's twin of the Jira block: login + token, verified against
# each other before anything is stored. Both optional — Enter skips.
if [[ $NON_INTERACTIVE -eq 0 && ( -z "$GIT_TOKEN" || -z "$GIT_USER" ) ]]; then
  echo
  printf '%sConfigure GitHub%s  %s(for the Git dashboard — Enter to skip)%s\n' "$B" "$N" "$D" "$N"
  if [[ -z "$GIT_USER" ]]; then
    read -r -p "  GitHub username    : " GIT_USER
  else
    echo "  GitHub username    $GIT_USER"
  fi
  if [[ -z "$GIT_TOKEN" && -n "$GIT_USER" ]]; then
    read -rs -p "  GitHub token (hidden): " GIT_TOKEN
    echo
  elif [[ -n "$GIT_TOKEN" ]]; then
    echo "  GitHub token       (supplied)"
  fi
fi

# ---- bootstrap values, consumed once --------------------------------------
if [[ -n "$JIRA_URL" && -n "$JIRA_PAT" && "$H_JIRA" == "0" ]]; then
  if curl -fsS --max-time 20 -X POST "http://localhost:$PORT/api/setup/jira" \
      -H 'content-type: application/json' \
      -d "$(JIRA_URL="$JIRA_URL" JIRA_PAT="$JIRA_PAT" PROJECT_KEY="$PROJECT_KEY" JIRA_EMAIL="$JIRA_EMAIL" COMPONENT="$COMPONENT" SUBCOMPONENT="$SUBCOMPONENT" node -e '
        process.stdout.write(JSON.stringify({baseUrl:process.env.JIRA_URL,token:process.env.JIRA_PAT,projectKey:process.env.PROJECT_KEY||undefined,email:process.env.JIRA_EMAIL||undefined,component:process.env.COMPONENT||undefined,subcomponent:process.env.SUBCOMPONENT||undefined}))')" \
      -o /tmp/js_setup.$$ 2>/dev/null; then
    ok "jira" "$(node -e 'const r=require("/tmp/js_setup.'"$$"'");console.log(`verified as ${r.jiraDisplayName} · Jira ${r.jiraVersion}`)' 2>/dev/null || echo configured)"
    H_JIRA=1
  else
    warn "jira" "token did not verify — finish it at http://localhost:$PORT/"
  fi
  rm -f /tmp/js_setup.$$
fi

if [[ -n "$GIT_TOKEN" ]]; then
  # Verified against GitHub (and against the given username) before storing;
  # sealed at rest, never echoed. First boot uses the open setup route; on a
  # re-run with a token already present, it rotates through the admin route —
  # the same add-then-update lifecycle as the Jira PAT.
  GIT_BODY="$(GIT_TOKEN="$GIT_TOKEN" GIT_USER="$GIT_USER" node -e 'process.stdout.write(JSON.stringify({token:process.env.GIT_TOKEN,expectedLogin:process.env.GIT_USER||undefined}))')"
  GIT_HTTP=$(curl -s --max-time 20 -X POST "http://localhost:$PORT/api/setup/git-token" \
      -H 'content-type: application/json' -d "$GIT_BODY" -o /tmp/js_git.$$ -w '%{http_code}')
  if [[ "$GIT_HTTP" == "200" ]]; then
    ok "github token" "$(node -e 'const r=require("/tmp/js_git.'"$$"'");console.log(`verified as ${r.ghLogin}`)' 2>/dev/null || echo configured)"
  elif [[ "$GIT_HTTP" == "409" ]]; then
    # already configured → rotate via the admin session
    ADMIN_PW_TRY="${ADMIN_PASSWORD:-panacea}"
    if curl -s --max-time 10 -c /tmp/js_adm.$$ -X POST "http://localhost:$PORT/api/admin/login" \
        -H 'content-type: application/json' \
        -d "$(PW="$ADMIN_PW_TRY" node -e 'process.stdout.write(JSON.stringify({username:"panacea",password:process.env.PW}))')" \
        -o /dev/null -w '%{http_code}' | grep -q 200; then
      GIT_HTTP2=$(curl -s --max-time 20 -b /tmp/js_adm.$$ -X PUT "http://localhost:$PORT/api/git/token" \
          -H 'content-type: application/json' -d "$GIT_BODY" -o /tmp/js_git.$$ -w '%{http_code}')
      if [[ "$GIT_HTTP2" == "200" ]]; then
        ok "github token" "rotated — $(node -e 'const r=require("/tmp/js_git.'"$$"'");console.log(`verified as ${r.ghLogin}`)' 2>/dev/null || echo updated)"
      else
        warn "github token" "$(node -e 'const r=require("/tmp/js_git.'"$$"'");console.log(r.error?.message??"rotation failed")' 2>/dev/null || echo 'rotation failed — use the Git dashboard')"
      fi
    else
      warn "github token" "already set; admin sign-in failed, so it was left unchanged — rotate in the Git dashboard"
    fi
    rm -f /tmp/js_adm.$$
  else
    warn "github token" "$(node -e 'const r=require("/tmp/js_git.'"$$"'");console.log(r.error?.message??"did not verify")' 2>/dev/null || echo 'did not verify — set it later in the Git dashboard')"
  fi
  rm -f /tmp/js_git.$$
fi

if [[ -n "$ADMIN_PASSWORD" ]]; then
  curl -fsS --max-time 10 -X POST "http://localhost:$PORT/api/setup/admin" \
    -H 'content-type: application/json' \
    -d "$(ADMIN_PASSWORD="$ADMIN_PASSWORD" node -e 'process.stdout.write(JSON.stringify({password:process.env.ADMIN_PASSWORD}))')" \
    >/dev/null 2>&1 && ok "admin password" "set" || warn "admin password" "not set (may already exist)"
fi

# ===========================================================================
# 6. Report — "installed" is never "configured" (§15 property 7)
# ===========================================================================
# Re-read health so the closing report describes reality, not the pre-bootstrap
# snapshot — this is the line people act on (§15 property 7).
FINAL_JSON="$(curl -fsS --max-time 3 "$HEALTH_URL" 2>/dev/null || true)"
if [[ -n "$FINAL_JSON" ]]; then
  eval "$(printf '%s' "$FINAL_JSON" | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const h=JSON.parse(s);
console.log(`H_JIRA=${h.jira.configured?1:0}`);
console.log(`H_TODO=${h.unresolvedPlaceholders}`);
})')"
fi
ADMIN_SET=0
if curl -fsS --max-time 3 "http://localhost:$PORT/api/setup/state" 2>/dev/null \
   | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.exit(JSON.parse(s).adminConfigured?0:1))' 2>/dev/null; then
  ADMIN_SET=1
fi

# If Jira was skipped, offer the demo data so the app opens on something real.
if [[ "$H_JIRA" == "0" && $NON_INTERACTIVE -eq 0 ]]; then
  read -r -p "  Load demo data so you can explore the UI now? [Y/n] " SEED
  if [[ ! "$SEED" =~ ^[Nn] ]]; then
    if curl -fsS --max-time 20 -X POST "http://localhost:$PORT/api/setup/skip" -o /tmp/js_seed.$$ 2>/dev/null; then
      ok "demo data" "$(node -e 'const r=require("/tmp/js_seed.'"$$"'");console.log(`seeded · ${r.scheduled} rows scheduled`)' 2>/dev/null || echo seeded)"
    fi
    rm -f /tmp/js_seed.$$
  fi
fi

SHOWN_HOST="$HOST"
if [[ "$HOST" == "0.0.0.0" ]]; then SHOWN_HOST="localhost"; fi
echo
printf '%s%s is running%s\n' "$B" "$APP_NAME" "$N"
printf '  app     http://%s:%s/\n' "$SHOWN_HOST" "$PORT"
printf '  admin   http://%s:%s/  %s(admin password required)%s\n' "$SHOWN_HOST" "$PORT" "$D" "$N"
printf '  health  %s\n' "$HEALTH_URL"
echo
if [[ "$H_JIRA" == "0" || "$ADMIN_SET" == "0" ]]; then
  OUTSTANDING=""
  if [[ "$H_JIRA" == "0" ]]; then OUTSTANDING="the Jira connection"; fi
  if [[ "$ADMIN_SET" == "0" ]]; then
    if [[ -n "$OUTSTANDING" ]]; then OUTSTANDING="$OUTSTANDING and the admin password"
    else OUTSTANDING="the admin password"; fi
  fi
  printf '%sNext%s  open the app and set %s.\n' "$B" "$N" "$OUTSTANDING"
elif (( H_TODO > 0 )); then
  printf '%sNext%s  %s Jira ids are still unresolved. Run:\n' "$B" "$N" "$H_TODO"
  printf '        npm run jira:doctor -- --write\n'
  printf '      %sthen fill whatever it could not detect, in config/jira.instance.ts or the admin dashboard.%s\n' "$D" "$N"
else
  printf '%sNext%s  create your first workbook.\n' "$B" "$N"
fi
echo
printf '%sReverse proxy%s — v1 has no app login, so restrict access at the network edge:\n' "$B" "$N"
cat <<EOF
  ${D}# nginx${N}
  location / {
    proxy_pass http://127.0.0.1:$PORT;
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Forwarded-Proto \$scheme;
    proxy_buffering off;          ${D}# required: SSE live updates break silently with buffering on${N}
    proxy_read_timeout 1h;
  }

  ${D}# Caddy${N}
  your.domain { reverse_proxy 127.0.0.1:$PORT { flush_interval -1 } }
EOF
echo
