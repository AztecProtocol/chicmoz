-- Deletes its migration's journal row so the next migrate applies it again, and refuses
-- unless that migration is the newest applied. Migrators built before the migration lock
-- do not wait for it: stop them first.
-- Stop explorer-api first: the drop takes an ACCESS EXCLUSIVE lock on global_variables, which
-- every block insert writes, and epoch reads running then lose their index.
BEGIN ISOLATION LEVEL READ COMMITTED;
SELECT pg_advisory_xact_lock(1634891045::int4, 0::int4);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "drizzle"."__drizzle_migrations" WHERE "created_at" > 1779960000022) THEN
    RAISE EXCEPTION 'a newer migration is applied; reverse it first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1779960000022) THEN
    RAISE EXCEPTION 'this migration is not applied';
  END IF;
END
$$;
DROP INDEX IF EXISTS "global_variables_version_slot_idx";
DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1779960000022;
COMMIT;
