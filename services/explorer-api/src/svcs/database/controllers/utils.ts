import { BadRequestError } from "@chicmoz-pkg/error-middleware";
import { type getDb } from "@chicmoz-pkg/postgres-helper";
import { Table, and, getTableColumns, gte, lt, lte } from "drizzle-orm";
import { ZodError } from "zod";
import { DB_MAX_BLOCKS } from "../../../environment.js";
import { logger } from "../../../logger.js";
import { l2Block } from "../schema/index.js";
import { INT8_MAX } from "./l2-checkpoint/matched-block.js";

export type DbTx = Parameters<
  Parameters<ReturnType<typeof getDb>["transaction"]>[0]
>[0];

export const dbParseErrorCallback = (e: unknown) => {
  if (e instanceof ZodError) {
    const newError = new Error("Internal server error (DB)");
    newError.name = "DbParseError";
    newError.cause = {
      name: e.name,
      message: e.message,
      issues: e.issues,
    };
    newError.stack = e.stack;
    logger.error(`FATAL - dbParseErrorCallback: ${JSON.stringify(e.issues)}`);
    throw newError;
  }

  if (e instanceof Error) {
    throw e;
  }

  throw new Error("Internal server error (DB)", { cause: e });
};

export const getTableColumnsWithoutId = <T extends Table>(table: T) => {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { id, ...tableCols } = getTableColumns(table);
  return tableCols;
};

export const getBlocksWhereRange = ({
  from,
  to,
}: {
  from: bigint | undefined;
  to: bigint | undefined;
}) => {
  let whereRange;
  if (to && from) {
    if (from > to) {
      throw new BadRequestError("Invalid range: from is greater than to");
    }
    if (to - from > DB_MAX_BLOCKS) {
      throw new BadRequestError(
        `Range too wide. Maximum is ${DB_MAX_BLOCKS} blocks.`,
      );
    }
    whereRange = and(gte(l2Block.height, from), lt(l2Block.height, to));
  } else if (from) {
    // Bounded by its last height: the one after it can pass the int8 maximum,
    // which Postgres refuses as a parameter.
    const last = from + BigInt(DB_MAX_BLOCKS) - 1n;
    whereRange = and(
      gte(l2Block.height, from),
      lte(l2Block.height, last < INT8_MAX ? last : INT8_MAX),
    );
  } else if (to) {
    whereRange = lt(l2Block.height, to);
  } else {
    whereRange = undefined;
  }
  return whereRange;
};
