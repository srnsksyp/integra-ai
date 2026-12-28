# Database Migration Runbook

This runbook describes how to author, validate, apply, and recover from schema changes in the Neon/PostgreSQL database.

The repository uses:

- [`drizzle.config.ts`](../drizzle.config.ts) for the Drizzle CLI.
- [`src/db/schema.ts`](../src/db/schema.ts) as the application schema source.
- [`drizzle/`](../drizzle/) for committed migration SQL.
- [`package.json`](../package.json) for the existing `db:push` and `db:studio` scripts.
- [`env.example`](../env.example) for the environment-variable template.

The migration directory currently contains hand-authored SQL files and does not contain Drizzle journal or snapshot metadata. Use the manual SQL workflow below for these files. A future metadata-backed migration workflow must be introduced deliberately and tested before it replaces the current process.

## 1. Prerequisites

Install:

- Git
- Node.js and npm
- Repository dependencies (`npm install --legacy-peer-deps`)
- `psql` if you plan to apply or inspect SQL directly

Set `DATABASE_URL` to a PostgreSQL connection URL for the database you intend to change. The URL must include the SSL settings supplied by Neon:

```text
postgresql://USER:PASSWORD@HOST/DATABASE?sslmode=require
```

`drizzle.config.ts` loads `dotenv/config`, which reads `.env` rather than Next.js's `.env.local`. For CLI commands, export `DATABASE_URL` in the shell or use an explicit shell assignment. Never commit a real URL.

Before any database change:

1. Confirm the database name, host, branch, and role from the connection URL.
2. Confirm the intended target with the database owner.
3. Make sure the target branch or database has a verified backup, export, or point-in-time restore option. Do not assume a restore method exists in every environment.
4. Use a Neon branch for validation whenever possible.

## 2. Choose the migration workflow

### Use migrations for shared and production databases

Use an ordered, reviewed SQL migration for schema changes that will be shared by developers or applied to production. A migration must have a forward statement and a documented rollback responsibility.

Do not rely on `drizzle-kit push` in production. `push` compares the current schema and database and can propose destructive changes without a durable, ordered migration history. It is useful only for disposable development databases or throwaway experiments.

### Use `drizzle-kit push` only for local experiments

The existing `npm run db:push` script runs `drizzle-kit push`. It is appropriate only for a disposable development database when the schema can be rebuilt. Before running it:

- Use a development or branch database URL.
- Review the statements Drizzle proposes.
- Use `--strict` so Drizzle asks for confirmation.
- Use `--verbose` to print the statements.

Example:

```bash
DATABASE_URL='postgresql://USER:PASSWORD@DEV_HOST/DEV_DATABASE?sslmode=require' \
  npx drizzle-kit push --config drizzle.config.ts --strict --verbose
```

Decline the confirmation if the proposed change is not expected. Do not use this command to repair or recover a production database.

## 3. Author a migration

1. Update [`src/db/schema.ts`](../src/db/schema.ts) to represent the desired final schema.
2. Determine the next migration sequence number by inspecting [`drizzle/`](../drizzle/). Existing names use a four-digit index and a short snake-case description, for example `0003_meeting_tasks.sql`.
3. Create a new file with the next available index, for example `0004_add_agents_timezone.sql`.
4. Write PostgreSQL SQL that changes the database from the previous state to the new state.
5. Add an explicit rollback plan to the pull request, even if the rollback is not committed as a second SQL file.

Migration names must be unique and ordered. Do not reuse an existing index or edit an already-applied migration. If two pull requests create the same index, resolve the conflict before merging.

For a metadata-backed Drizzle migration workflow, run:

```bash
npx drizzle-kit generate --config drizzle.config.ts --name add_agents_timezone
```

This command writes generated migration artifacts. Review every generated SQL statement and any metadata it creates. The current repository does not have the `drizzle/meta` journal/snapshots required by `drizzle-kit migrate`, so do not assume that `drizzle-kit migrate` can apply the existing files.

For the current hand-authored workflow, create the SQL file directly. Keep statements idempotent only when that is intentional; ordinary forward migrations should be run once in sequence.

## 4. Review migrations

Every migration review should answer:

- Does the SQL match the schema change in `src/db/schema.ts`?
- Is the migration sequence correct?
- Does it preserve existing data and application compatibility?
- Is the forward migration safe for the expected row count and lock duration?
- Is the rollback procedure known and tested?
- Does the database have a verified backup or recovery option?

Treat these changes as destructive or high-risk until proven otherwise:

- Dropping a table or column.
- Renaming a table or column.
- Changing a column type.
- Adding a `NOT NULL` column without a safe backfill.
- Adding a unique constraint or index to data that may contain duplicates.
- Changing enum values or constraints.
- Truncating or deleting rows.

For destructive changes, require an explicit data-preservation strategy, a staged deployment plan, and a rollback owner. A rollback cannot restore deleted data unless the database was backed up or the data was copied before the change.

## 5. Sample add-column workflow

The existing [`0000_add_agent_voice.sql`](../drizzle/0000_add_agent_voice.sql) shows a simple forward change:

