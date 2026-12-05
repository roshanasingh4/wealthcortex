#!/usr/bin/env bash
# Back up the WealthCortex database: one pg_dump custom-format file per run, checked, optionally encrypted,
# with a checksum beside it; old backups are removed after a number of days.
#
#   ./scripts/backup.sh --compose          the database container of the production stack (docker-compose.prod.yml)
#   ./scripts/backup.sh                    any PostgreSQL, using PGHOST / PGPORT / PGUSER / PGPASSWORD / PGDATABASE
#
# Everything WealthCortex stores is in the database: uploaded account documents, import files and generated
# reports are rows (bytea columns), not files on disk. A database backup is therefore a complete backup of the
# data. It does NOT contain the secrets (JWT_SECRET, WC_DATA_KEY): keep those separately. See docs/deploy.md.
#
# Settings (environment):
#   BACKUP_DIR                where backups are written (default: ./backups, created with a .gitignore inside)
#   BACKUP_KEEP_DAYS          remove this database's backups older than this many days (default 14; 0 = keep all)
#   BACKUP_KEEP_MIN           never remove the newest N backups, whatever their age (default 3)
#   BACKUP_PREFIX             first part of the file name (default: wealthcortex)
# Encryption (optional, first one that is set wins):
#   BACKUP_AGE_RECIPIENT      an age public key (age1...); or BACKUP_AGE_RECIPIENTS_FILE, a file of them
#   BACKUP_GPG_RECIPIENT      a GnuPG key id or address in the local keyring
#   BACKUP_PASSPHRASE_FILE    a file holding a passphrase (symmetric: gpg AES-256, or openssl AES-256 without gpg)
# A passphrase is only ever read from a file, never from the command line or an environment variable.
#
# Exit status: 0 = a verified backup was written; anything else = no usable backup was written.
set -euo pipefail
umask 077

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mode="direct"
while [ $# -gt 0 ]; do
  case "$1" in
    --compose) mode="compose"; shift ;;
    -h|--help) sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1 (try --help)" >&2; exit 2 ;;
  esac
done

backup_dir="${BACKUP_DIR:-$root/backups}"
keep_days="${BACKUP_KEEP_DAYS:-14}"
keep_min="${BACKUP_KEEP_MIN:-3}"
prefix="${BACKUP_PREFIX:-wealthcortex}"
case "$keep_days$keep_min" in *[!0-9]*) echo "BACKUP_KEEP_DAYS and BACKUP_KEEP_MIN must be whole numbers." >&2; exit 2 ;; esac
case "$prefix" in *[!A-Za-z0-9_-]*|"") echo "BACKUP_PREFIX may hold letters, digits, dash and underscore only." >&2; exit 2 ;; esac

say() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }
fail() { say "BACKUP FAILED: $*"; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || fail "$1 is not installed"; }

compose() { "$root/scripts/compose.sh" "$@"; }

if [ "$mode" = "compose" ]; then
  need docker
  # The dump runs inside the database container, with that container's own pg_dump and credentials.
  db_name="$(compose exec -T db sh -c 'printf %s "$POSTGRES_DB"')" || fail "the db service is not running"
  dump() { compose exec -T db sh -c 'pg_dump --format=custom --compress=6 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'; }
  list() { compose exec -T db pg_restore --list; }
else
  need pg_dump
  need pg_restore
  db_name="${PGDATABASE:?Set PGDATABASE (and PGHOST, PGUSER, PGPASSWORD or ~/.pgpass), or use --compose}"
  dump() { pg_dump --format=custom --compress=6 --no-password -d "$db_name"; }
  list() { pg_restore --list; }
fi
case "$db_name" in *[!A-Za-z0-9_-]*|"") fail "unexpected database name" ;; esac

# How the file is encrypted, decided before any work is done.
cipher="none"; ext=""
if [ -n "${BACKUP_AGE_RECIPIENT:-}" ] || [ -n "${BACKUP_AGE_RECIPIENTS_FILE:-}" ]; then
  need age; cipher="age"; ext=".age"
