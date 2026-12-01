import { chicmozL2PendingTxSchema, jsonStringify } from "@chicmoz-pkg/types";
import { canonical, listFixtures, loadFixture } from "@chicmoz/test-harness";
import { type AxiosAdapter } from "axios";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

// What a page shows for an API body is decided by the UI's own schemas and
// validateResponse; explorer-api's tests never run them.

// Schema defaults read the clock.
vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2026, 0, 1) });
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { default: client, ApiError } = await import("~/api/client");
const { API_URL } = await import("~/service/constants");
const api = await import("~/api");

type Case = {
  uiModule: string;
  call: (at: URL) => Promise<unknown>;
};

const lastSegment = (at: URL) =>
  at.pathname.slice(at.pathname.lastIndexOf("/") + 1);

const RECORDED: Record<string, Case> = {
  "block-by-height": {
    uiModule: "block",
    call: (at) => api.BlockAPI.getBlockByHeight(lastSegment(at)),
  },
  "chain-info": {
    uiModule: "chain-info",
    call: () => api.ChainInfoAPI.getChainInfo(),
  },
  "contract-class-versions": {
    uiModule: "contract",
    call: (at) => api.ContractL2API.getContractClasses(lastSegment(at)),
  },
  "contract-instance": {
    uiModule: "contract",
    call: (at) => api.ContractL2API.getContractInstance(lastSegment(at)),
  },
  "fee-recipients": {
    uiModule: "fee-recipient",
    call: () => api.FeeRecipientAPI.getFeeRecipients(),
  },
  "governance-proposals": {
    uiModule: "governance",
    call: () => api.GovernanceAPI.getProposals(),
  },
  "l1-contract-events": {
    uiModule: "l1-contract-event",
    call: () => api.L1ContractEventAPI.getContractEvents(),
  },
  "l2-validator-totals": {
    uiModule: "l1-l2-validator",
    call: () => api.L1L2ValidatorAPI.getValidatorTotals(),
  },
  "pending-txs": {
    uiModule: "tx",
    call: () => api.TxAPI.getPendingTxs(),
  },
  "public-call-requests-by-tx": {
    uiModule: "tx",
    call: (at) => api.TxAPI.getPublicCallRequestsByTxHash(lastSegment(at)),
  },
  "rpc-nodes": {
    uiModule: "rpc-node",
    call: () => api.RpcNodeAPI.getAllRpcNodes(),
  },
  "search-by-height": {
    uiModule: "search",
    call: (at) => api.searchL2Api.search(at.searchParams.get("q") ?? ""),
  },
  tips: {
    uiModule: "tips",
    call: () => api.TipsAPI.getL2TipsHealth(),
  },
  "total-tx-effects": {
    uiModule: "stats",
    call: () => api.statsL2Api.getL2TotalTxEffects(),
  },
  "tx-effect-by-hash": {
    uiModule: "tx-effect",
    call: (at) => api.TxEffectsAPI.getTxEffectByHash(lastSegment(at)),
  },
};

const PENDING_TX_HASH =
  "0x12bac4f40aa7b6d3b7f9a960ec18d12646d9e0ff390352033e2f69b80b47b38a";
const DEPOSIT_RECIPIENT =
  "0x2cbf857a43f5e01983c3ec6da10e7e3c4cd215fca8e43a45e11c8f7fb49b51d5";
// Recorded testnet checkpoint 33600: blocks 46972 to 46977 of slot 33877,
// its CheckpointProposed log, and the L2ProofVerified log that ends at 33608.
const CHECKPOINT_33600_SUMMARY = {
  checkpointNumber: "33600",
  slot: 33877,
  epoch: 1058,
  status: "finalized",
  firstBlock: "46972",
  lastBlock: "46977",
  blockCount: 6,
  archiveRoot:
    "0x0b1c5bf2ffa43817b11727b5604637684de653b422dd402ced4c41890c25dff3",
  proposedOnL1: {
    l1BlockNumber: "12169706",
    l1BlockHash:
      "0xed30ba5df691ef19134e947ff3873f86d9770acfd0378e3c111aaae137f95343",
    l1BlockTimestamp: 1795107396000,
    l1TransactionHash:
      "0xa5cb3dd8f8b8beddf2e631051ed64498469d8cb30882e9336ef2b77136e05f83",
    l1ContractAddress: "0x1f435a7f2da358caf887a470faeee7d5d5f4efba",
    isFinalized: true,
  },
};

