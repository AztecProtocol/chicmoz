-- Drizzle applies a migration only when its journal time is later than the
-- newest applied row. So this deletes its migration's row, for the next start
-- to apply it again, and refuses while a newer migration is applied: deleting
-- the row then would make that start skip the migration. Run it only while no
-- forward migration is running or can start: migrations run in their own step
-- before the service, so stopping the service alone is not enough.
-- It fails, changing nothing, while two l2_rpc_node rows share an rpc_url; delete all but one of each first.
BEGIN;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "drizzle"."__drizzle_migrations" WHERE "created_at" > 1779960000023) THEN
    RAISE EXCEPTION 'a newer migration is applied; reverse it first';
  END IF;
END
$$;
ALTER TABLE "l2_rpc_node" DROP CONSTRAINT IF EXISTS "l2_rpc_node_rpc_url_unique";
ALTER TABLE "l2_rpc_node" ADD CONSTRAINT "l2_rpc_node_rpc_url_unique" UNIQUE("rpc_url");
DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1779960000023;
COMMIT;
