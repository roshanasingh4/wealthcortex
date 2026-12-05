#!/usr/bin/env bash
# Restore a backup written by scripts/backup.sh.
#
#   ./scripts/restore.sh --file backups/wealthcortex-...dump --target wealthcortex_restore_test
#   ./scripts/restore.sh --compose --file backups/wealthcortex-...dump.age --target wealthcortex --replace
#
#   --file F        the backup (.dump, or .dump.age / .dump.gpg / .dump.enc: decrypted on the fly, never to disk)
#   --target NAME   the database to restore INTO. It is created; it must not exist unless --replace is given.
#   --replace       drop the target first. Asks you to type the database name (or set RESTORE_CONFIRM=NAME).
#                   Stop the application before replacing the database it is using.
#   --compose       restore into the database container of the production stack; without it, PGHOST / PGPORT /
#                   PGUSER / PGPASSWORD say where (the role must be allowed to create databases).
#
# Decryption: age needs BACKUP_AGE_IDENTITY_FILE (the private key file); a gpg public-key backup uses your
# keyring; a passphrase backup needs BACKUP_PASSPHRASE_FILE.
#
# Objects are restored as owned by the role that runs the restore, and without the grants of the original
# database. Afterwards run the migration step (./scripts/compose.sh run --rm migrate, or npm run db:prepare
# -w server): it applies any migrations newer than the backup and grants the application role again.
#
# Always test a restore into a scratch database first, and compare with ./scripts/rowcounts.sh.
set -euo pipefail
umask 077

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
mode="direct"; file=""; target=""; replace="no"
while [ $# -gt 0 ]; do
  case "$1" in
    --compose) mode="compose"; shift ;;
    --file) file="${2:?--file needs a path}"; shift 2 ;;
    --target) target="${2:?--target needs a database name}"; shift 2 ;;
    --replace) replace="yes"; shift ;;
    -h|--help) sed -n '2,21p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1 (try --help)" >&2; exit 2 ;;
  esac
done

say() { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }
fail() { say "RESTORE FAILED: $*"; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || fail "$1 is not installed"; }

[ -n "$file" ] && [ -n "$target" ] || { echo "Usage: restore.sh [--compose] --file <backup> --target <database> [--replace]" >&2; exit 2; }
[ -r "$file" ] && [ -s "$file" ] || fail "cannot read $file"
case "$target" in *[!a-z0-9_]*|"") fail "the target database name may hold lower-case letters, digits and underscore only" ;; esac
case "$target" in postgres|template0|template1) fail "\"$target\" is a system database" ;; esac

compose() { "$root/scripts/compose.sh" "$@"; }

if [ "$mode" = "compose" ]; then
  need docker
  psql_admin() { compose exec -T db sh -c 'psql -v ON_ERROR_STOP=1 -X -q -At -U "$POSTGRES_USER" -d postgres "$@"' sh "$@"; }
  restore_into() { compose exec -T db sh -c 'pg_restore --no-owner --no-privileges --exit-on-error --single-transaction -U "$POSTGRES_USER" -d "$1"' sh "$1"; }
else
  need psql
  need pg_restore
  psql_admin() { psql -v ON_ERROR_STOP=1 -X -q -At --no-password -d postgres "$@"; }
  restore_into() { pg_restore --no-owner --no-privileges --exit-on-error --single-transaction --no-password -d "$1"; }
fi

# The checksum written beside the backup catches a damaged or half-copied file before anything is dropped.
if [ -r "$file.sha256" ]; then
  expected="$(cut -d' ' -f1 < "$file.sha256")"
  if command -v sha256sum >/dev/null 2>&1; then actual="$(sha256sum "$file" | cut -d' ' -f1)"; else actual="$(shasum -a 256 "$file" | cut -d' ' -f1)"; fi
  [ "$expected" = "$actual" ] || fail "checksum mismatch: $file is damaged or incomplete"
  say "checksum ok"
else
  say "no $file.sha256 beside the backup: checksum not verified"
fi

decrypt() {
  case "$file" in
    *.age)
      need age
      [ -r "${BACKUP_AGE_IDENTITY_FILE:-}" ] || fail "set BACKUP_AGE_IDENTITY_FILE to the age private key file"
      age --decrypt -i "$BACKUP_AGE_IDENTITY_FILE" "$file" ;;
    *.gpg)
      need gpg
      if [ -n "${BACKUP_PASSPHRASE_FILE:-}" ]; then
        gpg --batch --quiet --pinentry-mode loopback --passphrase-file "$BACKUP_PASSPHRASE_FILE" --decrypt "$file"
      else
        gpg --batch --quiet --decrypt "$file"
      fi ;;
    *.enc)
      need openssl
      [ -r "${BACKUP_PASSPHRASE_FILE:-}" ] || fail "set BACKUP_PASSPHRASE_FILE to the file holding the passphrase"
      openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -pass "file:$BACKUP_PASSPHRASE_FILE" -in "$file" ;;
    *) cat "$file" ;;
  esac
}

exists="$(psql_admin -c "select 1 from pg_database where datname = '$target'")" || fail "cannot reach the database server"
if [ "$exists" = "1" ]; then
  [ "$replace" = "yes" ] || fail "database \"$target\" already exists. Restore into a new name, or pass --replace to drop it first."
  confirm="${RESTORE_CONFIRM:-}"
  if [ -z "$confirm" ] && [ -t 0 ]; then
    printf 'This DROPS the database "%s" and everything in it. Type its name to continue: ' "$target" >&2
    read -r confirm
  fi
  [ "$confirm" = "$target" ] || fail "not confirmed (type the database name, or set RESTORE_CONFIRM=$target). Nothing was changed."
  say "dropping database \"$target\""
  # Fails, on purpose, while anything is still connected: stop the application first.
  psql_admin -c "drop database \"$target\"" || fail "could not drop \"$target\": stop the application (and any other session) and try again"
fi

say "creating database \"$target\""
psql_admin -c "create database \"$target\"" || fail "could not create \"$target\""

say "restoring $(basename "$file") into \"$target\""
# One transaction: either the whole backup is in, or the new database is empty. pipefail catches a failed decrypt.
if ! decrypt | restore_into "$target"; then
  fail "the restore did not complete; \"$target\" was left empty. Check the decryption settings and the messages above."
fi

say "done: \"$target\" restored. Next: run the migration step so that the application role is granted again"
say "      (./scripts/compose.sh run --rm migrate, or npm run db:prepare -w server), then compare with ./scripts/rowcounts.sh"
