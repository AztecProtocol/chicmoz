import { type Hex } from "viem";
import { z } from "zod";

/** An L1 node's answer that this service refuses to act on. */
export class InvalidAnswerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidAnswerError";
  }
}

const hexQuantitySchema = z
  .string()
  .regex(/^0x[\da-f]+$/i)
  .transform((hex) => hex as Hex);

export const quantitySchema = hexQuantitySchema.transform((hex) =>
  BigInt(hex),
);

// Handed to handlers as a number, so it must be exact as one.
const indexSchema = quantitySchema.refine(
  (index) => index <= BigInt(Number.MAX_SAFE_INTEGER),
);

const bytesSchema = (size: number) =>
  z
    .string()
    .regex(new RegExp(`^0x[\\da-f]{${size * 2}}$`, "i"))
    .transform((hex) => hex as Hex);

// Fields the node sends beyond these are dropped.
const rawLogSchema = z.object({
  address: bytesSchema(20),
  topics: z.array(bytesSchema(32)).min(1).max(4),
  data: z
    .string()
    .regex(/^0x(?:[\da-f]{2})*$/i)
    .transform((hex) => hex as Hex),
  blockNumber: quantitySchema,
  blockHash: bytesSchema(32),
  // Optional and not trusted: a handler reads the block when it is missing or
  // implausible.
  blockTimestamp: hexQuantitySchema.optional().catch(undefined),
  transactionHash: bytesSchema(32),
  transactionIndex: indexSchema,
  logIndex: indexSchema,
  removed: z.boolean().optional(),
});

export type CheckedLog = z.infer<typeof rawLogSchema>;

/**
 * The logs of an `eth_getLogs` answer for blocks `fromBlock` to `toBlock`.
 * Throws an InvalidAnswerError when the answer is not a list of well-formed
 * logs, a log lies outside the range, or two logs that were not removed name
 * one block number with two hashes.
 */
export const checkLogsAnswer = (
  answer: unknown,
  { fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint },
): CheckedLog[] => {
  if (!Array.isArray(answer)) {
    throw new InvalidAnswerError("the log read did not answer a list");
  }
  const hashes = new Map<bigint, string>();
  return answer.map((raw: unknown, i): CheckedLog => {
    const parsed = rawLogSchema.safeParse(raw);
    if (!parsed.success) {
      const [issue] = parsed.error.issues;
      throw new InvalidAnswerError(
        `log ${i} of the answer is malformed at ${issue.path.join(".") || "its root"}`,
      );
    }
    const log = parsed.data;
    if (log.blockNumber < fromBlock || log.blockNumber > toBlock) {
      throw new InvalidAnswerError(
        `log ${i} of the answer is in block ${log.blockNumber}, outside blocks ${fromBlock} to ${toBlock}`,
      );
    }
    if (!log.removed) {
      const hash = log.blockHash.toLowerCase();
      const known = hashes.get(log.blockNumber);
      if (known !== undefined && known !== hash) {
        throw new InvalidAnswerError(
          `the answer names block ${log.blockNumber} with two hashes`,
        );
      }
      hashes.set(log.blockNumber, hash);
    }
    return log;
  });
};