```sql
ALTER TABLE "agents"
ADD COLUMN "voice" text DEFAULT 'alloy' NOT NULL;
```

For a new column, follow the same pattern:

1. Add the column to the `agents` table in [`src/db/schema.ts`](../src/db/schema.ts).
2. Create `drizzle/0004_add_agents_timezone.sql`.
3. Write the forward migration:

   ```sql
   ALTER TABLE "agents"
   ADD COLUMN "timezone" text DEFAULT 'UTC' NOT NULL;
   ```

4. Document the rollback:

   ```sql
   ALTER TABLE "agents"
   DROP COLUMN "timezone";
   ```

5. Validate the migration in a Neon branch.
6. Apply it to the intended database only after review and backup verification.

The rollback is intentionally not a data recovery mechanism. If the column contained application data before it was dropped, restore that data from a backup or a pre-change copy.

## 6. Validate before applying

### Review command syntax without changing a database

Use CLI help to confirm command flags without applying changes:

```bash
npx drizzle-kit generate --help
npx drizzle-kit migrate --help
npx drizzle-kit push --help
```

If the repository has Drizzle migration metadata, use `drizzle-kit check` to verify metadata consistency:

```bash
npx drizzle-kit check --config drizzle.config.ts
```

The current repository has no `drizzle/meta` directory, so this check is not a substitute for reviewing the hand-authored SQL.

### Validate on a Neon branch

Create a Neon branch from the database state that the migration will run against. Copy the branch connection URL and use it for every validation command.

Run the SQL with stop-on-error behavior:

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f drizzle/0004_add_agents_timezone.sql
```

For a migration that contains multiple statements, verify the database state with read-only queries after applying it. For example:

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c \
  "SELECT column_name, data_type, column_default, is_nullable
   FROM information_schema.columns
   WHERE table_schema = 'public'
     AND table_name = 'agents'
     AND column_name = 'timezone';"
```

Also run the application checks that exercise the changed schema:

```bash
npm run build
```

Do not consider a migration valid because the SQL command exited successfully. Confirm the resulting schema, data constraints, and application behavior.

## 7. Apply a migration

For the current SQL workflow:

1. Confirm `DATABASE_URL` targets the intended database.
2. Verify the backup/export/recovery option.
3. Apply one migration at a time in sequence:

   ```bash
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f drizzle/0004_add_agents_timezone.sql
   ```

4. Verify the schema and representative data.
5. Run application smoke tests.
6. Record the migration file and database target in the deployment record.

For a future metadata-backed workflow, use `npx drizzle-kit migrate --config drizzle.config.ts` only after the metadata and migration journal have been introduced and validated in a branch. The current repository's migration files do not contain the metadata that command expects.

Never apply an older migration after a newer migration unless the sequence and database state have been explicitly reviewed.

## 8. Recover from failure

Stop further deployments and database changes when a migration fails.

1. Preserve the command output and database error. Redact credentials and sensitive data.
2. Confirm whether the migration was partially applied.
3. Query the database schema and relevant data; do not assume that a failed SQL file made no changes.
4. If the migration was wrapped in a transaction and rolled back, fix the SQL and re-run it from the previous known state.
5. If the migration was not transactional, apply only the documented compensating statements needed to return to the known state.
6. Run the rollback SQL only after confirming it cannot destroy data that must be preserved.
7. Re-run schema and application verification before resuming deployment.

Example rollback for the sample column:

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c \
  'ALTER TABLE "agents" DROP COLUMN "timezone";'
```

If the database has a verified Neon point-in-time restore or backup, use it according to the team's recovery procedure. A restore may replace newer changes, so confirm the recovery point and coordinate with other database users.

If neither a backup nor a tested rollback is available, stop and escalate. Do not invent a recovery procedure or use `drizzle-kit push` to force the database back to the schema.

## 9. Neon branching

Use a Neon branch to test migrations without changing the primary database:

1. Create a branch from the database state that production or the target environment currently has.
2. Copy the branch connection URL.
3. Set `DATABASE_URL` to that branch URL.
4. Apply and verify the migration.
5. Run application checks against the branch.
6. Delete the branch after the test if it is no longer needed.

Use a separate branch for each migration candidate when changes could interfere. Never copy a production URL into a documentation file or commit it.

## 10. Existing migration files

The committed SQL files are:

- [`0000_add_agent_voice.sql`](../drizzle/0000_add_agent_voice.sql)
- [`0001_webhook_events.sql`](../drizzle/0001_webhook_events.sql)
- [`0002_meeting_decision_items.sql`](../drizzle/0002_meeting_decision_items.sql)
- [`0002_meetings_scheduled_at.sql`](../drizzle/0002_meetings_scheduled_at.sql)
- [`0002_preserve_meetings.sql`](../drizzle/0002_preserve_meetings.sql)
- [`0003_meeting_tasks.sql`](../drizzle/0003_meeting_tasks.sql)

The three `0002` files are historical and must be reviewed together when reconstructing database state. Do not assume that a numeric prefix alone proves a single linear migration order.
