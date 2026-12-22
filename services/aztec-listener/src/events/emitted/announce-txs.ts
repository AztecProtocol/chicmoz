import { type HexString } from "@chicmoz-pkg/types";
import { txsController } from "../../svcs/database/index.js";
import { type TxState } from "../../svcs/database/schema.js";

// At their largest, this many pending txs stay under the size a broker accepts
// by default, so no batch is refused again and again.
const MAX_TXS_PER_EVENT = 50;

let last: Promise<unknown> = Promise.resolve();

/**
 * Runs `work` once all work passed before has ended. Whatever announces a tx's
 * state reads it, publishes and stores inside one turn: otherwise a pending
 * and a dropped event could be published in one order and stored in the other.
 */
export const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
  const turn = last.then(work);
  last = turn.catch(() => undefined);
  return turn;
};

/**
 * Publishes `txs` in batches and moves each batch from state `from` to `to`
 * once it is published. A publish that rejects ends it; the txs left in `from`
 * are for the caller's next run.
 */
export const announceTxs = async <T extends { txHash: HexString }>(
  txs: T[],
  { from, to }: { from: TxState; to: TxState },
  publish: (batch: T[]) => Promise<void>,
) => {
  for (let i = 0; i < txs.length; i += MAX_TXS_PER_EVENT) {
    const batch = txs.slice(i, i + MAX_TXS_PER_EVENT);
    await publish(batch);
    for (const { txHash } of batch) {
      await txsController.moveState(txHash, [from], to);
    }
  }
};