elif [ -n "${BACKUP_GPG_RECIPIENT:-}" ]; then
  need gpg; cipher="gpg-recipient"; ext=".gpg"
elif [ -n "${BACKUP_PASSPHRASE_FILE:-}" ]; then
  [ -r "$BACKUP_PASSPHRASE_FILE" ] && [ -s "$BACKUP_PASSPHRASE_FILE" ] || fail "BACKUP_PASSPHRASE_FILE is missing, unreadable or empty"
  if command -v gpg >/dev/null 2>&1; then cipher="gpg-passphrase"; ext=".gpg"; else need openssl; cipher="openssl"; ext=".enc"; fi
fi

encrypt() {
  case "$cipher" in
    age)
      if [ -n "${BACKUP_AGE_RECIPIENT:-}" ]; then age -r "$BACKUP_AGE_RECIPIENT"; else age -R "$BACKUP_AGE_RECIPIENTS_FILE"; fi ;;
    gpg-recipient) gpg --batch --yes --quiet --trust-model always --encrypt --recipient "$BACKUP_GPG_RECIPIENT" ;;
    gpg-passphrase) gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-file "$BACKUP_PASSPHRASE_FILE" --symmetric --cipher-algo AES256 ;;
    openssl) openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -pass "file:$BACKUP_PASSPHRASE_FILE" ;;
  esac
}

sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

mkdir -p "$backup_dir"
# Backups hold client data: make sure a backup folder inside a checkout can never be committed.
[ -e "$backup_dir/.gitignore" ] || printf '*\n' > "$backup_dir/.gitignore"

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
name="${prefix}-${db_name}-${stamp}.dump"
plain="$backup_dir/.${name}.partial"
final="$backup_dir/${name}${ext}"
trap 'rm -f "$plain" "$final.partial"' EXIT

say "backing up database \"$db_name\" ($mode) to $final"
dump > "$plain" || fail "pg_dump did not finish"
[ -s "$plain" ] || fail "pg_dump wrote nothing"

# A dump that pg_restore cannot read is not a backup. Count the tables in it while we are here.
tables="$(list < "$plain" | grep -c ' TABLE DATA ' || true)"
[ "${tables:-0}" -gt 0 ] || fail "the dump cannot be read back, or holds no tables"

if [ "$cipher" = "none" ]; then
  mv "$plain" "$final.partial"
else
  encrypt < "$plain" > "$final.partial" || fail "encryption ($cipher) failed"
  [ -s "$final.partial" ] || fail "encryption ($cipher) wrote nothing"
  rm -f "$plain"
fi
mv "$final.partial" "$final"
printf '%s  %s\n' "$(sha256 "$final")" "$(basename "$final")" > "$final.sha256"
trap - EXIT

size="$(wc -c < "$final" | tr -d ' ')"
say "done: $(basename "$final") ($size bytes, $tables tables, encryption: $cipher)"
[ "$cipher" != "none" ] || say "note: this backup is NOT encrypted. Keep it on encrypted storage, or set one of the BACKUP_* encryption settings."

# Retention: only files of this prefix and database, only older than BACKUP_KEEP_DAYS, never the newest BACKUP_KEEP_MIN.
if [ "$keep_days" -gt 0 ]; then
  removed=0
  index=0
  # Names sort by their UTC timestamp, so reverse name order is newest first.
  while IFS= read -r old; do
    [ -n "$old" ] || continue
    index=$((index + 1))
    [ "$index" -gt "$keep_min" ] || continue
    if [ -n "$(find "$old" -maxdepth 0 -type f -mtime +"$keep_days" 2>/dev/null)" ]; then
      rm -f -- "$old" "$old.sha256"
      removed=$((removed + 1))
    fi
  done <<EOF
$(find "$backup_dir" -maxdepth 1 -type f -name "${prefix}-${db_name}-*.dump*" ! -name '*.sha256' ! -name '*.partial' | sort -r)
EOF
  say "retention: removed $removed backup(s) older than $keep_days days (the newest $keep_min are always kept)"
fi
