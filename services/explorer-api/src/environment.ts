import {
  type ApiKey,
  apiKeySchema,
  l2NetworkIdSchema,
  type L2NetworkId,
} from "@chicmoz-pkg/types";
import { type KeyObject, createSecretKey, randomBytes } from "node:crypto";
import { z } from "zod";
import { type ClientAddressSource } from "./svcs/http-server/requester-key.js";

/**
 * Reads a boolean env var as exactly "true" or "false"; unset or empty means
 * the default. Not z.coerce.boolean(), which reads the string "false" as true.
 */
export const parseBooleanEnv = (
  value: string | undefined,
  defaultValue: boolean,
): boolean =>
  value === undefined || value === ""
    ? defaultValue
    : z.enum(["true", "false"]).parse(value) === "true";

export const PUBLIC_API_KEY: ApiKey = apiKeySchema.parse(
  process.env.PUBLIC_API_KEY,
);

export const CACHE_TTL_SECONDS = Number(process.env.CACHE_TTL) || 60;
export const CACHE_LATEST_TTL_SECONDS =
  Number(process.env.CACHE_LATEST_TTL) || 10;

export const PORT = Number(process.env.PORT) || 80;
export const BODY_LIMIT = process.env.BODY_LIMIT ?? "64kb";
export const ARTIFACT_BODY_LIMIT = process.env.ARTIFACT_BODY_LIMIT ?? "50mb";
export const PARAMETER_LIMIT = Number(process.env.PARAMETER_LIMIT) || 100;

export const DB_MAX_BLOCKS = 20;
export const DB_MAX_TX_EFFECTS = 100;
export const DB_MAX_CONTRACTS = 20;

export const L2_TIPS_STALE_AFTER_MS =
  Number(process.env.L2_TIPS_STALE_AFTER_MS) || 60_000;

export const L2_BLOCK_RECONCILIATION_ENABLED = parseBooleanEnv(
  process.env.L2_BLOCK_RECONCILIATION_ENABLED,
  true,
);
export const L2_BLOCK_RECONCILIATION_INTERVAL_MS = z.coerce
  .number()
  .positive()
  .default(120_000)
  .parse(process.env.L2_BLOCK_RECONCILIATION_INTERVAL_MS);
export const L2_BLOCK_RECONCILIATION_SCAN_WINDOW = z.coerce
  .number()
  .int()
  .positive()
  .default(10_000)
  .parse(process.env.L2_BLOCK_RECONCILIATION_SCAN_WINDOW);
// Blocks per range request. The aztec-listener silently truncates requests
// past its own limits, and truncated heights still back off, so keep:
//   MAX_BLOCKS <= the listener's L2_BLOCK_RANGE_REQUEST_MAX_BLOCKS (200)
//   MAX_RANGES <= the listener's L2_BLOCK_RANGE_REQUEST_MAX_RANGES (10)
//   MAX_BLOCKS / MAX_RANGES (the gap row width) <=
//     the listener's L2_BLOCK_RANGE_REQUEST_MAX_WIDTH (250)
// The defaults on both sides satisfy this.
export const L2_BLOCK_RECONCILIATION_MAX_BLOCKS = z.coerce
  .number()
  .int()
  .positive()
  .default(200)
  .parse(process.env.L2_BLOCK_RECONCILIATION_MAX_BLOCKS);
export const L2_BLOCK_RECONCILIATION_TIP_REPAIR_WINDOW = z.coerce
  .number()
  .int()
  .positive()
  .default(5)
  .parse(process.env.L2_BLOCK_RECONCILIATION_TIP_REPAIR_WINDOW);
// Ranges per request; see L2_BLOCK_RECONCILIATION_MAX_BLOCKS for the
// listener limits it must stay within.
export const L2_BLOCK_RECONCILIATION_MAX_RANGES = z.coerce
  .number()
  .int()
  .positive()
  .default(10)
  .parse(process.env.L2_BLOCK_RECONCILIATION_MAX_RANGES);

export const L1_GOVERNANCE_URI_RECONCILIATION_ENABLED = parseBooleanEnv(
  process.env.L1_GOVERNANCE_URI_RECONCILIATION_ENABLED,
  true,
);
export const L1_GOVERNANCE_URI_RECONCILIATION_INTERVAL_MS = z.coerce
  .number()
  .positive()
  .default(300_000)
  .parse(process.env.L1_GOVERNANCE_URI_RECONCILIATION_INTERVAL_MS);
