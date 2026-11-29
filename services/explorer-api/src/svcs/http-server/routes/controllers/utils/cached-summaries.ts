import {
  type ChicmozL2NativeBlockStatus,
  jsonStringify,
} from "@chicmoz-pkg/types";
import { type Response } from "express";
import { type z } from "zod";
import { dbParseErrorCallback } from "../../../../database/controllers/utils.js";
import {
  canonicalNativeStatus,
  getTips,
} from "../../../../database/controllers/l2/tips.js";

// A cached value is the server's own output: one its schema refuses is a 500.
export const fromCache = <T>(schema: z.ZodType<T>, cachedJson: string): T => {
  try {
    return schema.parse(JSON.parse(cachedJson));
  } catch (e) {
    return dbParseErrorCallback(e);
  }
};

/**
 * Sends a payload read from the cache with the `status` of each of `rows`
 * recomputed from its `lastBlock` and the current tips, which change no
 * chain revision.
 */
export const sendWithFreshStatuses = async (
  res: Response,
  payload: unknown,
  rows: readonly { status: ChicmozL2NativeBlockStatus; lastBlock: bigint }[],
) => {
  const tips = await getTips();
  for (const row of rows) {
    row.status = canonicalNativeStatus(row.lastBlock, tips);
  }
  res.status(200).type("json").send(jsonStringify(payload));
};
