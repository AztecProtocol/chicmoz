import {
  chicmozL1FeeJuicePortalDepositSchema,
  chicmozL1L2BlockProposedSchema,
  chicmozL1L2ProofVerifiedSchema,
} from "@chicmoz-pkg/types";
import { emit } from "../../../events/index.js";
import { logger } from "../../../logger.js";
import { describeError, summarizeError } from "../../../utils/describe-error.js";
import { getBlockTimestamp, getPublicHttpClient } from "../../client/index.js";
import { RollupContract, FeeJuicePortalContract } from "../utils.js";
import { asyncForEach } from "./index.js";

// TODO: Move to a more appropriate location
const onError = (name: string) => (e: Error) => {
  logger.error(`${name}: ${describeError(e)}`);
};

// A log that fails its schema fails again on every re-read, so it is logged and
// passed over; a failed L1 read or publish rejects the batch before storeHeight.
// Any throw from `parse` counts, not only a ZodError: a preprocess that calls
// `BigInt()` on a bad hex string throws a SyntaxError.
const parseOrSkip = <T>(description: string, parse: () => T): T | undefined => {
  try {
    return parse();
  } catch (e) {
    logger.error(`${description}: ${(e as Error).message}`);
    return undefined;
  }
};

// TODO: Move to a more appropriate location
type OnLogsCallbackWrapperArgs = {
  isFinalized: boolean;
  updateHeight: (height: bigint) => void;
  storeHeight: () => Promise<void>;
};

type L2BlockProposedGetEventsResult = Awaited<
  ReturnType<RollupContract["getEvents"]["CheckpointProposed"]>
>;

type L2BlockProposedEventParameters = {
  onLogs: (logs: L2BlockProposedGetEventsResult) => Promise<void>;
};

type L2ProofVerifiedGetEventsResult = Awaited<
  ReturnType<RollupContract["getEvents"]["L2ProofVerified"]>
>;

type L2ProofVerifiedEventParameters = {
  onLogs: (logs: L2ProofVerifiedGetEventsResult) => Promise<void>;
};

type DepositToAztecPublicGetEventsResult = Awaited<
  ReturnType<FeeJuicePortalContract["getEvents"]["DepositToAztecPublic"]>
>;

type DepositToAztecPublicEventParameters = {
  onLogs: (logs: DepositToAztecPublicGetEventsResult) => Promise<void>;
};

type OnLogsWrapper<
  T extends
    | L2BlockProposedEventParameters
    | L2ProofVerifiedEventParameters
    | DepositToAztecPublicEventParameters,
> = (args: OnLogsCallbackWrapperArgs) => T["onLogs"];

// A log that an L1 reorg removed is skipped, not retracted: the row its first
// delivery stored stays, not finalized.
const skipRemoved = (
  name: string,
  log: { removed: boolean; blockNumber: bigint; transactionHash: string },
) => {
  if (log.removed) {
    logger.warn(
      `${name}: skipping a removed log of L1 block ${log.blockNumber}, tx ${log.transactionHash}`,
    );
  }
  return log.removed;
};

const l2BlockProposedOnLogs: OnLogsWrapper<L2BlockProposedEventParameters> =
  (wrapperArgs) => async (logs) => {
    let failureCount = 0;
    await asyncForEach(logs, async (log) => {
      if (skipRemoved("🎓 Rollup blockProposed", log)) {
        return;
      }
      const l1BlockTimestamp = await getBlockTimestamp(log);
      const blockProposed = parseOrSkip(
        `🎓 Rollup blockProposed failed for block ${log.blockNumber}`,
        () =>
          chicmozL1L2BlockProposedSchema.parse({
            l1ContractAddress: log.address,
            l1BlockNumber: log.blockNumber,
            l1BlockHash: log.blockHash,
            l1TransactionHash: log.transactionHash,
            isFinalized: wrapperArgs.isFinalized,
            checkpointNumber: log.args.checkpointNumber,
            archive: log.args.archive,
            l1BlockTimestamp,
          }),
      );
      if (blockProposed === undefined) {
        failureCount++;
        return;
      }
      await emit.l2BlockProposed(blockProposed);
      wrapperArgs.updateHeight(log.blockNumber);
    });
    await wrapperArgs.storeHeight();
    if (failureCount > 0) {
      logger.warn(
        `🎓 Rollup blockProposed batch completed with ${failureCount}/${logs.length} failures`,
      );
    }
  };

