-- Reverses 0041_block_checkpoint. Its journal row goes too: Drizzle applies a
-- migration only when its journal time is later than the newest applied row.
BEGIN;
DROP INDEX IF EXISTS "l2block_canonical_checkpoint_idx";
ALTER TABLE "l2Block" DROP COLUMN IF EXISTS "index_within_checkpoint";
ALTER TABLE "l2Block" DROP COLUMN IF EXISTS "checkpoint_number";
DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1779960000020;
COMMIT;
