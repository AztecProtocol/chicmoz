import { type ReactNode, type useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const ADDRESS = `0x${"ef".repeat(32)}`;
const found = vi.hoisted(() => ({
  instance: undefined as unknown,
  balance: undefined as unknown,
  history: undefined as unknown,
  historyFailed: false,
  tab: "balance",
}));

// A static render cannot click a tab, so the page opens on `found.tab`.
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<{ useState: typeof useState }>();
  const openOnTab = ((initial: unknown) =>
    react.useState(
      initial === "balance" ? found.tab : initial,
    )) as typeof useState;
  return { ...react, useState: openOnTab };
});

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
    useContractInstanceBalanceHistory: () => ({
      data: found.history,
      isError: found.historyFailed,
    }),
    useContractInstanceFpcRelationships: none,
    useContractInstanceFpcTransactions: none,
    useChainInfo: none,
    useL2ToL1MsgsByContract: none,
    usePublicCallRequests: none,
    usePublicCallRequestsSummary: none,
    useL1FeeJuicePortalDepositsByAddress: none,
  };
});

// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { ContractInstancePage } = await import("./index");

/** Rendered markup as its text, each tag a space. */
const textOf = (html: string) =>
  html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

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
  const notice = /<section class="retired-notice danger"[^>]*>(.*?)<\/section>/.exec(
    html,
  )?.[1];
  return {
    notice: notice === undefined ? undefined : textOf(notice),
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
    text: textOf(value),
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
  const text = textOf(renderToStaticMarkup(<ContractInstancePage />));
  return /fee balance [^·]*· [^·]*ago · (.*?· (?:24h|since [^·]*? ago))/.exec(
    text,
  )?.[1];
};

/**
 * What a tab says about the balance history: the History tab's empty
 * sentence, or the Balance tab's line under the amount.
 */
const historyNoteOf = (
  tab: "balance" | "history",
  answers: { balance: unknown; history: unknown; historyFailed?: boolean },
  note = tab === "history" ? "empty-state" : "balance-sub",
) => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  found.instance = {
    address: ADDRESS,
    blockHash: BLOCK_HASH,
    contractClassId: `0x${"12".repeat(32)}`,
    version: 1,
    isOrphaned: false,
  };
  found.tab = tab;
  found.balance = answers.balance;
  found.history = answers.history;
  found.historyFailed = answers.historyFailed ?? false;
  const html = renderToStaticMarkup(<ContractInstancePage />);
  return new RegExp(`<div class="${note}">(.*?)</div>`)
    .exec(html)?.[1]
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
};

afterEach(() => {
  vi.useRealTimers();
  found.balance = undefined;
  found.history = undefined;
  found.historyFailed = false;
  found.tab = "balance";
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

  it("says no balance is recorded only when the balance answer says so and the history shows none, and counts no snapshots from an empty history", () => {
    const recorded = snapshot(1, 5n);
    // The balance read can come before the first snapshot, the cached history after it.
    const rows = [snapshot(2, 5n), snapshot(1, 4n)];

    expect([
      historyNoteOf("balance", { balance: null, history: [] }),
      historyNoteOf("balance", { balance: null, history: rows }),
      historyNoteOf("balance", { balance: null, history: rows }, "balance-big"),
    ]).toEqual(["No fee juice balance is recorded for this address.", undefined, "—"]);
    expect([
      historyNoteOf("history", { balance: recorded, history: undefined }),
      historyNoteOf("history", {
        balance: recorded,
        history: undefined,
        historyFailed: true,
      }),
      historyNoteOf("history", { balance: recorded, history: [] }),
      historyNoteOf("history", { balance: null, history: [] }),
      historyNoteOf("balance", { balance: recorded, history: [] }),
    ]).toEqual([
      "loading balance history…",
      "couldn't load the balance history",
      "no snapshots in the balance history",
      "no fee juice balance recorded for this address",
      "last recorded 1h 0m ago",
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
