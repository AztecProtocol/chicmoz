import { type ChicmozMessageBusPayload } from "@chicmoz-pkg/message-registry";
import { deliver } from "@chicmoz/test-harness";
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { seedCheckpointChain } from "./support/checkpoint-chain.js";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";
import { chainInfoEvent } from "./support/fixtures.js";
import { producerFrameData } from "./support/recorded-blocks.js";

const BLOCKS = 5_000;

// A start-up statement timeout no fill over thousands of blocks meets.
describe("a checkpoint fill that fails", () => {
  let api: ExplorerApiForTest;
  let execute: (query: SQL) => Promise<{ rows: Record<string, unknown>[] }>;
  let logged: (level: "info" | "error") => string[];
  let unlabelled: () => Promise<unknown>;
  let getChainRevision: () => Promise<string>;
  let sendFirstProposal: () => Promise<string>;
  let holdBlockTable: () => Promise<() => Promise<void>>;

  beforeAll(async () => {
    vi.stubEnv("ARCHIVE_MODE", "true");
    vi.stubEnv("CHECKPOINT_FILL_STATEMENT_TIMEOUT_MS", "1");
    api = await startExplorerApiForTest();
    const { chainInfo } = chainInfoEvent;
    const { storeChainInfo } = await import(
      "../../src/svcs/database/controllers/l2/chain-info/store.js"
    );
    await storeChainInfo(chainInfo);
    await seedCheckpointChain({
      version: Number(chainInfo.rollupVersion),
      blocks: BLOCKS,
      rollupAddress: chainInfo.l1ContractAddresses.rollupAddress,
    });
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    execute = (query) => getDb().execute(query);
    unlabelled = async () =>
      (
        await execute(
          sql`SELECT count(*)::int AS blocks FROM "l2Block" WHERE checkpoint_number IS NULL`,
        )
      ).rows[0].blocks;
    const { logger } = await import("../../src/logger.js");
    const spies = {
      info: vi.spyOn(logger, "info"),
      error: vi.spyOn(logger, "error"),
    };
    logged = (level) => spies[level].mock.calls.map((args) => args.join(" "));
    ({ getChainRevision } = await import(
      "../../src/svcs/cache/chain-revision.js"
    ));
    const { l1L2BlockProposedHandler } = await import(
      "../../src/events/received/on-l1-rollup-contract-events.js"
    );
    const recorded = Object.entries(
      producerFrameData(
        "checkpoint-proposed-33600",
        "L1_L2_BLOCK_PROPOSED_EVENT",
        "ethereum-listener",
      ) as Record<string, unknown>,
    ).filter(([key]) => key !== "l2BlockNumber");
    /**
     * Delivers, finalized, the seed's first proposal, whose heights reach the
     * anchor at height 1; returns its placement error's prefix.
     */
    sendFirstProposal = async () => {
      const {
        rows: [proposal],
      } = await execute(
        sql`SELECT l2_block_number::text AS "checkpointNumber", archive, l1_contract_address AS "l1ContractAddress" FROM l1_l2_block_proposed ORDER BY l2_block_number LIMIT 1`,
      );
      await deliver(l1L2BlockProposedHandler, {
        ...Object.fromEntries(recorded),
        ...proposal,
        isFinalized: true,
      } as unknown as ChicmozMessageBusPayload);
      return `CHECKPOINT_PLACEMENT_FAILED for proposal ${String(proposal.checkpointNumber)} (${String(proposal.archive)})`;
    };
    // Blocks the fill's UPDATE, never its reads.
    holdBlockTable = async () => {
      let release: () => void = () => undefined;
      let held: Promise<void> = Promise.resolve();
      await new Promise<void>((locked) => {
        held = getDb().transaction(async (tx) => {
          await tx.execute(sql`LOCK TABLE "l2Block" IN SHARE MODE`);
          locked();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        });
      });
      return async () => {
        release();
        await held;
      };
    };
  });

  afterAll(async () => {
    await api?.close();
    vi.unstubAllEnvs();
  });

  it("is logged at start-up, and the start goes on", async () => {
    const { start } = await import("../../src/start.js");
    await start();
    expect(logged("error")).toContainEqual(
      "CHECKPOINT_FILL_FAILED at start-up, the start goes on: canceling statement due to statement timeout",
    );
    expect(logged("info")).toContainEqual(
      `${BLOCKS} canonical blocks have no checkpoint after the start-up fill`,
    );
    expect(await unlabelled()).toBe(BLOCKS);
  });

  it("is cancelled per proposal by its own deadline, before the chain writer's 10 s lock wait ends, and logged; the message still succeeds and bumps the chain revision", async () => {
    const before = await getChainRevision();
    const release = await holdBlockTable();
    let failed = "";
    try {
      failed = await sendFirstProposal();
    } finally {
      await release();
    }
    expect(logged("error")).toContainEqual(
      `${failed}: canceling statement due to statement timeout`,
    );
    expect(await getChainRevision()).not.toBe(before);
    expect(await unlabelled()).toBe(BLOCKS);
  });

  it("runs per proposal under its own deadline, not the start-up one", async () => {
    vi.clearAllMocks();
    const failed = await sendFirstProposal();
    expect(logged("error")).not.toContainEqual(
      expect.stringContaining(failed),
    );
    expect(await unlabelled()).toBeLessThan(BLOCKS);
  });
});
