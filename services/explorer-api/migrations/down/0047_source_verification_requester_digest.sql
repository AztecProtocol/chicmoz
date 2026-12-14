-- Drops requester_digest. Requests made since the migration then no longer
-- count toward their requester's limit. Migrators built before the migration
-- lock do not wait for it: stop them first.
BEGIN ISOLATION LEVEL READ COMMITTED;
SELECT pg_advisory_xact_lock(1634891045::int4, 0::int4);
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "drizzle"."__drizzle_migrations" WHERE "created_at" > 1779960000026) THEN
    RAISE EXCEPTION 'a newer migration is applied; reverse it first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1779960000026) THEN
    RAISE EXCEPTION 'this migration is not applied';
  END IF;
END
$$;
ALTER TABLE "source_verification_jobs" DROP COLUMN IF EXISTS "requester_digest";
DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1779960000026;
COMMIT;
