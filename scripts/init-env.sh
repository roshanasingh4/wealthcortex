#!/usr/bin/env bash
# Write the env file of the production stack with freshly generated secrets.
#
#   ./scripts/init-env.sh [--domain wealth.example.com] [--file .env.production]
#
# It never overwrites an existing file (the secrets in it may be the only copy), never prints a secret, and
# leaves the file readable by the current user only. Needs openssl.
set -euo pipefail
umask 077

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
out="${WC_ENV_FILE:-$root/.env.production}"
domain=""

while [ $# -gt 0 ]; do
  case "$1" in
    --domain) domain="${2:?--domain needs a host name}"; shift 2 ;;
    --file) out="${2:?--file needs a path}"; shift 2 ;;
    -h|--help) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

command -v openssl >/dev/null 2>&1 || { echo "openssl is needed to generate the secrets." >&2; exit 1; }
if [ -e "$out" ]; then
  echo "$out already exists. It is left untouched: its secrets may be the only copy." >&2
  exit 1
fi

# URL-safe random text (no "+", "/", "=" or "$": safe in env files, connection strings and shells).
token() { openssl rand -base64 "$1" | tr -d '\n=' | tr '+/' '-_'; }
# The data key must be exactly 32 random bytes; the server reads base64 in either alphabet.
data_key() { token 32; }

template="$root/scripts/production.env.example"
tmp="$(mktemp "${out}.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    WC_DB_OWNER_PASSWORD=*) printf 'WC_DB_OWNER_PASSWORD=%s\n' "$(token 30)" ;;
    WC_APP_DB_PASSWORD=*) printf 'WC_APP_DB_PASSWORD=%s\n' "$(token 30)" ;;
    JWT_SECRET=*) printf 'JWT_SECRET=%s\n' "$(token 48)" ;;
    WC_DATA_KEY=*) printf 'WC_DATA_KEY=%s\n' "$(data_key)" ;;
    WC_DOMAIN=*) if [ -n "$domain" ]; then printf 'WC_DOMAIN=%s\n' "$domain"; else printf '%s\n' "$line"; fi ;;
    "# Settings for docker-compose.prod.yml."*) printf '# Settings for docker-compose.prod.yml, written by scripts/init-env.sh. Holds secrets: never commit or share it.\n' ;;
    "# copies it to .env.production"*) ;;
    *) printf '%s\n' "$line" ;;
  esac
done < "$template" > "$tmp"

if grep -q '__GENERATE__' "$tmp"; then
  echo "A secret was not generated; $out was not written." >&2
  exit 1
fi

chmod 600 "$tmp"
mv "$tmp" "$out"
trap - EXIT

cat >&2 <<EOF
Wrote $out (readable by you only) with new values for:
  WC_DB_OWNER_PASSWORD, WC_APP_DB_PASSWORD, JWT_SECRET, WC_DATA_KEY

Before anything else:
  1. Copy WC_DATA_KEY into your password manager or secrets store, somewhere that is NOT where the
     database backups go. Without it the encrypted fields in the database can never be read again.
  2. Set WC_DOMAIN in the file if you did not pass --domain.
EOF