// Testnet epoch 1058 of 32 slots, with recorded checkpoint 33600 as its only
// stored checkpoint.
const EPOCH_1058_SUMMARY = {
  epochNumber: 1058,
  epochDuration: 32,
  firstSlot: 33856,
  lastSlot: 33887,
  ended: true,
  status: "finalized",
  firstCheckpoint: "33600",
  lastCheckpoint: "33600",
  checkpointCount: 1,
  firstBlock: "46972",
  lastBlock: "46977",
  blockCount: 6,
  txCount: 6,
  firstBlockTimestamp: 1795107396000,
  lastBlockTimestamp: 1795107396000,
  proofs: [
    {
      proverId: "0xa09d54bcfb72099c286c5fbbc044a5d1873e99b2",
      lastCheckpointNumber: "33608",
      l1BlockNumber: "12169799",
      l1BlockHash:
        "0x59aa79c8708f7a9b4774ec9ea9baf282402c61d804dabeb6bc6652cc76d812f1",
      l1BlockTimestamp: 1795108524000,
      l1TransactionHash:
        "0x87a37f458fa5d6da03be66ec51600ef0bf0918f9e3bee0cc06fd2d5b7737e2e8",
      isFinalized: true,
    },
  ],
};

// No recording has these bodies; each is a stored row as explorer-api
// serializes it (bigint as a decimal string, timestamps in ms).
const CONSTRUCTED: [string, Case & { path: string; body: unknown }][] = [
  [
    // The recorded pending tx, dropped as "expired" once aztec-listener's
    // default 5 h age threshold passed.
    "dropped-tx",
    {
      uiModule: "dropped-tx",
      path: `/l2/dropped-txs/${PENDING_TX_HASH}`,
      call: (at) => api.DroppedTxAPI.getDroppedTxByHash(lastSegment(at)),
      body: {
        txHash: PENDING_TX_HASH,
        createdAsPendingAt: 1795115670208,
        droppedAt: 1795133670208,
        dropReason: "expired",
      },
    },
  ],
  [
    // The recorded pending-txs frame's tx as its `tx` row holds it (no
    // initiator: NULL); GET /l2/txs serves jsonStringify of the parsed rows.
    "pending-txs",
    {
      ...RECORDED["pending-txs"],
      path: "/l2/txs",
      body: JSON.parse(
        jsonStringify(
          z.array(chicmozL2PendingTxSchema).parse([
            {
              txHash: PENDING_TX_HASH,
              feePayer:
                "0x0e900d357d0a7b9de3c0293c6b1a58dccfc1862f31c745ba5d3a5a5aaf4ac1fd",
              birthTimestamp: 1795115670208,
              initiator: null,
              expirationTimestamp: 1795198736,
              gasLimitDa: 916,
              gasLimitL2: 549670,
              teardownGasLimitDa: 0,
              teardownGasLimitL2: 0,
              maxFeePerDaGas: "0",
              maxFeePerL2Gas: "1480569393941",
              maxPriorityFeePerDaGas: "0",
              maxPriorityFeePerL2Gas: "0",
              gasUsedDa: 832,
              gasUsedL2: 499700,
              feePaymentMethod: "fee_juice",
              noteHashCount: 1,
              nullifierCount: 3,
              l2ToL1MsgCount: 0,
              privateLogCount: 1,
            },
          ]),
        ),
      ) as unknown,
    },
  ],
  [
    // The recorded testnet DepositToAztecPublic log; the endpoint serves
    // finalized deposits only.
    "fee-juice-portal-deposits",
    {
      uiModule: "l1-fee-juice-portal-deposit",
      path: `/l1/fee-juice-portal-deposits/${DEPOSIT_RECIPIENT}`,
      call: (at) =>
        api.L1FeeJuicePortalDepositAPI.getByAddress(lastSegment(at)),
      body: [
        {
          l1ContractAddress: "0xe59acba462a0324b1d619a7a1b219419f156f505",
          l1BlockNumber: "12168183",
          l1BlockHash:
            "0xd373900cc034f5a6eac9d6bc2194ec2c7e557e9df9c879197d32cdded3dcc11d",
          l1BlockTimestamp: 1795088376000,
          l1TransactionHash:
            "0x2050c37e80d667366d9f2768c8c5514be5f328a9a6f8ee88472498019dfc2e7e",
          l1LogIndex: 174,
          isFinalized: true,
          l1Sender: "0xab9ad51e9838325fd61a76ed9ae5ace3896f232b",
          to: DEPOSIT_RECIPIENT,
          amount: "1000000000000000000000",
          secretHash:
            "0x125d729e69fd88cd8923813073df8317962b1e41ca9f0f158840c7f1d59cd9dd",
          key: "0x008b75ab3e522b2d8a62948f09db17c0f4ba3b3f4b9e6b342bf5723a3fa5eff0",
          index: "3487",
        },
      ],
    },
  ],
  [
    "checkpoint",
    {
      uiModule: "checkpoint",
      path: "/l2/checkpoints/33600",
      call: (at) => api.CheckpointAPI.getCheckpoint(lastSegment(at)),
      body: {
        ...CHECKPOINT_33600_SUMMARY,
        blocks: [
          [
            "46972",
            "0x00d9de82fee4db069935e4b9645178ba7f98332e7a8d023306bf5fb5c99ea19e",
            0,
          ],
          [
            "46973",
            "0x264d86490d6c41ab4cdc4a2c87ab85053d73fbcaa85afa64941e4d3957a26edf",
            1,
          ],
          [
            "46974",
            "0x22ff60a4cef9715ca7d5ff023cab72d30c327e03f4d673f786d4484f917e9d0c",
            1,
          ],
          [
            "46975",
            "0x053a197356b007b92d4147ac025d94462f282ca4a5053eacbb5005d78c0556cf",
            2,
          ],
          [
            "46976",
            "0x085e5c11d89dc515312bc5d00474f85d3f59fe7b5089d127c73af9bbea05d6b0",
            1,
          ],
          [
            "46977",
            "0x28a1bf7ba718d6c767a1af9c5dd0ba37b6a3f391ce0bde15eb2c998aafdf2a7c",
            1,
          ],
        ].map(([height, hash, txCount], indexWithinCheckpoint) => ({
          height,
          hash,
          indexWithinCheckpoint,
          txCount,
          timestamp: 1795107396000,
        })),
        proofs: [
          {
            proverId: "0xa09d54bcfb72099c286c5fbbc044a5d1873e99b2",
            lastCheckpointNumber: "33608",
            l1BlockNumber: "12169799",
            l1BlockHash:
              "0x59aa79c8708f7a9b4774ec9ea9baf282402c61d804dabeb6bc6652cc76d812f1",
            l1BlockTimestamp: 1795108524000,
            l1TransactionHash:
              "0x87a37f458fa5d6da03be66ec51600ef0bf0918f9e3bee0cc06fd2d5b7737e2e8",
            isFinalized: true,
          },
        ],
        otherProposals: [],
      },
    },
  ],
  [
    "checkpoints",
    {
      uiModule: "checkpoint",
      path: "/l2/checkpoints?from=33600&limit=20",
      call: () => api.CheckpointAPI.getCheckpoints(33600n, 20),
      body: [CHECKPOINT_33600_SUMMARY],
    },
  ],
  [
    "epoch",
    {
      uiModule: "epoch",
      path: "/l2/epochs/1058",
      call: (at) => api.EpochAPI.getEpoch(lastSegment(at)),
      body: { ...EPOCH_1058_SUMMARY, checkpoints: [CHECKPOINT_33600_SUMMARY] },
    },
  ],
  [
    "epochs",
    {
      uiModule: "epoch",
      path: "/l2/epochs?from=1058&limit=10",
      call: () => api.EpochAPI.getEpochs(1058n, 10),
      body: [EPOCH_1058_SUMMARY],
    },
  ],
];

