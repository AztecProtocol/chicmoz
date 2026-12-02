CREATE INDEX IF NOT EXISTS "tx_public_call_request_contract_address_idx" ON "tx_public_call_request" USING btree ("contract_address");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "tx_public_call_request_msg_sender_idx" ON "tx_public_call_request" USING btree ("msg_sender");