const l2BlockVerifiedOnLogs: OnLogsWrapper<L2ProofVerifiedEventParameters> =
  (wrapperArgs) => async (logs) => {
    let failureCount = 0;
    await asyncForEach(logs, async (log) => {
      if (skipRemoved("🎩 Rollup proofVerified", log)) {
        return;
      }
      const l1BlockTimestamp = await getBlockTimestamp(log);
      const proofVerified = parseOrSkip(
        `🎩 Rollup proofVerified failed for block ${log.blockNumber}`,
        () =>
          chicmozL1L2ProofVerifiedSchema.parse({
            l1ContractAddress: log.address,
            l1BlockNumber: log.blockNumber,
            l1BlockHash: log.blockHash,
            l1TransactionHash: log.transactionHash,
            isFinalized: wrapperArgs.isFinalized,
            checkpointNumber: log.args.checkpointNumber,
            proverId: log.args.proverId,
            l1BlockTimestamp,
          }),
      );
      if (proofVerified === undefined) {
        failureCount++;
        return;
      }
      await emit.l2ProofVerified(proofVerified);
      wrapperArgs.updateHeight(log.blockNumber);
    });
    await wrapperArgs.storeHeight();
    if (failureCount > 0) {
      logger.warn(
        `🎩 Rollup proofVerified batch completed with ${failureCount}/${logs.length} failures`,
      );
    }
  };

const depositToAztecPublicOnLogs: OnLogsWrapper<DepositToAztecPublicEventParameters> =
  (wrapperArgs) => async (logs) => {
    let failureCount = 0;
    await asyncForEach(logs, async (log) => {
      const l1BlockTimestamp = await getBlockTimestamp(log);

      // Fetch the L1 transaction to get msg.sender (the depositor).
      let l1Sender: string | null = null;
      if (log.transactionHash) {
        try {
          const tx = await getPublicHttpClient().getTransaction({
            hash: log.transactionHash,
          });
          l1Sender = tx.from;
        } catch (e) {
          logger.warn(
            `DepositToAztecPublic: could not fetch tx sender for ${log.transactionHash}: ${summarizeError(e)}`,
          );
        }
      }

      const { to, amount, secretHash, key, index } = log.args;
      const deposit = parseOrSkip(
        `🧃 FeeJuicePortal depositToAztecPublic failed for tx ${log.transactionHash}:${log.logIndex}`,
        () =>
          chicmozL1FeeJuicePortalDepositSchema.parse({
            l1ContractAddress: log.address,
            l1BlockNumber: log.blockNumber,
            l1BlockHash: log.blockHash,
            l1TransactionHash: log.transactionHash,
            l1LogIndex: log.logIndex,
            isFinalized: wrapperArgs.isFinalized,
            l1BlockTimestamp,
            l1Sender,
            to,
            amount,
            secretHash,
            key,
            index,
          }),
      );
      if (deposit === undefined) {
        failureCount++;
        return;
      }
      await emit.feeJuicePortalDeposit(deposit);
      wrapperArgs.updateHeight(log.blockNumber);
    });
    await wrapperArgs.storeHeight();
    if (failureCount > 0) {
      logger.warn(
        `🧃 FeeJuicePortal depositToAztecPublic batch completed with ${failureCount}/${logs.length} failures`,
      );
    }
  };

export const l2BlockProposedEventCallbacks = (
  args: OnLogsCallbackWrapperArgs,
) => ({
  onError: onError("🎓 L2BlockProposed error"),
  onLogs: l2BlockProposedOnLogs(args),
});

export const l2ProofVerifiedEventCallbacks = (
  args: OnLogsCallbackWrapperArgs,
) => ({
  onError: onError("🎩 L2ProofVerified error"),
  onLogs: l2BlockVerifiedOnLogs(args),
});

export const depositToAztecPublicEventCallbacks = (
  args: OnLogsCallbackWrapperArgs,
) => ({
  onError: onError("🧃 DepositToAztecPublic error"),
  onLogs: depositToAztecPublicOnLogs(args),
});
