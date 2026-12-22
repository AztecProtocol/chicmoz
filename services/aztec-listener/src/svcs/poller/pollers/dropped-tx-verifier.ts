import {
  DROPPED_TX_VERIFICATION_INTERVAL_MS,
  DROPPED_TX_AGE_THRESHOLD_MS,
  DROPPED_TX_BLOCK_LOOKBACK,
} from "../../../environment.js";
import { announceTxs, inTurn } from "../../../events/emitted/announce-txs.js";
import { logger } from "../../../logger.js";
import { txsController } from "../../database/index.js";
import { publishMessage } from "../../message-bus/index.js";
import { getBlock, getLatestProvenHeight } from "../network-client/index.js";

let pollInterval: NodeJS.Timeout;

export const start = () => {
  logger.info(
    `🔍 Starting dropped transaction verifier (interval: ${DROPPED_TX_VERIFICATION_INTERVAL_MS / 1000}s)`,
  );
  pollInterval = setInterval(() => {
    void verifyDroppedTransactions();
  }, DROPPED_TX_VERIFICATION_INTERVAL_MS);
};

export const stop = () => {
  if (pollInterval) {
    clearInterval(pollInterval);
    logger.info("🔍 Stopped dropped transaction verifier");
  }
};

type StoredTx = Awaited<ReturnType<typeof txsController.getTxs>>[number];

const isOld = (tx: StoredTx) =>
  Date.now() - tx.birthTimestamp >= DROPPED_TX_AGE_THRESHOLD_MS;

const publishDroppedTxs = async (txs: StoredTx[]) => {
  await publishMessage("DROPPED_TXS_EVENT", {
    txs: txs.map((tx) => ({
      txHash: tx.txHash,
      createdAsPendingAt: tx.birthTimestamp,
      droppedAt: new Date().getTime(),
      // Tx exceeded DROPPED_TX_AGE_THRESHOLD_MS without appearing in
      // recent blocks within DROPPED_TX_BLOCK_LOOKBACK.
      dropReason: "expired",
    })),
  });
  logger.info(
    `🗑️ Confirmed ${txs.length} transactions as definitively dropped (kept in DB for audit trail)`,
  );
};

export const verifyDroppedTransactions = async () => {
  try {
    const suspectedDroppedTxs = await txsController.getTxs([
      "suspected_dropped",
    ]);

    if (suspectedDroppedTxs.length === 0) {
      logger.debug("🔍 No suspected dropped transactions to verify");
      return;
    }

    const oldSuspectedTxs = suspectedDroppedTxs.filter(isOld);

    if (oldSuspectedTxs.length === 0) {
      logger.debug(
        `🔍 ${suspectedDroppedTxs.length} suspected dropped txs found, but none are old enough (threshold: ${DROPPED_TX_AGE_THRESHOLD_MS / 1000}s)`,
      );
      return;
    }

    logger.info(
      `🔍 Verifying ${oldSuspectedTxs.length} old suspected dropped transactions`,
    );

    const latestHeight = await getLatestProvenHeight();
    const startHeight = Math.max(
      1,
      latestHeight - DROPPED_TX_BLOCK_LOOKBACK + 1,
    );

    const recentBlockTxHashes = new Set<string>();
    for (let height = startHeight; height <= latestHeight; height++) {
      try {
        const block = await getBlock(height);
        if (block) {
          block.body.txEffects.forEach((effect) => {
            recentBlockTxHashes.add(effect.txHash.toString());
          });
        }
      } catch (error) {
        logger.warn(
          `🔍 Failed to fetch block ${height} for verification:`,
          error,
        );
      }
    }

    const definitivelyDroppedTxHashes = new Set<string>();
    const recoveredTxs = [];

    for (const suspectedTx of oldSuspectedTxs) {
      if (recentBlockTxHashes.has(suspectedTx.txHash)) {
        recoveredTxs.push(suspectedTx);
        await txsController.storeOrUpdate(suspectedTx, "proven");
        logger.info(
          `✅ Transaction ${suspectedTx.txHash} found in recent blocks, marked as proven`,
        );
      } else {
        definitivelyDroppedTxHashes.add(suspectedTx.txHash);
      }
    }

    if (definitivelyDroppedTxHashes.size > 0) {
      await inTurn(async () => {
        // Read again: one resubmitted during the block reads is pending now.
        const txs = (await txsController.getTxs(["suspected_dropped"])).filter(
          (tx) => definitivelyDroppedTxHashes.has(tx.txHash) && isOld(tx),
        );
        await announceTxs(
          txs,
          { from: "suspected_dropped", to: "dropped" },
          publishDroppedTxs,
        );
      });
    }

    if (recoveredTxs.length > 0) {
      logger.info(
        `🔄 Recovered ${recoveredTxs.length} transactions that were found in recent blocks`,
      );
    }
  } catch (error) {
    logger.error("🔍 Error verifying dropped transactions:", error);
  }
};
