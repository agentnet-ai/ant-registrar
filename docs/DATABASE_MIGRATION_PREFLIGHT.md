# Database migration preflight

**Requirement.** Before a migration is applied to any database whose contents
matter, including local development databases:

1. a backup is taken;
2. that backup is **restored** to a separate database and compared with the
   original;
3. **if the backup, the restore or the comparison fails, the migration must not
   run.** The failure stops the procedure. It is not a warning, and it is fixed
   before trying again.

This applies to `ant_registrar` and `ant_resolver`. Since ANR-006 the commands
**enforce it themselves**: `npm run db:migrate` in both repositories, and
`npm run db:init` in ant-resolver-public (`scripts/migrationPreflight.js`, the
same file in both). There is no option to skip it.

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

## Procedure

Stop the services first, so that nothing is written between the backup and the
migration. Then migrate:

```bash
npm run db:migrate
```

| Database | What the command does first |
|---|---|
| Local, with tables | Backs it up to `~/db-backups/<database>-<time>/`, restores that file to a temporary database, compares a new dump of it (triggers included) with the backup, and drops the temporary database. |
| Empty | Nothing: there is nothing to lose. |
| Any other host | Refuses, unless `MIGRATION_VERIFIED_BACKUP=<reference>` names the managed backup whose restore was verified. The command cannot check that statement; the operator answers for it. |

Any failure ends with `NOTHING WAS MIGRATED` and a non-zero exit. A database
that cannot be reached is a failure too. `MIGRATION_BACKUP_DIR` chooses another
directory; an existing backup is never overwritten. `mysql` and `mysqldump` must
be installed.

Backups contain everything in the database. They are readable only by their
owner and are never deleted automatically.

The library function `runMigrations()` is not gated: tests use it on scratch
databases. Do not use it on a database that matters.

## Restoring

```bash
mysql -h 127.0.0.1 -u <user> -p -e 'CREATE DATABASE <new database>'
mysql -h 127.0.0.1 -u <user> -p <new database> < ~/db-backups/<change>-<date>/<database>.sql
```

Restore into a new database and check it before replacing anything.
