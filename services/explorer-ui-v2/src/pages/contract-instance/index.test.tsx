import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const ADDRESS = `0x${"ef".repeat(32)}`;
const found = vi.hoisted(() => ({
  instance: undefined as unknown,
  balance: undefined as unknown,
  history: undefined as unknown,
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    params,
  }: {
    children: ReactNode;
    params?: Record<string, string>;
  }) => <a href={Object.values(params ?? {}).join("/")}>{children}</a>,
  useParams: () => ({ address: ADDRESS }),
}));
vi.mock("~/components/layout", () => ({
  Shell: ({ children }: { children: ReactNode }) => children,
  ConsoleHead: () => null,
}));
vi.mock("~/hooks/api", () => {
  const none = () => ({ data: undefined });
  return {
    useContractInstance: () => ({
      data: found.instance,
      isLoading: false,
      isError: false,
      error: null,
      isFetching: false,
      refetch: () => Promise.resolve(),
    }),
    useContractInstanceBalance: () => ({ data: found.balance }),
    useContractInstanceBalanceHistory: () => ({ data: found.history }),
    useContractInstanceFpcRelationships: none,
    useContractInstanceFpcTransactions: none,
    useChainInfo: none,
    useL2ToL1MsgsByContract: none,
    usePublicCallRequestsByContract: none,
    useL1FeeJuicePortalDepositsByAddress: none,
  };
});

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { ContractInstancePage } = await import("./index");

/** The page's notice on an orphaned deployment, as text. */
const orphanNoticeOf = (isOrphaned: boolean) => {
  found.instance = {
    address: ADDRESS,
    blockHash: `0x${"ab".repeat(32)}`,
    contractClassId: `0x${"12".repeat(32)}`,
    version: 1,
    isOrphaned,
  };
  const html = renderToStaticMarkup(<ContractInstancePage />);
  return {
    notice: /<section class="retired-notice danger"[^>]*>(.*?)<\/section>/
      .exec(html)?.[1]
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim(),
    statusRow: html.includes('<span class="k">Status</span>'),
  };
};

const BLOCK_HASH = `0x${"ab".repeat(32)}`;

/** The Deployment block row: where its link goes, and what it reads. */
const deploymentBlockOf = (instance: Record<string, unknown>) => {
  found.instance = {
    address: ADDRESS,
    contractClassId: `0x${"12".repeat(32)}`,
    version: 1,
    isOrphaned: false,
    ...instance,
  };
  const value =
    /<span class="k">Deployment block<\/span><span class="v">(.*?)<\/span><\/div>/.exec(
      renderToStaticMarkup(<ContractInstancePage />),
    )?.[1] ?? "";
  return {
    to: /href="([^"]*)"/.exec(value)?.[1],
    text: value.replace(/<[^>]+>/g, ""),
  };
};

const NOW = Date.UTC(2026, 11, 2, 12);
const HOUR = 3_600_000;
const AZTEC = 10n ** 18n;
const snapshot = (hoursAgo: number, aztec: bigint) => ({
  contractAddress: ADDRESS,
  balance: aztec * AZTEC,
  timestamp: NOW - hoursAgo * HOUR,
});

/** What the header says after the fee balance's amount, unit and age. */
const balanceChangeOf = (history: ReturnType<typeof snapshot>[]) => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  found.instance = {
    address: ADDRESS,
    blockHash: `0x${"ab".repeat(32)}`,
    contractClassId: `0x${"12".repeat(32)}`,
    version: 1,
    isOrphaned: false,
  };
  found.history = history;
  found.balance = history[history.length - 1];
  const text = renderToStaticMarkup(<ContractInstancePage />).replace(
    /<[^>]+>/g,
    "",
  );
  return /fee balance [^·]*· [^·]*ago · (.*?· (?:24h|since [^·]*? ago))/.exec(
    text,
  )?.[1];
};

afterEach(() => {
  vi.useRealTimers();
  found.balance = undefined;
  found.history = undefined;
});

describe("ContractInstancePage", () => {
  it("names the deploying block by number and opens that block, even orphaned; a protocol contract has none", () => {
    expect([
      deploymentBlockOf({ blockHash: BLOCK_HASH, blockHeight: 74245n }),
      deploymentBlockOf({
        blockHash: BLOCK_HASH,
        blockHeight: 74245n,
        isOrphaned: true,
      }),
      // As the API answers for a protocol contract.
      deploymentBlockOf({ blockHash: `0x${"0".repeat(64)}`, blockHeight: 0n }),
    ]).toEqual([
      { to: BLOCK_HASH, text: "#74,245" },
      { to: BLOCK_HASH, text: "#74,245 · no longer on the chain" },
      { to: undefined, text: "protocol contract · present from genesis" },
    ]);
  });

  it("measures the fee balance change over the last 24 hours of time, not over a count of snapshots", () => {
    // A day ago the balance was 100; thirty snapshots in the last hour took it to 41.
    const busyDay = [
      snapshot(30, 100n),
      ...Array.from({ length: 30 }, (_, i) =>
        snapshot((30 - i) / 31, BigInt(70 - i)),
      ),
    ];
    // The snapshots start an hour and a half ago: the change runs from the first.
    const youngHistory = [snapshot(1.5, 10n), snapshot(1, 15n)];

    expect([balanceChangeOf(busyDay), balanceChangeOf(youngHistory)]).toEqual([
      "▼ 59.00 · 24h",
      "▲ 5.000 · since 1h 30m ago",
    ]);
  });

  it("warns when the deploying block is no longer on the chain, and says nothing about status otherwise", () => {
    expect([orphanNoticeOf(true), orphanNoticeOf(false)]).toEqual([
      {
        notice:
          "Orphaned This instance was deployed in a block that is no longer part of the chain. It may be deployed again in a later block.",
        statusRow: false,
      },
      { notice: undefined, statusRow: false },
    ]);
  });
});
