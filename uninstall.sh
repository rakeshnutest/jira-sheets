#!/usr/bin/env bash
# JiraSheets uninstaller — SPEC §15. Keeps data/ unless you pass --purge.
set -Eeuo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"

PURGE=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --purge) PURGE=1; shift ;;
    -h|--help) echo "./uninstall.sh [--purge]   (--purge also deletes data/)"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

DATA_DIR="./data"
if [[ -f .env ]]; then
  ENV_DATA="$(grep -E '^JIRASHEETS_DATA_DIR=' .env | cut -d= -f2- || true)"
  if [[ -n "$ENV_DATA" ]]; then DATA_DIR="$ENV_DATA"; fi
fi

echo "Stopping JiraSheets…"
if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files 2>/dev/null | grep -q jirasheets.service; then
  systemctl disable --now jirasheets.service 2>/dev/null || true
  rm -f /etc/systemd/system/jirasheets.service 2>/dev/null || true
  systemctl daemon-reload 2>/dev/null || true
  echo "  systemd unit removed"
fi
if [[ -f "$DATA_DIR/jirasheets.pid" ]]; then
  PID="$(cat "$DATA_DIR/jirasheets.pid")"
  if kill "$PID" 2>/dev/null; then echo "  stopped pid $PID"; fi
  rm -f "$DATA_DIR/jirasheets.pid"
fi

rm -f .env
echo "  .env removed"

if (( PURGE )); then
  # Named explicitly: this deletes the database, the KEK, backups and exports.
  echo
  echo "--purge will PERMANENTLY DELETE:"
  echo "    $DATA_DIR  (database, .kek encryption key, backups, exports)"
  echo "  Losing the .kek means the stored Jira PAT can never be decrypted again."
  read -r -p "  Type the word PURGE to confirm: " CONFIRM
  if [[ "$CONFIRM" == "PURGE" ]]; then
    rm -rf "$DATA_DIR"
    echo "  $DATA_DIR deleted"
  else
    echo "  cancelled — $DATA_DIR kept"
  fi
else
  echo
  echo "Data kept at $DATA_DIR  (database, .kek, backups)."
  echo "Pass --purge to delete it."
fi
echo
echo "Done. node_modules/ was left in place; remove it with: rm -rf node_modules"
