ALTER TABLE "l2Block" ADD COLUMN IF NOT EXISTS "checkpoint_number" bigint;--> statement-breakpoint
ALTER TABLE "l2Block" ADD COLUMN IF NOT EXISTS "index_within_checkpoint" integer;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "l2block_canonical_checkpoint_idx"
  ON "l2Block" ("version", "checkpoint_number", "index_within_checkpoint") WHERE "orphan_timestamp" IS NULL;
