#!/usr/bin/env bash
set -euo pipefail

project_dir=$(cd "$(dirname "$0")/.." && pwd)
venv_dir="$project_dir/ai/.venv"

if [[ -f "$project_dir/ai/.env" ]]; then
  # shellcheck disable=SC1091
  source "$project_dir/ai/.env"
fi
if [[ -n "${PIXIV_CLEANER_CUDA_DEVICE:-}" ]]; then
  export CUDA_VISIBLE_DEVICES="$PIXIV_CLEANER_CUDA_DEVICE"
fi

if [[ ! -x "$venv_dir/bin/python" ]]; then
  python3 -m venv "$venv_dir"
  "$venv_dir/bin/pip" install --upgrade pip
  "$venv_dir/bin/pip" install -r "$project_dir/ai/requirements.txt"
fi

exec "$venv_dir/bin/python" -m uvicorn ai.server:app --host 127.0.0.1 --port 8766
