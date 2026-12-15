-- Drops the three partial indexes; no row changes. Migrators built before the
-- migration lock do not wait for it: stop them first. Stop explorer-api too:
-- each drop takes an ACCESS EXCLUSIVE lock on l1_generic_contract_event,
-- which every generic L1 event write needs.
BEGIN ISOLATION LEVEL READ COMMITTED;
SELECT pg_advisory_xact_lock(1634891045::int4, 0::int4);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "drizzle"."__drizzle_migrations" WHERE "created_at" > 1779960000027) THEN
    RAISE EXCEPTION 'a newer migration is applied; reverse it first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1779960000027) THEN
    RAISE EXCEPTION 'this migration is not applied';
  END IF;
END
$$;
DROP INDEX IF EXISTS "l1_generic_event_registry_rollup_idx";
DROP INDEX IF EXISTS "l1_generic_event_queue_attester_idx";
DROP INDEX IF EXISTS "l1_generic_event_state_attester_idx";
DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1779960000027;
COMMIT;
