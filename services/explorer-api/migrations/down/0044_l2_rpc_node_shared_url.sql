-- Deletes its migration's journal row so the next migrate applies it again, and refuses
-- unless that migration is the newest applied. Migrators built before the migration lock
-- do not wait for it: stop them first.
-- It fails, changing nothing, while two l2_rpc_node rows share an rpc_url; delete all but one of each first.
BEGIN ISOLATION LEVEL READ COMMITTED;
SELECT pg_advisory_xact_lock(1634891045::int4, 0::int4);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "drizzle"."__drizzle_migrations" WHERE "created_at" > 1779960000023) THEN
    RAISE EXCEPTION 'a newer migration is applied; reverse it first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1779960000023) THEN
    RAISE EXCEPTION 'this migration is not applied';
  END IF;
END
$$;
ALTER TABLE "l2_rpc_node" DROP CONSTRAINT IF EXISTS "l2_rpc_node_rpc_url_unique";
ALTER TABLE "l2_rpc_node" ADD CONSTRAINT "l2_rpc_node_rpc_url_unique" UNIQUE("rpc_url");
DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1779960000023;
COMMIT;