export const L1_GOVERNANCE_URI_RECONCILIATION_MAX_PROPOSALS = z.coerce
  .number()
  .int()
  .positive()
  .default(25)
  .parse(process.env.L1_GOVERNANCE_URI_RECONCILIATION_MAX_PROPOSALS);
export const L1_GOVERNANCE_URI_RECONCILIATION_LOOKBACK_DAYS = z.coerce
  .number()
  .int()
  .positive()
  .default(30)
  .parse(process.env.L1_GOVERNANCE_URI_RECONCILIATION_LOOKBACK_DAYS);

// Bounds the checkpoint history fill, which runs under the chain lock.
export const CHECKPOINT_FILL_STATEMENT_TIMEOUT_MS = z.coerce
  .number()
  .int()
  .positive()
  .default(60_000)
  .parse(process.env.CHECKPOINT_FILL_STATEMENT_TIMEOUT_MS);

export const L2_NETWORK_ID: L2NetworkId = l2NetworkIdSchema.parse(
  process.env.L2_NETWORK_ID,
);

// Serves a retired rollup's history from Postgres alone: no Kafka, so no
// event ingest, no reconciliation and no source verification.
export const ARCHIVE_MODE = parseBooleanEnv(process.env.ARCHIVE_MODE, false);

const unlessEmpty = (value: string | undefined) =>
  value === "" ? undefined : value;

// RFC 9110 token characters.
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const LIST_HEADERS = ["x-forwarded-for", "forwarded"];

/**
 * The request header an edge in front of the API writes each client's address
 * into, and how it writes it. Unset, a requester is the connection's address,
 * which behind a proxy is the proxy's. The header is trusted as it arrives;
 * the README says what the edge must guarantee.
 */
export const CLIENT_ADDRESS: ClientAddressSource | undefined = z
  .object({
    header: z
      .string()
      .regex(HEADER_NAME)
      .transform((name) => name.toLowerCase())
      .refine((name) => !LIST_HEADERS.includes(name), {
        message: "a list-valued header cannot name one client",
      })
      .optional(),
    format: z.enum(["ip", "ip:port"]).optional(),
  })
  .refine(
    ({ header, format }) => (header === undefined) === (format === undefined),
    {
      message:
        "CLIENT_ADDRESS_HEADER and CLIENT_ADDRESS_HEADER_FORMAT are set together",
    },
  )
  .transform(({ header, format }) =>
    header !== undefined && format !== undefined
      ? { header, format }
      : undefined,
  )
  .parse({
    header: unlessEmpty(process.env.CLIENT_ADDRESS_HEADER),
    format: unlessEmpty(process.env.CLIENT_ADDRESS_HEADER_FORMAT),
  });

const digestKey = unlessEmpty(process.env.CLIENT_ADDRESS_DIGEST_KEY);
// Plain errors: a Zod issue could echo the value.
if (digestKey !== undefined && digestKey.length < 32) {
  throw new Error("CLIENT_ADDRESS_DIGEST_KEY must be at least 32 characters");
}
if (CLIENT_ADDRESS && digestKey === undefined) {
  throw new Error(
    "CLIENT_ADDRESS_DIGEST_KEY must be set, at least 32 characters, when CLIENT_ADDRESS_HEADER is set",
  );
}

/** Whether CLIENT_ADDRESS_DIGEST_KEY is set, rather than drawn per process. */
export const CLIENT_ADDRESS_DIGEST_KEY_SET = digestKey !== undefined;

/**
 * The HMAC key requesters are digested under (`requesterDigest`): the
 * setting's UTF-8 bytes, or 32 random bytes drawn at start. Every replica
 * needs the same one to share counts, and a new one restarts every count.
 */
export const CLIENT_ADDRESS_DIGEST_KEY: KeyObject = createSecretKey(
  digestKey === undefined ? randomBytes(32) : Buffer.from(digestKey, "utf8"),
);

/**
 * Age at which an unfinished source verification request reads as failed
 * (TIMEOUT), stops counting toward its requester's limit, and has any later
 * result dropped. It must exceed how long the compiler orchestrator can take
 * to report a result: with its defaults, up to 3 min before launch, the
 * upload URL's life of 2 × JOB_TIMEOUT_SECONDS + 60 min, up to 10 min of
 * unreadable status, 40 min of restart recovery after the job stops and about
 * 3 min to read and publish the result, 126 min in all, plus waits behind
 * other finished jobs.
 */
export const SOURCE_VERIFICATION_DEADLINE_MINUTES = z.coerce
  .number()
  .int()
  .min(10)
  .max(43_200)
  .default(180)
  .parse(unlessEmpty(process.env.SOURCE_VERIFICATION_DEADLINE_MINUTES));
