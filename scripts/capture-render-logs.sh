#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: npm run capture-logs -- WORKER [--limit COUNT]

Workers:
  production-recovery-worker
  production-messaging-worker
  production-workers            Capture both production workers

By default, stream logs until Ctrl+C. Use --limit COUNT for a snapshot.
Logs are saved in logs/render/ using your Render CLI login.
EOF
}

recovery_service_id=srv-dbpoil6c6qcc73e541j0
messaging_service_id=srv-dbpojjmc6qcc73e56on0
worker=${1:-}

case "$worker" in
  production-recovery-worker) resource_ids=$recovery_service_id ;;
  production-messaging-worker) resource_ids=$messaging_service_id ;;
  production-workers) resource_ids="$recovery_service_id,$messaging_service_id" ;;
  -h|--help) usage; exit 0 ;;
  *) usage >&2; exit 64 ;;
esac
shift

if [[ $# -eq 0 ]]; then
  log_options=(--tail)
elif [[ $# -eq 2 && $1 == --limit && ${2:-} =~ ^[1-9][0-9]*$ ]]; then
  log_options=(--limit "$2")
else
  usage >&2
  exit 64
fi

if ! command -v render >/dev/null 2>&1; then
  printf '%s\n' 'Install the Render CLI before running capture-logs.' >&2
  exit 69
fi

umask 077
log_directory=logs/render
mkdir -p "$log_directory"
log_file="$log_directory/$worker-$(date -u +%Y%m%dT%H%M%SZ)-$$.log"
printf 'Saving Render logs to %s/%s\n' "$PWD" "$log_file"

env -u RENDER_API_KEY render logs --resources "$resource_ids" \
  --output text "${log_options[@]}" 2>&1 | tee "$log_file"
