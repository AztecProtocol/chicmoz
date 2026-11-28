-- Drizzle applies a migration only when its journal time is later than the
-- newest applied row. So this deletes its migration's row, for the next start
-- to apply it again, and refuses while a newer migration is applied: deleting
-- the row then would make that start skip the migration. Run it only while no
-- forward migration is running or can start: migrations run in their own step
-- before the service, so stopping the service alone is not enough.
BEGIN;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "drizzle"."__drizzle_migrations" WHERE "created_at" > 1779960000020) THEN
    RAISE EXCEPTION 'a newer migration is applied; reverse it first';
  END IF;
END
$$;
DROP INDEX IF EXISTS "l2block_canonical_checkpoint_idx";
ALTER TABLE "l2Block" DROP COLUMN IF EXISTS "index_within_checkpoint";
ALTER TABLE "l2Block" DROP COLUMN IF EXISTS "checkpoint_number";
DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1779960000020;
COMMIT;
