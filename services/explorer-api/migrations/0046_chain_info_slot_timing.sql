ALTER TABLE "l2_chain_info" ADD COLUMN IF NOT EXISTS "slot_duration" integer, ADD COLUMN IF NOT EXISTS "genesis_time" bigint;
