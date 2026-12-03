import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BlockNumber } from "@aztec-labs/aztec.js/fields";
import { createAztecNodeClient } from "@aztec-labs/aztec.js/node";
import {
  type ChicmozL2CheckpointSummary,
  chicmozL2BlockLightSchema,
  chicmozL2CheckpointSchema,
  chicmozL2CheckpointSummarySchema,
  chicmozL2EpochSchema,
  chicmozL2EpochSummarySchema,
  chicmozL2TipsHealthSchema,
  chicmozL2TxEffectDeluxeSchema,
} from "@chicmoz-pkg/types";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { readEndpoints } from "./endpoints.js";
import {
  type Expected,
  expectedBlocks,
  rollupEpochClose,
  rollupEpochDuration,
} from "./oracle.js";
import { type SentTx, sendTx } from "./send-tx.js";
import { type WsClient, connectWs } from "./ws-client.js";

const endpoints = readEndpoints();
const node = createAztecNodeClient(endpoints.aztecNodeUrl);

const get = async (path: string): Promise<unknown> => {
  const res = await fetch(new URL(path, endpoints.explorerApiUrl), {
    signal: AbortSignal.timeout(5_000),
  });
  if (!res.ok) {
    throw new Error(`GET ${path}: ${res.status} ${await res.text()}`);
  }
  return res.json();
};
const latestHeight = async () =>
  z
    .number()
    .int()
    .parse(await get("/l2/latest-height"));

// The message bus logs this line each time a handler throws and the message
// will be redelivered (packages/message-bus/src/class.ts).
const HANDLER_FAILURE = /Provided callback for topic (\S+) failed/;

// The explorer-api's line for an L1 proposal it consumed; 💤 marks a frame not
// yet finalized, which only the ethereum-listener's live loop publishes.
const liveProposalLine = ({
  l1BlockNumber,
  checkpointNumber,
  archive,
}: {
  l1BlockNumber: bigint;
  checkpointNumber: number;
  archive: string;
}) =>
  `🎓 l1BlockNumber: ${l1BlockNumber} 💤 L1L2BlockProposed checkpointNumber: ${checkpointNumber} archive: ${archive}`.toLowerCase();

