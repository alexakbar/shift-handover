#!/usr/bin/env bash
# deploy-shift-handover.sh — pull the latest code, install, build, restart, health-check.
# Run on the VPS as alexakbar (not via sudo; it calls sudo only for systemctl).
# Installed at /usr/local/bin/deploy-shift-handover.sh; the copy in the repo is the source of truth.
#
# Same shape as the other deploy scripts on this server: one deploy at a time, health check with
# retries, and on failure roll the code back to the pre-deploy commit, rebuild and restart.
set -euo pipefail

APP_DIR="${SH_APP_DIR:-/opt/shift-handover}"
HEALTH_URL="${SH_HEALTH_URL:-http://127.0.0.1:8090/healthz}"
TRIES="${SH_HEALTH_TRIES:-10}"

log() { echo -e "\n\033[1;36m==> $1\033[0m"; }

exec 9>/tmp/deploy-shift-handover.lock
flock -n 9 || { echo "Another shift-handover deploy is already running."; exit 1; }

build_and_restart() {
  log "Install dependencies (npm ci)"
  npm ci --no-audit --no-fund
  log "Build (npm run build)"
  npm run build
  log "Prune dev dependencies"
  npm prune --omit=dev --no-audit --no-fund
  log "Restart service"
  sudo systemctl restart shift-handover
}

health_ok() {
  local attempt
  for attempt in $(seq 1 "$TRIES"); do
    sleep 2
    if curl -fsS "$HEALTH_URL" > /dev/null; then
      echo "  attempt $attempt: healthy"
      return 0
    fi
    echo "  attempt $attempt: not healthy yet"
  done
  return 1
}

cd "$APP_DIR"
BEFORE="$(git rev-parse HEAD)"
log "git pull"
git pull --ff-only
AFTER="$(git rev-parse HEAD)"
echo "  $BEFORE -> $AFTER"

build_and_restart

log "Health check"
if health_ok; then
  log "Deployed $(git log -1 --format='%h %s')"
  exit 0
fi

echo "Health check failed; rolling back to $BEFORE" >&2
git reset --hard "$BEFORE"
build_and_restart
health_ok && echo "Rolled back to $BEFORE" >&2
sudo journalctl -u shift-handover -n 30 --no-pager >&2 || true
exit 1
