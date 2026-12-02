-- Drizzle applies a migration only when its journal time is later than the
-- newest applied row. So this deletes its migration's row, for the next start
-- to apply it again, and refuses while a newer migration is applied: deleting
-- the row then would make that start skip the migration. Run it only while no
-- forward migration is running or can start: migrations run in their own step
-- before the service, so stopping the service alone is not enough.
-- Stop explorer-api first: each drop takes an ACCESS EXCLUSIVE lock on
-- tx_public_call_request, which every pending tx store writes.
BEGIN;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "drizzle"."__drizzle_migrations" WHERE "created_at" > 1779960000024) THEN
    RAISE EXCEPTION 'a newer migration is applied; reverse it first';
  END IF;
END
$$;
DROP INDEX IF EXISTS "tx_public_call_request_msg_sender_idx";
DROP INDEX IF EXISTS "tx_public_call_request_contract_address_idx";
DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1779960000024;
COMMIT;
