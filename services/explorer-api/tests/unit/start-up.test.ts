import { beforeEach, describe, expect, it, vi } from "vitest";
import { start } from "../../src/start.js";

const steps = vi.hoisted(() => {
  const order: string[] = [];
  const step = (name: string) => () => {
    order.push(name);
    return Promise.resolve();
  };
  return { order, step, env: { archiveMode: false } };
});

vi.mock("../../src/environment.js", () => ({
  get ARCHIVE_MODE() {
    return steps.env.archiveMode;
  },
  L1_GOVERNANCE_URI_RECONCILIATION_ENABLED: false,
  L2_BLOCK_RECONCILIATION_ENABLED: false,
  L2_NETWORK_ID: "SANDBOX",
}));
vi.mock("../../src/constants.js", () => ({ AZTEC_SCAN_NOTES: {} }));
vi.mock("../../src/logger.js", () => ({ logger: { info: vi.fn() } }));
vi.mock("../../src/svcs/database/controllers/l2Tx/delete-all-txs.js", () => ({
  deleteAllTxs: steps.step("wipe pending"),
}));
vi.mock("../../src/svcs/database/controllers/dropped-tx/remove.js", () => ({
  removeMinedDroppedTxs: steps.step("sweep"),
}));
vi.mock(
  "../../src/svcs/database/controllers/l2contract/source-verification.js",
  () => ({ clearStoredClientAddresses: steps.step("clear") }),
);
vi.mock(
  "../../src/svcs/database/controllers/l2/chain-info/rollup-version-cache.js",
  () => ({ initializeRollupVersionCache: vi.fn() }),
);
vi.mock("../../src/utils/protocol-contracts.js", () => ({
  initializeProtocolContracts: vi.fn(),
}));
vi.mock("../../src/svcs/database/controllers/l2/aztec-scan-notes.js", () => ({
  updateContractInstanceAztecScanNotes: vi.fn(),
}));
vi.mock("../../src/svcs/database/controllers/l2-checkpoint/place.js", () => ({
  fillCheckpointsAtStartUp: steps.step("fill"),
}));
vi.mock("../../src/svcs/cache/chain-revision.js", () => ({
  bumpChainRevision: steps.step("bump"),
}));
vi.mock("../../src/events/received/index.js", () => ({
  subscribeHandlers: steps.step("subscribe"),
}));
vi.mock("../../src/svcs/reconciliation/l2-block-reconciliation.js", () => ({
  runL2BlockReconciliationOnce: vi.fn(),
  startL2BlockReconciliation: vi.fn(),
}));
vi.mock(
  "../../src/svcs/reconciliation/governance-uri-reconciliation.js",
  () => ({
    runGovernanceUriReconciliationOnce: vi.fn(),
    startGovernanceUriReconciliation: vi.fn(),
  }),
);

describe("explorer-api start-up", () => {
  beforeEach(() => {
    steps.order.length = 0;
    steps.env.archiveMode = false;
  });

  // A crash between a block's commit and its bump leaves cached chain reads
  // from before that commit; the sweep's deletions and the fill's labels
  // change them too.
  it("bumps the chain revision after the dropped-tx sweep and the checkpoint fill, before it consumes", async () => {
    await start();

    expect(steps.order).toEqual([
      "sweep",
      "clear",
      "fill",
      "bump",
      "subscribe",
    ]);
  });

  // Nothing would end them there. Any other start leaves them to the events:
  // the listener does not publish a pending tx a second time.
  it("deletes the pending txs in archive mode alone", async () => {
    steps.env.archiveMode = true;
    await start();

    expect(steps.order).toEqual([
      "wipe pending",
      "sweep",
      "clear",
      "fill",
      "bump",
    ]);
  });
});
