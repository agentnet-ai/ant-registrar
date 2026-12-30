# Database migration preflight

**Requirement.** Before a migration is applied to any database whose contents
matter, including local development databases:

1. a backup is taken;
2. that backup is **restored** to a separate database and compared with the
   original;
3. **if the backup, the restore or the comparison fails, the migration must not
   run.** The failure stops the procedure. It is not a warning, and it is fixed
   before trying again.

This applies to `ant_registrar` and `ant_resolver`. `npm run db:migrate` does
**not** enforce it: the operator does, by chaining the commands as shown below.
Production uses its own managed backups, but the same rule holds: no verified
restore, no migration.

## Why

At ANR-005 closeout (2026-12-30) the `ant_registrar` backup failed to restore,
and the migration ran anyway because the shell did not stop on the error. No
data was affected and the backup was then repaired and verified. Two causes:

- **`mysqldump` output that cannot be restored.** A single-statement trigger is
  stored with its final `;`. `mysqldump` writes it as `...; */;;`, which MySQL
  rejects with error 1064. The correction removes that `;`. `ant_registrar` is
  affected since migration 004, `ant_resolver` since migration 016.
- **`set -e` is not a sufficient gate.** The shell ignores it in several
  contexts, for example inside a list joined with `&&`. Run the procedure as its
  own `bash` process and chain the migration to its exit status.

Dumps taken before this procedure need the same correction before use, including
`anr003-recon-2026-12-29` and `anr004-2026-12-30`. A restore error on a trigger
line is the symptom.

## Procedure (local, MySQL 8)

Save the block as `preflight.sh`. It reads the connection from this
repository's `.env`, prints no credential, refuses a non-loopback host, writes
only to a temporary `<database>_preflight_test` database, and exits non-zero on
any failure.

```bash
#!/usr/bin/env bash
# usage, from the ant-registrar directory: bash preflight.sh <database> <backup directory>
set -Eeuo pipefail
umask 077
DB=$1; DIR=$2; COPY="${DB}_preflight_test"; FILE="$DIR/$DB.sql"
fail() { echo "PREFLIGHT FAILED: $*. DO NOT MIGRATE." >&2; exit 1; }
trap 'fail "command error"' ERR
[[ "$DB" =~ ^[a-z0-9_]+$ ]] || fail "invalid database name"

env_value() { node -e 'process.stdout.write(require("dotenv").parse(require("fs").readFileSync(".env"))[process.argv[1]] || "")' "$1"; }
HOST=$(env_value DB_HOST); PORT=$(env_value DB_PORT); USER_NAME=$(env_value DB_USER)
MYSQL_PWD=$(env_value DB_PASSWORD); export MYSQL_PWD
case "$HOST" in localhost|127.0.0.1|::1) ;; *) fail "host is not loopback" ;; esac
CONN=(-h "$HOST" -P "${PORT:-3306}" -u "$USER_NAME")

# Dump, then remove the ";" that ends a trigger body just before "*/;;".
dump() {
  mysqldump "${CONN[@]}" --single-transaction --routines --triggers --events --hex-blob \
    --set-gtid-purged=OFF --skip-comments "$1" |
    perl -0777 -pe 's{(/\*!50003 TRIGGER (?:(?!\*/;;).)*?);(\s*\*/;;)}{$1$2}gs'
}

mkdir -p "$DIR"
[[ ! -e "$FILE" ]] || fail "$FILE already exists"
dump "$DB" > "$FILE"
[[ -s "$FILE" ]] || fail "empty backup"

# Restore to a separate database, dump that, and require identical output.
mysql "${CONN[@]}" -e "DROP DATABASE IF EXISTS \`$COPY\`; CREATE DATABASE \`$COPY\`"
mysql "${CONN[@]}" "$COPY" < "$FILE" || fail "the backup does not restore"
dump "$COPY" | cmp - "$FILE" || fail "the restored copy differs from the backup"
mysql "${CONN[@]}" -e "DROP DATABASE \`$COPY\`"

(cd "$DIR" && shasum -a 256 "$DB.sql" > "$DB.sql.sha256")
echo "PREFLIGHT PASSED: $FILE"
```

Stop the services first, so that nothing is written between the backup and the
migration. Then run the preflight and the migration as **one chained command**:

```bash
bash preflight.sh ant_registrar ~/db-backups/<change>-<date> && npm run db:migrate
```

For the resolver, run the preflight here with `ant_resolver`, then migrate in
ant-resolver-public with its `DB_*` settings given explicitly:

```bash
bash preflight.sh ant_resolver ~/db-backups/<change>-<date> \
  && (cd ../../ant-resolver-public && DATABASE_URL= DB_HOST=127.0.0.1 DB_NAME=ant_resolver DB_USER=... DB_PASSWORD=... npm run db:migrate)
```

After migrating, run the migration a second time and confirm that existing rows
are unchanged.

If the preflight fails, its temporary database is left in place for diagnosis.
The next run replaces it.

## Restoring

```bash
mysql -h 127.0.0.1 -u <user> -p -e 'CREATE DATABASE <new database>'
mysql -h 127.0.0.1 -u <user> -p <new database> < ~/db-backups/<change>-<date>/<database>.sql
```

Restore into a new database and check it before replacing anything.
