CREATE INDEX IF NOT EXISTS "global_variables_version_slot_idx" ON "global_variables" USING btree ("version","slot_number");