describe("explorer pipeline on a local Aztec network", () => {
  let ws: WsClient;
  let sent: SentTx;
  let expected: Expected[];
  const ownBlock = () => {
    const own = expected.find((e) => e.height === sent.blockNumber);
    if (!own) {
      throw new Error(`the oracle has no block ${sent.blockNumber}`);
    }
    return own;
  };

  beforeAll(async () => {
    ws = await connectWs(endpoints.wsUrl);
  });

  afterAll(() => {
    ws?.close();
  });

  it("delivers an L2 block to the API", async () => {
    await vi.waitFor(
      async () => {
        expect(await latestHeight(), "latest height").toBeGreaterThanOrEqual(1);
        const block = chicmozL2BlockLightSchema.parse(
          await get("/l2/blocks/1"),
        );
        expect(Number(block.height)).toBe(1);
      },
      { timeout: 120_000, interval: 1_000 },
    );
  });

  it("serves the test's own transaction at its block", async () => {
    sent = await sendTx(node);
    expect(sent.blockNumber, "receipt block").toBeGreaterThan(0);
    await vi.waitFor(
      async () => {
        const effect = chicmozL2TxEffectDeluxeSchema.parse(
          await get(`/l2/tx-effects/${sent.txHash}`),
        );
        expect(effect.txHash.toLowerCase()).toBe(sent.txHash);
        expect(Number(effect.blockHeight)).toBe(sent.blockNumber);
      },
      { timeout: 90_000, interval: 1_000 },
    );
  });

  it("streams the transaction's block over the websocket with the node's hash", async () => {
    const block = await node.getBlock(BlockNumber(sent.blockNumber));
    expect(block, `node block ${sent.blockNumber}`).toBeDefined();
    const nodeHash = block?.hash.toString().toLowerCase();
    await vi.waitFor(
      () => {
        expect(ws.rejected, "block frames failing the shared schema").toEqual(
          [],
        );
        const frame = ws.blocks.find(
          (b) => Number(b.height) === sent.blockNumber,
        );
        expect(
          frame?.hash.toLowerCase(),
          `block ${sent.blockNumber} among ws heights [${ws.blocks.map((b) => b.height).join(",")}]`,
        ).toBe(nodeHash);
      },
      { timeout: 60_000, interval: 500 },
    );
  });

  it("serves every block up to the transaction's with the node's hash, checkpoint placement and L1 proposal", async () => {
    expected = await expectedBlocks(node, endpoints.anvilUrl, sent.blockNumber);
    const missing = expected.filter((e) => e.proposal === undefined);
    expect(
      missing.map((e) => e.height),
      "heights without a rollup log",
    ).toEqual([]);
    await vi.waitFor(
      async () => {
        expect(await latestHeight(), "latest height").toBeGreaterThanOrEqual(
          sent.blockNumber,
        );
        const mismatches: string[] = [];
        for (const e of expected) {
          const block = chicmozL2BlockLightSchema.parse(
            await get(`/l2/blocks/${e.height}`),
          );
          const proposed = block.proposedOnL1;
          const actual = {
            height: Number(block.height),
            hash: block.hash.toLowerCase(),
            checkpointNumber: block.checkpointNumber ?? null,
            indexWithinCheckpoint: block.indexWithinCheckpoint ?? null,
            archive: proposed?.archive.toLowerCase(),
            l1BlockNumber: proposed?.l1BlockNumber,
            l1TransactionHash: proposed?.l1TransactionHash?.toLowerCase(),
          };
          const want = {
            height: e.height,
            hash: e.hash,
            checkpointNumber: BigInt(e.checkpointNumber),
            indexWithinCheckpoint: e.indexWithinCheckpoint,
            archive: e.archive,
            l1BlockNumber: e.proposal?.l1BlockNumber,
            l1TransactionHash: e.proposal?.l1TransactionHash.toLowerCase(),
          };
          if (
            JSON.stringify(actual, bigints) !== JSON.stringify(want, bigints)
          ) {
            mismatches.push(
              `${e.height}: api ${JSON.stringify(actual, bigints)} != node/L1 ${JSON.stringify(want, bigints)}`,
            );
          }
        }
        expect(mismatches).toEqual([]);
      },
      { timeout: 120_000, interval: 3_000 },
    );
  });

  it("delivers the transaction's L1 proposal through the live L1 loop", async () => {
    // The block's own CheckpointProposed log carries its archive.
    const { archive, checkpointNumber, proposal } = ownBlock();
    if (!proposal) {
      throw new Error(
        `the oracle has no proposal for block ${sent.blockNumber}`,
      );
    }
    const line = liveProposalLine({
      l1BlockNumber: proposal.l1BlockNumber,
      checkpointNumber,
      archive,
    });
    await vi.waitFor(
      () => {
        const consumed = readFileSync(
          join(endpoints.logDir, "explorer-api.log"),
          "utf8",
        ).toLowerCase();
        expect(
          consumed.includes(line),
          `the explorer-api logged "${line}"`,
        ).toBe(true);
      },
      { timeout: 60_000, interval: 1_000 },
    );
  });

  it("serves the transaction's checkpoint with the node's blocks and its L1 proposal, alone and in its list page", async () => {
    const { checkpointNumber } = ownBlock();
    const members = expected.filter(
      (e) => e.checkpointNumber === checkpointNumber,
    );
    // The proposal carries the archive root of the checkpoint's last block.
    const last = members[members.length - 1];
    const { proposal } = last;
    if (!proposal) {
      throw new Error(`the oracle has no proposal for block ${last.height}`);
    }
    const want = {
      checkpointNumber: BigInt(checkpointNumber),
      firstBlock: BigInt(members[0].height),
      lastBlock: BigInt(last.height),
      blockCount: members.length,
      archiveRoot: last.archive,
      l1BlockNumber: proposal.l1BlockNumber,
      l1TransactionHash: proposal.l1TransactionHash.toLowerCase(),
    };
    const placement = (c: ChicmozL2CheckpointSummary) => ({
      checkpointNumber: c.checkpointNumber,
      firstBlock: c.firstBlock,
      lastBlock: c.lastBlock,
      blockCount: c.blockCount,
      archiveRoot: c.archiveRoot?.toLowerCase(),
      l1BlockNumber: c.proposedOnL1?.l1BlockNumber,
      l1TransactionHash: c.proposedOnL1?.l1TransactionHash?.toLowerCase(),
    });
    await vi.waitFor(
      async () => {
        const detail = chicmozL2CheckpointSchema.parse(
          await get(`/l2/checkpoints/${checkpointNumber}`),
        );
        expect(placement(detail), "detail").toEqual(want);
        expect(
          detail.blocks.map((b) => ({
            height: Number(b.height),
            hash: b.hash.toLowerCase(),
            indexWithinCheckpoint: b.indexWithinCheckpoint,
          })),
          "detail blocks",
        ).toEqual(
          members.map((e) => ({
            height: e.height,
            hash: e.hash,
            indexWithinCheckpoint: e.indexWithinCheckpoint,
          })),
        );
        const page = z
          .array(chicmozL2CheckpointSummarySchema)
          .parse(await get(`/l2/checkpoints?from=${checkpointNumber}`));
        expect(page.map(placement)[0], "first row of its list page").toEqual(
          want,
        );
      },
      { timeout: 60_000, interval: 2_000 },
    );
  });

  it("serves the transaction's epoch with the rollup's slots, its close and its checkpoints as the checkpoint list gives them, alone and in its list page", async () => {
    const own = ownBlock();
    const epochDuration = await rollupEpochDuration(node, endpoints.anvilUrl);
    const epochNumber = Math.floor(own.slot / epochDuration);
    const firstSlot = epochNumber * epochDuration;
    const close = await rollupEpochClose(node, endpoints.anvilUrl, epochNumber);
    // Later blocks can join the epoch, so the oracle knows its checkpoints up
    // to the transaction's.
    const known = [
      ...new Set(
        expected
          .filter((e) => Math.floor(e.slot / epochDuration) === epochNumber)
          .map((e) => e.checkpointNumber),
      ),
    ];
    await vi.waitFor(
      async () => {
        const epoch = chicmozL2EpochSchema.parse(
          await get(`/l2/epochs/${epochNumber}`),
        );
        expect(
          {
            epochNumber: epoch.epochNumber,
            epochDuration: epoch.epochDuration,
            firstSlot: epoch.firstSlot,
            lastSlot: epoch.lastSlot,
          },
          "slots",
        ).toEqual({
          epochNumber,
          epochDuration,
          firstSlot,
          lastSlot: firstSlot + epochDuration - 1,
        });
        expect(
          {
            slotDuration: epoch.slotDuration,
            endTimestamp: epoch.endTimestamp,
          },
          "close",
        ).toEqual(close);
        expect(
          epoch.lastBlockTimestamp,
          "last block before the close",
        ).toBeLessThan(close.endTimestamp);
        expect(
          epoch.checkpoints
            .map((c) => Number(c.checkpointNumber))
            .filter((n) => n <= own.checkpointNumber),
          "checkpoints up to the transaction's",
        ).toEqual(known);
        const listed = z
          .array(chicmozL2CheckpointSummarySchema)
          .parse(
            await get(`/l2/checkpoints?from=${epoch.lastCheckpoint}&limit=50`),
          )
          .filter((c) => c.epoch === epochNumber)
          .reverse();
        expect(epoch.checkpoints, "as the checkpoint list gives them").toEqual(
          listed,
        );
        const [row] = z
          .array(chicmozL2EpochSummarySchema)
          .parse(await get(`/l2/epochs?from=${epochNumber}&limit=1`));
        expect(row, "first row of its list page").toEqual(
          chicmozL2EpochSummarySchema.parse(epoch),
        );
      },
      { timeout: 60_000, interval: 2_000 },
    );
  });

  it("reports tips that are fresh and not degraded", async () => {
    await vi.waitFor(
      async () => {
        const health = chicmozL2TipsHealthSchema.parse(await get("/l2/tips"));
        expect(health.degraded, health.degradedReason ?? "").toBe(false);
        expect(health.stale, `tips ${health.stalenessMs} ms old`).toBe(false);
        expect(health.tips.proposed.number).toBeGreaterThanOrEqual(
          sent.blockNumber,
        );
      },
      { timeout: 60_000, interval: 2_000 },
    );
  });

  it("logs fewer than three handler failures on any topic by the end of the run", () => {
    const counts = new Map<string, number>();
    for (const service of endpoints.consumerLogs) {
      const log = readFileSync(
        join(endpoints.logDir, `${service}.log`),
        "utf8",
      );
      for (const line of log.split("\n")) {
        const topic = HANDLER_FAILURE.exec(line)?.[1];
        if (topic) {
          const key = `${service} ${topic}`;
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
      }
    }
    if (counts.size > 0) {
      process.stdout.write(
        `handler failures: ${JSON.stringify(Object.fromEntries(counts))}\n`,
      );
    }
    // A snapshot of the logs, not of messages. Two failures on a topic are
    // allowed because a message may fail once or twice before a retry
    // succeeds; a handler that rejects a message logs a failure on every
    // redelivery and passes three within the run.
    const repeated = Object.fromEntries([...counts].filter(([, n]) => n >= 3));
    expect(repeated, "handler failures per service and topic").toEqual({});
  });
});

function bigints(_key: string, value: unknown) {
  return typeof value === "bigint" ? value.toString() : value;
}
