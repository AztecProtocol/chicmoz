import { type HexString } from "@chicmoz-pkg/types";
import { deliver } from "@chicmoz/test-harness";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildBlock, freshTxHash, orderedEvent } from "./support/blocks.js";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";

type Call = {
  txHash: HexString;
  calldataHash: HexString;
  msgSender: string;
  contractAddress: string;
  isStaticCall: boolean;
};

const word = (): HexString => `0x${randomBytes(32).toString("hex")}`;
const keyOf = ({ txHash, calldataHash }: Call) => `${txHash}/${calldataHash}`;

describe("the public call request pages and their summary", () => {
  let api: ExplorerApiForTest;

  // Contract A: a pending tx's call, two calls of one tx, two txs born at the
  // same time and an older tx. The order, by tx time then the primary key:
  const contractA = word();
  const [a1, a2, a3, a4, pendingTx] = Array.from({ length: 5 }, () =>
    freshTxHash(),
  );
  const [aCalldata1, aCalldata2] = [word(), word()].sort();
  const [aTied1, aTied2] = [a2, a3].sort();
  const sender = word();
  const callA = (txHash: HexString, calldataHash = word()): Call => ({
    txHash,
    calldataHash,
    msgSender: sender,
    contractAddress: contractA,
    isStaticCall: false,
  });
  const contractAOrder = [
    callA(pendingTx),
    callA(a1, aCalldata1),
    callA(a1, aCalldata2),
    callA(aTied1),
    callA(aTied2),
    callA(a4),
  ];

  // Contract D: 21 calls, the oldest from another sender. Sender S made the
  // newest 20 and, older than all of them, one static call to contract E.
  const [contractD, contractE, senderS, otherSender] = [
    word(),
    word(),
    word(),
    word(),
  ];
  const dTxs = Array.from({ length: 21 }, () => freshTxHash());
  const eTx = freshTxHash();
  const dCalls: Call[] = dTxs.map((txHash, i) => ({
    txHash,
    calldataHash: word(),
    msgSender: i < 20 ? senderS : otherSender,
    contractAddress: contractD,
    isStaticCall: false,
  }));
  const eCall: Call = {
    txHash: eTx,
    calldataHash: word(),
    msgSender: senderS,
    contractAddress: contractE,
    isStaticCall: true,
  };

  const times = new Map<HexString, number>([
    [a1, 5_000],
    [a2, 4_000],
    [a3, 4_000],
    [a4, 3_000],
    ...dTxs.map((txHash, i): [HexString, number] => [txHash, 20_000 - i]),
    [eTx, 10_000],
  ]);

  const get = async (path: string) => {
    const res = await api.request.get(path);
    expect(res.status, res.text.slice(0, 300)).toBe(200);
    return res.body as unknown;
  };
  const listed = async (query: string) =>
    ((await get(`/l2/public-call-requests?${query}`)) as Call[]).map(keyOf);

  beforeAll(async () => {
    api = await startExplorerApiForTest();
    const { blockHandler } = await import(
      "../../src/events/received/on-block/index.js"
    );
    const { l2TxPublicCallRequest } = await import(
      "../../src/svcs/database/schema/l2public-call/index.js"
    );
    const { txEffect } = await import(
      "../../src/svcs/database/schema/l2block/body.js"
    );
    const { getDb } = await import("@chicmoz-pkg/postgres-helper");
    const { eq } = await import("drizzle-orm");
    const db = getDb();

    const block = await buildBlock(1n, [...times.keys()], { version: 1 });
    await deliver(blockHandler, orderedEvent(block));
    for (const [txHash, time] of times) {
      await db
        .update(txEffect)
        .set({ txBirthTimestamp: time })
        .where(eq(txEffect.txHash, txHash));
    }
    await db
      .insert(l2TxPublicCallRequest)
      .values([...contractAOrder, ...dCalls, eCall]);
  });

  afterAll(async () => {
    await api?.close();
  });

  it("pages a contract's calls, pending first and then newest tx first, so the pages hold every call once", async () => {
    const pages = [];
    for (const offset of [0, 2, 4, 6]) {
      pages.push(
        await listed(`contractAddress=${contractA}&limit=2&offset=${offset}`),
      );
    }

    expect(pages).toEqual([
      ...[0, 2, 4].map((at) => contractAOrder.slice(at, at + 2).map(keyOf)),
      [],
    ]);
    expect(await listed(`contractAddress=${contractA}`)).toEqual(
      contractAOrder.map(keyOf),
    );
    expect(
      await get(
        `/l2/stats/public-call-requests-summary?contractAddress=${contractA}`,
      ),
    ).toEqual({
      total: 6,
      staticCalls: 0,
      distinctContracts: 1,
      distinctSenders: 1,
    });
  });

  it("answers a request without limit or offset with the newest 20 calls, not all 21", async () => {
    expect(await listed(`contractAddress=${contractD}`)).toEqual(
      dCalls.slice(0, 20).map(keyOf),
    );
  });

  it("pages a sender's calls, and its summary counts the contract and static call that only its second page holds", async () => {
    expect(await listed(`senderAddress=${senderS}`)).toEqual(
      dCalls.slice(0, 20).map(keyOf),
    );
    expect(await listed(`senderAddress=${senderS}&offset=20`)).toEqual([
      keyOf(eCall),
    ]);
    expect(
      await get(
        `/l2/stats/public-call-requests-summary?senderAddress=${senderS}`,
      ),
    ).toEqual({
      total: 21,
      staticCalls: 1,
      distinctContracts: 2,
      distinctSenders: 1,
    });
    expect(
      await get(
        `/l2/stats/public-call-requests-summary?contractAddress=${contractD}`,
      ),
    ).toEqual({
      total: 21,
      staticCalls: 0,
      distinctContracts: 1,
      distinctSenders: 2,
    });
  });

  it("reads an address in any letter case as the same address, on the list and the summary", async () => {
    const upper = (address: string) => `0x${address.slice(2).toUpperCase()}`;

    expect(await listed(`senderAddress=${upper(senderS)}&offset=20`)).toEqual([
      keyOf(eCall),
    ]);
    expect(
      await get(
        `/l2/stats/public-call-requests-summary?contractAddress=${upper(contractD)}`,
      ),
    ).toEqual({
      total: 21,
      staticCalls: 0,
      distinctContracts: 1,
      distinctSenders: 2,
    });
  });

  it("refuses a page bound that is not a decimal integer in range, an address that is not 32 bytes, and none or both addresses", async () => {
    const byContract = `contractAddress=${contractA}`;
    const refused = [
      ...[
        "limit=0",
        "limit=101",
        "limit=1.5",
        "limit=-1",
        "limit=abc",
        "offset=-1",
        "offset=1.5",
        "offset=1e3",
        "offset=10000001",
        "offset=99999999999999999999",
      ].map((bound) => `/l2/public-call-requests?${byContract}&${bound}`),
      ...[
        "/l2/public-call-requests",
        "/l2/stats/public-call-requests-summary",
      ].flatMap((route) => [
        `${route}?contractAddress=0x01`,
        `${route}?contractAddress=0X${contractA.slice(2)}`,
        `${route}?${byContract}&senderAddress=${senderS}`,
        route,
        // Repeated or bracketed keys: Express hands over an array or an object.
        `${route}?${byContract}&${byContract}`,
        `${route}?contractAddress[]=${contractA}`,
        `${route}?contractAddress[x]=${contractA}`,
      ]),
      `/l2/public-call-requests?${byContract}&limit=1&limit=2`,
      `/l2/public-call-requests?${byContract}&offset[]=0`,
    ];
    const statuses = [];
    for (const path of refused) {
      statuses.push([path, (await api.request.get(path)).status]);
    }

    expect(statuses).toEqual(refused.map((path) => [path, 400]));
    expect(await listed(`${byContract}&limit=100&offset=10000000`)).toEqual([]);
  });
});
