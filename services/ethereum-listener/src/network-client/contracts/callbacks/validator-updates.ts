import { type L1ValidatorUpdateEvent } from "@chicmoz-pkg/message-registry";
import { L1_VALIDATOR_STATE_EVENT_NAMES } from "@chicmoz-pkg/types";
import { type Address, getAddress, isAddress } from "viem";
import { emit } from "../../../events/index.js";
import { logger } from "../../../logger.js";
import {
  type AttesterView,
  readAttesterViews,
} from "../../client/get-attester-view.js";
import { type DeliveryArgs } from "../event-routes.js";
import { type onLogsLogs } from "./index.js";

const STATE_EVENTS = new Set<string>(L1_VALIDATOR_STATE_EVENT_NAMES);

/** Whether a rollup event of this name can change a validator's state. */
export const isValidatorStateEvent = (eventName: string) =>
  STATE_EVENTS.has(eventName);

const toUpdate = (
  rollupAddress: Address,
  attester: Address,
  { status, effectiveBalance, exit, config }: AttesterView,
  { blockNumber, observedAt }: NonNullable<DeliveryArgs["finalizedHead"]>,
): L1ValidatorUpdateEvent => ({
  rollupAddress,
  attester,
  observedAt,
  l1BlockNumber: blockNumber.toString(),
  // The contract's Status enum has these four values.
  status: status as L1ValidatorUpdateEvent["status"],
  effectiveBalance: effectiveBalance.toString(),
  withdrawer: config.withdrawer,
  exit: exit.exists
    ? {
        amount: exit.amount.toString(),
        exitableAt: Number(exit.exitableAt) * 1000,
        recipientOrWithdrawer: exit.recipientOrWithdrawer,
        isRecipient: exit.isRecipient,
      }
    : null,
});

/**
 * For a finalized batch, reads the view of every attester its logs name at
 * the pass's finalized head, which is at or above every log of the batch, and
 * publishes one update each. Every log counts, not only those the generic
 * dedupe let through: a batch retried after a failed read reads them again.
 * Rejects when a read or a publish fails.
 */
export const publishValidatorUpdates = async (
  rollupAddress: Address,
  logs: onLogsLogs,
  { isFinalized, finalizedHead }: DeliveryArgs,
): Promise<void> => {
  if (!isFinalized || finalizedHead === undefined) {
    return;
  }
  // Lowercase to the address viem checksums.
  const attesters = new Map<string, Address>();
  for (const log of logs) {
    if (log.removed) {
      continue;
    }
    // Decoded with `strict: false`: a log can lack its arguments.
    const attester = log.args?.attester;
    if (
      typeof attester !== "string" ||
      !isAddress(attester, { strict: false })
    ) {
      logger.warn(
        `${log.eventName ?? "rollup"} log ${log.transactionHash}:${log.logIndex} names no valid attester: no validator read for it`,
      );
      continue;
    }
    attesters.set(attester.toLowerCase(), getAddress(attester));
  }
  if (attesters.size === 0) {
    return;
  }
  const named = [...attesters.values()];
  const views = await readAttesterViews(
    rollupAddress,
    named,
    finalizedHead.blockNumber,
  );
  const rollup = getAddress(rollupAddress);
  for (const [i, attester] of named.entries()) {
    await emit.l1ValidatorUpdate(
      toUpdate(rollup, attester, views[i], finalizedHead),
    );
  }
  logger.info(
    `🤖 ${named.length} validator(s) read at L1 block ${finalizedHead.blockNumber} and published`,
  );
};
