CREATE TABLE IF NOT EXISTS "l1_l2_validator_l1_read" (
	"rollup_address" varchar(42) NOT NULL,
	"attester_address" varchar(42) NOT NULL,
	"first_observed_at" bigint NOT NULL,
	"observed_at" bigint NOT NULL,
	"l1_block_number" bigint NOT NULL,
	"status" smallint NOT NULL,
	"effective_balance" numeric(77, 0) NOT NULL,
	"withdrawer" varchar(42) NOT NULL,
	"exit_amount" numeric(77, 0),
	"exit_exitable_at" bigint,
	"exit_recipient_or_withdrawer" varchar(42),
	"exit_is_recipient" boolean,
	CONSTRAINT "l1_l2_validator_l1_read_pkey" PRIMARY KEY ("rollup_address","attester_address")
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "l1_l2_validator_roll_call" (
	"rollup_address" varchar(42) PRIMARY KEY NOT NULL,
	"observed_at" bigint NOT NULL,
	"l1_block_number" bigint,
	"l1_block_observed_at" bigint
);
