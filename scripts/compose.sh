#!/usr/bin/env bash
# Docker Compose for the production stack, with the env file and compose file filled in:
#
#   ./scripts/compose.sh up -d
#   ./scripts/compose.sh run --rm migrate
#   ./scripts/compose.sh logs -f app
#
# WC_ENV_FILE picks another env file (default: .env.production in the repository root).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
env_file="${WC_ENV_FILE:-$root/.env.production}"

if [ ! -f "$env_file" ]; then
  echo "No env file at $env_file. Create it with ./scripts/init-env.sh (or set WC_ENV_FILE)." >&2
  exit 1
fi

exec docker compose --env-file "$env_file" -f "$root/docker-compose.prod.yml" "$@"
