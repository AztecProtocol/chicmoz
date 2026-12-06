# Migrations

Three services own Drizzle migrations: `explorer-api`, `aztec-listener` and
`ethereum-listener`, each in `services/<service>/migrations/`. Each runs
`yarn migrate` (`runMigrations()` in `@chicmoz-pkg/postgres-helper`) before
the service starts. This page covers writing a migration, its down file, and
undoing one.

## Writing a migration

1. Add `migrations/<tag>.sql` and append its entry to
   `migrations/meta/_journal.json` by hand (`yarn generate` cannot run on
   explorer-api's snapshot chain,
   [#121](https://github.com/AztecProtocol/chicmoz/issues/121)). The tag is `NNNN_snake_case`, the
   next number in that service's chain.
2. Set its `when` to one more than the highest `when` in the journal.
   Drizzle applies an entry only when its `when` is above the newest applied
   one, so an entry dated lower is skipped for good on every database that
   already ran a later one. The unit tests refuse that.
3. Never edit or reorder a merged migration or journal entry; append a new
   one. CI compares them with the base commit.
4. Add its down file, `migrations/down/<tag>.sql` (below). CI fails a PR that
   adds a migration without one.

A one-off data fix that depends only on the schema, stays inside one
database and is safe while the old code still writes can be a migration too.
Give it a coded row bound, so it stops rather than rewrites more rows than
it should:

```sql
DO $$
DECLARE n int;
BEGIN
  UPDATE "t" SET "c" = 0 WHERE "c" < 0;
  GET DIAGNOSTICS n = ROW_COUNT;
  IF n > 1000 THEN RAISE EXCEPTION 'expected at most 1000 rows, got %', n; END IF;
END $$;
```

## Down files

A down file undoes one migration: the schema, the journal row, and the rows
the migration changed. It is one of two kinds.

**Reversible.** One transaction that takes the migration lock, refuses
unless its migration is the newest applied, runs the statements that undo
it, and deletes its journal row (so the next `yarn migrate` applies it
again). Only comments may stand outside it. `reversibleDownFile(when,
reverse)` in `@chicmoz-pkg/postgres-helper` writes the frame; the parser
accepts nothing else:

```sql
-- What the down file restores and any precondition, in a sentence or two.
BEGIN ISOLATION LEVEL READ COMMITTED;
SELECT pg_advisory_xact_lock(1634891045::int4, 0::int4);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "drizzle"."__drizzle_migrations" WHERE "created_at" > <when>) THEN
    RAISE EXCEPTION 'a newer migration is applied; reverse it first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = <when>) THEN
    RAISE EXCEPTION 'this migration is not applied';
  END IF;
END
$$;
ALTER TABLE "t" DROP COLUMN IF EXISTS "c";
DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = <when>;
COMMIT;
```

**Irreversible.** A first line `-- irreversible: <what is lost>` and
nothing but comments. Use it when the schema or the data cannot come back:
a dropped column or table, a lossy type change, rows changed or deleted.
`yarn migrate:down` refuses it, so it also blocks undoing every older
migration. To keep a lossy migration undoable, have it keep a before-image
(a copy of the rows or columns it changes) that the down file restores from.

A down file that re-inserts rows with their keys must also move the
sequence past them, or the next insert reuses a key. Move it only when the
next value would collide, and only up: `setval` is not rolled back, so its
change outlasts a down file that fails after it, and only a raise is
harmless then. For an ascending sequence that steps by 1:

```sql
SELECT setval('"t_id_seq"', m)
  FROM (SELECT max("id") AS m FROM "t") AS t, "t_id_seq" AS s
 WHERE m > s.last_value OR (m = s.last_value AND NOT s.is_called);
```

## Seeds and what CI proves

For a reversible down file, the integration suite (`yarn test:integration`
in `packages/test-harness`, the `migrations` CI job) runs, on one database:
the chain up to the level below; the seed; the migration; the down file,
twice; the migration again. It requires:

- after the down file, the schema dump, the journal and every row of every
  table in `public` equal what they were before the migration;
- the second run refuses, changing nothing;
- the migration applies again to the same schema.

The seed, `migrations/down/<tag>.seed.sql`, inserts synthetic rows at the
level below, parents first, with foreign keys on. Never copy production
rows: this repository is public. A seed may only add rows: CI checks that it
leaves the schema, the journal and every existing row unchanged. For each
migration after the legacy head (`LEGACY_HEAD` in the harness), CI watches
the migration as Drizzle applies it to the seeded database: between its
breakpoint chunks, inside its transaction, CI reads every row of `public`
and of the session's temporary tables. It requires that:

- the migration has no top-level `BEGIN`, `START TRANSACTION`, `COMMIT`,
  `END`, `ROLLBACK` or `ABORT`: Drizzle runs it in a transaction;
- each top-level `INSERT`, `UPDATE`, `DELETE`, `MERGE`, `TRUNCATE` or `WITH`
  statement stands alone between `--> statement-breakpoint` lines and
  changes a row of each table it writes, in the reads around it. One
  statement can write several tables: a `WITH` whose parts write, or a
  statement on a table whose rules write others. CI asks PostgreSQL which
  with `EXPLAIN`, which plans the statement without running it; a
  `TRUNCATE`, which it cannot plan, need only change a row. A read-only
  `WITH` fails this, and has no place in a migration;
- each `CREATE TABLE ... AS` whose query starts with `WITH` (which can
  write) stands alone in its chunk too, and changes a row of each table
  its `WITH` writes; it need change no row itself, and `WITH NO DATA`,
  which runs no query, is exempt;
- every existing table of `public` that the migration touches holds a
  seeded row;
- a migration that changes no schema changes a seeded row.

CI counts an existing table as touched when:

- its catalog entry differs after the migration or is gone. The entry is
  the table's OID, file node, parents in order and partition bound, and for
  each column its number, name, type, nullability, default or generation
  expression and, when the type is an enum or a domain or array over one,
  the enum's labels in order. So a table dropped, renamed, replaced,
  rewritten, detached or moved to another schema or parent counts, as does
  a column added, dropped (even if added again) or changed, and an enum
  value added or renamed;
- a row write changed its rows;
- or its rows differ after the migration, which catches writes no chunk
  shows: `DO` blocks, functions, triggers, cascades.

A partitioned table with no leaf partition below it is never counted: no
database at that level holds a row of it, and no seed can give it one.

A `BEGIN ATOMIC` function body is read as top-level statements, the last an
`END` that would close the transaction, so CI refuses it: give a function a
dollar-quoted body. A rule's parenthesised list of actions is also read as
top-level statements, and refused if one is a row write: give each action
its own rule. A read can fail where the migration would not, such as after
`SET LOCAL ROLE` to a role that cannot read every table. The reads run with
`row_security` off, so a read fails on any table with row-level security
enabled that the reading role does not bypass, even under a policy that
filters nothing. CI then fails, naming the table and the chunk. A migration
that only adds tables, indexes or constraints needs no seed.

What this does not prove:

- rows outside the seed's cases: choose rows that reach the migration's
  predicates, joins and constraints with values it changes;
- rows the new code writes after the migration (any down file loses the
  values in new columns and tables), and a down file that cannot run on
  them, such as a re-added unique key over new duplicates (say so in its
  header);
- writes that are not counted as row writes: `EXPLAIN ANALYZE`, `PREPARE`
  then `EXECUTE` or `CREATE TABLE ... AS EXECUTE`, `COPY (...) TO` with a
  data-modifying query, `CALL`, and writes in `DO` blocks, functions,
  triggers and cascades. CI sees only their effect on the rows after the
  migration, so one that changes no seeded row passes unless the migration
  changes no schema;
- a down file's deletes and updates in tables the seed leaves empty and the
  migration does not write;
- a write through a parent, which is one table written: a partition or
  inherited child the seed leaves empty is not noticed while a sibling has
  seeded rows;
- a function marked `IMMUTABLE` or `STABLE` with a side effect PostgreSQL
  allows there, such as calling `nextval`: planning may run it, and CI plans
  each row write once more before running it;
- what makes the rows of a table the seed left empty read differently, or
  leave its reads, without touching it as above:
  - a column whose type is or wraps a composite type, or another table's
    row type, whose attributes the migration adds or drops: a dropped
    attribute's values are gone even if it is added back;
  - an enum inside a composite or range type, whose values the migration
    renames;
  - a base type whose output function changes, such as an extension's
    after `ALTER EXTENSION ... UPDATE`;
  - `regclass` and the other `reg*` types, which print the current name of
    the object they point to, and a bare number once it is dropped;
  - a child table outside `public` that the migration detaches, or rewrites
    through its parent (`ALTER COLUMN ... TYPE ... USING ...` on a parent
    rewrites every child): only tables in `public` have entries;
- rules: a rule changes what later writes do, not the rows a table holds,
  so adding or dropping one does not touch the table. An `ON SELECT` rule,
  the kind that changes reads, turns only an empty table into a view, which
  counts as gone;
- foreign tables, views and materialized views: they have no entry and are
  not read, except a foreign table's rows through a parent in `public`;
- database and role settings (`ALTER DATABASE ... SET`,
  `ALTER ROLE ... SET`): the schema dump leaves them out;
- a deploy that applies several migrations: it runs them all in one
  transaction, while CI proves each alone;
- what the reads change inside the migration's transaction: a migration
  that reads `pg_stat_xact_*` views, or depends on when a `REPEATABLE READ`
  snapshot is taken, sees them. Deferred constraint triggers fire at commit,
  after the last read;
- rows outside `public`: only its tables are read and compared;
- sequence positions, lock times on production-sized tables, and anything
  outside the database: other services' databases, Kafka topics and
  consumer offsets, Redis, and messages the new code consumed.

## Undoing a migration

Order:

1. Stop everything that can start a forward migration: deploy retries and
   any migrate step that runs before a service starts. Migrators built
   before the migration lock do not wait for a down file.
2. Stop the services that write the tables the down file changes: its DDL
   waits for their locks, and every query queued behind that wait stalls
   with it.
3. Undo migrations newest first, one per command, then deploy the older
   code.

From the service's directory, with the `POSTGRES_*` variables of the
database to change:

```sh
yarn migrate:down <tag> --database <name>          # preview: reads only
yarn migrate:down <tag> --database <name> --apply  # runs the down file
```

It prints the host and port it connected to. It refuses unless the
connection is to `<name>`, `<tag>` is the newest applied migration, and its
journal row holds the hash of this service's `migrations/<tag>.sql`; on a
refusal about the journal it prints the newest applied migration. With
`--apply` it holds the migration lock from those checks through the down
file, so a forward migrator of this release waits and then applies what the
down file left. Each lock wait is bounded at 10 s and each statement at
60 s, the search path is `public` and `standard_conforming_strings` is on;
`PGOPTIONS` can change none of these. If it fails after sending the down
file without knowing whether it committed, it says so: run the preview
again, which shows the head as it is now.

A hand run, if the command cannot be used, makes the same checks by hand, in
fresh sessions with the same settings:

```sh
export PGHOST=<host> PGPORT=<port> PGUSER=<role> PGDATABASE=<name>
export PGOPTIONS='-c lock_timeout=10s -c statement_timeout=60s -c search_path=public -c standard_conforming_strings=on'
psql -X -c 'SELECT current_database(), created_at, count(*), array_agg(hash) FROM drizzle.__drizzle_migrations GROUP BY created_at ORDER BY created_at DESC LIMIT 1'
sha256sum migrations/<tag>.sql
```

It must show the `when` of `<tag>` in `meta/_journal.json`, a count of 1,
and the hash `sha256sum` printed. Then:

```sh
psql -X -v ON_ERROR_STOP=1 -f migrations/down/<tag>.sql
```

## Repairs that need more than one migration

A data repair that needs a service stopped and restarted, spans databases,
or waits on chain state does not fit in a migration. Write it as a reviewed
procedure, one step per database:

- **Preconditions**, each a read-only query with its expected result.
- **Preview**: a read-only query that lists the keys of the rows the step
  changes, and their count.
- **Change**: one transaction with `SET LOCAL lock_timeout`, the statement,
  and a check of `ROW_COUNT` against the preview's count that raises on a
  mismatch.
- **Undo**: the statement that writes the saved values back, from the
  preview's output.
- **Done when**: the query and value that show the repair complete.
