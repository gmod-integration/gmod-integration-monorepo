#!/bin/bash
# Runs on the Proxmox node (pushed by Terraform): installs/updates the monitoring stack in the CT.
# Usage: setup.sh <vmid> <staging-dir>   (staging-dir holds bundle.json: {"relative/path": base64})
set -euo pipefail

VMID=$1
STAGING=$2
DEST=/opt/monitoring
FILES="$STAGING/files"
ct() { pct exec "$VMID" -- "$@" </dev/null; } # never let pct exec eat a caller's stdin (the file loop)

python3 - "$STAGING/bundle.json" "$FILES" <<'PY'
import base64, json, os, sys
for rel, data in json.load(open(sys.argv[1])).items():
    path = os.path.join(sys.argv[2], rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'wb') as f:
        f.write(base64.b64decode(data))
PY

echo "== waiting for CT $VMID and its network"
for _ in $(seq 1 60); do ct true 2>/dev/null && break; sleep 2; done
ct bash -c 'for _ in $(seq 1 30); do getent hosts archive.ubuntu.com >/dev/null && exit 0; sleep 2; done; echo "no DNS/network in CT" >&2; exit 1'

echo "== docker"
ct bash -c 'command -v docker >/dev/null && docker compose version >/dev/null 2>&1 || {
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -q && apt-get install -yq docker.io docker-compose-v2
  systemctl enable --now docker
}'

echo "== files"
# Config directories are fully replaced (data lives in named volumes), so removed files don't linger.
ct bash -c "install -d -m 0755 $DEST && rm -rf $DEST/prometheus $DEST/blackbox $DEST/grafana && install -d -m 0700 $DEST/secrets"
(cd "$FILES" && find . -type f | sed 's#^\./##') | while read -r f; do
  case "$f" in
    secrets/pve.yml) perms=0644 ;; # read by the exporter's non-root user, inside a 0700 directory
    secrets/*) perms=0600 ;;
    *) perms=0644 ;;
  esac
  ct install -d -m 0755 "$DEST/$(dirname "$f")"
  pct push "$VMID" "$FILES/$f" "$DEST/$f" --perms "$perms" </dev/null
done
ct chown 65534:65534 "$DEST/secrets/alertmanager.yml" # alertmanager runs as nobody

echo "== validate"
ct bash -c "cd $DEST && docker compose pull -q"
ct bash -c "cd $DEST && docker compose run --rm --no-deps --entrypoint promtool prometheus check config /etc/prometheus/prometheus.yml"
ct bash -c "cd $DEST && docker compose run --rm --no-deps --entrypoint amtool alertmanager check-config /etc/alertmanager/alertmanager.yml"

echo "== start"
ct bash -c "cd $DEST && docker compose up -d --remove-orphans --force-recreate"
sleep 15
ct bash -c "cd $DEST && docker compose ps --format '{{.Service}}\t{{.Status}}'"

rm -rf "$STAGING"
