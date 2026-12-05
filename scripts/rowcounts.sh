#!/usr/bin/env bash
# Print the exact number of rows in every table of a database, one "table<TAB>rows" line each, sorted.
# Use it to check a restore against the database the backup was taken from:
#
#   diff <(./scripts/rowcounts.sh wealthcortex) <(./scripts/rowcounts.sh wealthcortex_restore_test) && echo identical
#   ./scripts/rowcounts.sh --compose wealthcortex
#
# It only reads. Counts are exact (count(*)), so it takes a while on a large database, and two runs against a
# database in use differ by whatever was written in between.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mode="direct"
if [ "${1:-}" = "--compose" ]; then mode="compose"; shift; fi
db="${1:-${PGDATABASE:-}}"
[ -n "$db" ] || { echo "Usage: rowcounts.sh [--compose] <database>" >&2; exit 2; }
case "$db" in *[!A-Za-z0-9_-]*) echo "Unexpected database name." >&2; exit 2 ;; esac

sql="select format('select %L || chr(9) || count(*) from %I.%I', c.relname, n.nspname, c.relname)
     from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relkind = 'r' order by c.relname \gexec"

if [ "$mode" = "compose" ]; then
  printf '%s\n' "$sql" | "$root/scripts/compose.sh" exec -T db sh -c 'psql -v ON_ERROR_STOP=1 -X -q -At -U "$POSTGRES_USER" -d "$1"' sh "$db"
else
  printf '%s\n' "$sql" | psql -v ON_ERROR_STOP=1 -X -q -At --no-password -d "$db"
fi