let served: unknown;
const requests: string[] = [];
// JSON text, so axios parses the body the way it parses a real response.
const adapter: AxiosAdapter = (config) => {
  requests.push(client.getUri(config));
  return Promise.resolve({
    data: JSON.stringify(served),
    status: 200,
    statusText: "OK",
    headers: {},
    config,
  });
};
client.defaults.adapter = adapter;

const fetchAs = async ({ call }: Case, path: string, body: unknown) => {
  served = body;
  requests.length = 0;
  const result = await call(new URL(path, API_URL));
  // The path selects the API function, and so the schema, that parsed the body.
  expect(requests).toEqual([`${API_URL}${path}`]);
  return result;
};

describe("UI parsing of explorer-api bodies", () => {
  const names = listFixtures("local-network", "api-body");

  // A recorded body without a call here would never be parsed.
  it("has one API call per recorded body", () => {
    expect(Object.keys(RECORDED).sort()).toEqual(names);
  });

  it.each(names)(
    "parses the recorded %s body to the same value",
    async (name) => {
      const { path, status, uiModule, body } = loadFixture(
        "local-network",
        "api-body",
        name,
      ).data;
      const entry = RECORDED[name];
      expect({ status, uiModule }).toEqual({
        status: 200,
        uiModule: entry.uiModule,
      });
      expect(canonical(await fetchAs(entry, path, body))).toMatchSnapshot();
    },
  );

  it.each(CONSTRUCTED)(
    "parses the constructed %s body to the same value",
    async (_name, entry) => {
      expect(
        canonical(await fetchAs(entry, entry.path, entry.body)),
      ).toMatchSnapshot();
    },
  );

  // No recording has this body; explorer-api's cache test pins the instance
  // with notes it serves.
  it("parses an instance with notes through the notes list schema", async () => {
    const instance = JSON.parse(
      readFileSync(
        new URL(
          "../../../explorer-api/tests/integration/__snapshots__/cache/contract-instance-with-notes.json.snap",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as { address: string; aztecScanNotes: unknown };
    const parsed = await fetchAs(
      {
        uiModule: "contract",
        call: () => api.ContractL2API.getContractInstancesWithAztecScanNotes(),
      },
      "/l2/contract-instances/with-aztec-scan-notes",
      [instance],
    );

    expect(
      (parsed as { address: string; aztecScanNotes: unknown }[]).map(
        ({ address, aztecScanNotes }) => ({ address, aztecScanNotes }),
      ),
    ).toEqual([
      {
        address: instance.address,
        aztecScanNotes: {
          ...(instance.aztecScanNotes as object),
          uploadedAt: new Date("2000-01-01T00:00:00.000Z"),
          updatedAt: new Date("2000-01-01T00:00:00.000Z"),
        },
      },
    ]);
  });

  // The message comes from zod and changes with it; status 400 keeps a schema
  // failure from rendering as "not found".
  it("refuses a recorded block whose hash is a number with a 400 Schema ApiError", async () => {
    const { path, body } = loadFixture(
      "local-network",
      "api-body",
      "block-by-height",
    ).data;
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new Error("block-by-height body is not an object");
    }
    const request = fetchAs(RECORDED["block-by-height"], path, {
      ...body,
      hash: 11,
    });
    await expect(request).rejects.toBeInstanceOf(ApiError);
    await expect(request).rejects.toMatchObject({
      status: 400,
      type: "Schema",
    });
  });
});
