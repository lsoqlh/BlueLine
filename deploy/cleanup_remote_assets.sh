#!/usr/bin/env bash
# Clean old Vite hashed assets on the server without breaking the current build.
# Usage:
#   ASSET_DRY_RUN=1 ./deploy/cleanup_remote_assets.sh [root@your-host|your-host]
set -euo pipefail

SERVER="${1:-${SERVER:-root@your-host}}"
if [[ "${SERVER}" != *@* ]]; then
  SERVER="root@${SERVER}"
fi

DEST="${DEST:-/var/www/blueline}"
ASSET_KEEP_DAYS="${ASSET_KEEP_DAYS:-14}"
ASSET_DRY_RUN="${ASSET_DRY_RUN:-0}"

if ! [[ "${ASSET_KEEP_DAYS}" =~ ^[0-9]+$ ]] || [[ "${ASSET_KEEP_DAYS}" -lt 1 ]]; then
  echo "ASSET_KEEP_DAYS must be a positive integer." >&2
  exit 2
fi

CONTROL_DIR="/tmp"
CONTROL_ID="$(printf '%s' "$SERVER" | tr -cd 'A-Za-z0-9' | tail -c 24)"
CONTROL_PATH="${SSH_CONTROL_PATH:-${CONTROL_DIR}/blssh-${CONTROL_ID:-default}}"
DEFAULT_SSH_KEY="${HOME}/.ssh/codex"
if [[ -z "${SSH_KEY:-}" && -f "${DEFAULT_SSH_KEY}" ]]; then
  SSH_KEY="${DEFAULT_SSH_KEY}"
fi
SSH_CMD=(ssh)
if [[ -n "${SSH_KEY:-}" ]]; then
  SSH_CMD+=( -i "${SSH_KEY}" -o IdentitiesOnly=yes )
fi
SSH_CMD+=( -o ControlMaster=auto -o ControlPath="${CONTROL_PATH}" -o ControlPersist=10m )

"${SSH_CMD[@]}" "$SERVER" \
  "DEST=$(printf '%q' "$DEST") ASSET_KEEP_DAYS=$(printf '%q' "$ASSET_KEEP_DAYS") ASSET_DRY_RUN=$(printf '%q' "$ASSET_DRY_RUN") bash -s" <<'REMOTE'
set -euo pipefail

DIST="${DEST}/dist"
ASSETS="${DIST}/assets"
INDEX="${DIST}/index.html"

if [[ ! -d "${ASSETS}" ]]; then
  echo "[assets] skip: ${ASSETS} does not exist"
  exit 0
fi

if [[ ! -f "${INDEX}" ]]; then
  echo "[assets] skip: ${INDEX} does not exist"
  exit 0
fi

tmpdir="$(mktemp -d)"
trap 'rm -rf "${tmpdir}"' EXIT

keep="${tmpdir}/keep"
scan="${tmpdir}/scan"
next="${tmpdir}/next"
candidates="${tmpdir}/candidates"
: > "${keep}"
: > "${scan}"

asset_name_pattern='[A-Za-z0-9._-]+\.(js|css|png|jpe?g|webp|gif|svg|ico|woff2?|ttf|map)'

collect_refs() {
  local file="$1"
  grep -Eo "${asset_name_pattern}" "${file}" 2>/dev/null || true
}

# Start from the files referenced by index.html, then follow JS/CSS references to
# keep the active lazy-loaded chunk graph as well as directly linked media/fonts.
collect_refs "${INDEX}" | sort -u > "${scan}"

for _ in 1 2 3; do
  : > "${next}"
  while IFS= read -r name; do
    [[ -n "${name}" ]] || continue
    grep -Fxq "${name}" "${keep}" && continue
    echo "${name}" >> "${keep}"
    if [[ "${name}" == *.js || "${name}" == *.css ]]; then
      ref_file="${ASSETS}/${name}"
      if [[ -f "${ref_file}" ]]; then
        collect_refs "${ref_file}" >> "${next}"
      fi
    fi
  done < "${scan}"
  sort -u "${next}" > "${scan}"
done

sort -u -o "${keep}" "${keep}"

before_size="$(du -sh "${ASSETS}" 2>/dev/null | awk '{print $1}')"
before_count="$(find "${ASSETS}" -type f | wc -l | tr -d ' ')"

find "${ASSETS}" -type f -mtime +"${ASSET_KEEP_DAYS}" -print > "${candidates}"

candidate_count=0
deleted_count=0
kept_current_count=0

while IFS= read -r file; do
  [[ -n "${file}" ]] || continue
  candidate_count=$((candidate_count + 1))
  base="$(basename "${file}")"
  if grep -Fxq "${base}" "${keep}"; then
    kept_current_count=$((kept_current_count + 1))
    continue
  fi
  if [[ "${ASSET_DRY_RUN}" == "1" ]]; then
    echo "[assets] would delete ${file}"
  else
    rm -f -- "${file}"
    deleted_count=$((deleted_count + 1))
    echo "[assets] deleted ${base}"
  fi
done < "${candidates}"

after_size="$(du -sh "${ASSETS}" 2>/dev/null | awk '{print $1}')"
after_count="$(find "${ASSETS}" -type f | wc -l | tr -d ' ')"

if [[ "${ASSET_DRY_RUN}" == "1" ]]; then
  echo "[assets] dry run complete: candidates=${candidate_count}, current_refs_kept=${kept_current_count}, before=${before_count}/${before_size}, after=${after_count}/${after_size}"
else
  find "${ASSETS}" -type d -empty -delete
  echo "[assets] cleanup complete: deleted=${deleted_count}, current_refs_kept=${kept_current_count}, before=${before_count}/${before_size}, after=${after_count}/${after_size}"
fi
REMOTE
