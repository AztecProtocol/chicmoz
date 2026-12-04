-- Deletes its migration's journal row so the next migrate applies it again, and refuses
-- unless that migration is the newest applied. Migrators built before the migration lock
-- do not wait for it: stop them first.
BEGIN ISOLATION LEVEL READ COMMITTED;
SELECT pg_advisory_xact_lock(1634891045::int4, 0::int4);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "drizzle"."__drizzle_migrations" WHERE "created_at" > 1779960000020) THEN
    RAISE EXCEPTION 'a newer migration is applied; reverse it first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1779960000020) THEN
    RAISE EXCEPTION 'this migration is not applied';
  END IF;
END
$$;
DROP INDEX IF EXISTS "l2block_canonical_checkpoint_idx";
ALTER TABLE "l2Block" DROP COLUMN IF EXISTS "index_within_checkpoint";
ALTER TABLE "l2Block" DROP COLUMN IF EXISTS "checkpoint_number";
DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1779960000020;
COMMIT;
