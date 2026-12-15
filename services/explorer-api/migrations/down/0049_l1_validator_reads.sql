-- Drops l1_l2_validator_l1_read and l1_l2_validator_roll_call, and every row
-- in them. Those rows are not rebuilt by a later replay: the consumer group
-- resumes at its committed offsets, so a read comes back only with the next
-- staking event of its attester, and a roll-call row with the next roll call.
-- An application rollback needs none of this (the older code ignores both
-- tables). Migrators built before the migration lock do not wait for it: stop
-- them first.
BEGIN ISOLATION LEVEL READ COMMITTED;
SELECT pg_advisory_xact_lock(1634891045::int4, 0::int4);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "drizzle"."__drizzle_migrations" WHERE "created_at" > 1779960000028) THEN
    RAISE EXCEPTION 'a newer migration is applied; reverse it first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1779960000028) THEN
    RAISE EXCEPTION 'this migration is not applied';
  END IF;
END
$$;
DROP TABLE IF EXISTS "l1_l2_validator_roll_call";
DROP TABLE IF EXISTS "l1_l2_validator_l1_read";
DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1779960000028;
COMMIT;
