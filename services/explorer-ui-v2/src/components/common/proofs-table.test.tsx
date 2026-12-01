import { type ChicmozL2CheckpointProof } from "@chicmoz-pkg/types";
import { type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", async () => {
  const { createElement } = await import("react");
  return {
    Link: ({
      params,
      children,
    }: {
      params: { checkpointNumber: string };
      children: ReactNode;
    }) =>
      createElement(
        "a",
        { href: `/checkpoints/${params.checkpointNumber}` },
        children,
      ),
  };
});

// Testnet settles on Sepolia, which has an Etherscan.
vi.stubEnv("VITE_L2_NETWORK_ID", "TESTNET");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");

const { ProofsTable } = await import("./proofs-table");

const proof: ChicmozL2CheckpointProof = {
  proverId: `0x${"a0".repeat(20)}`,
  lastCheckpointNumber: 33608n,
  l1BlockNumber: 12169799n,
  l1BlockHash: `0x${"59".repeat(32)}`,
  l1BlockTimestamp: 1795108524000,
  l1TransactionHash: `0x${"87".repeat(32)}`,
  isFinalized: true,
};

// Each cell's links, as [href, text].
const cells = (checkpointNumber?: bigint) =>
  [
    ...renderToStaticMarkup(
      <ProofsTable proofs={[proof]} checkpointNumber={checkpointNumber} />,
    ).matchAll(/<a href="([^"]+)"[^>]*>([^<]*)/g),
  ].map(([, href, text]) => [href, text]);

describe("ProofsTable", () => {
  it("links the prover, the proof transaction, the end checkpoint and the L1 block, numbers as elsewhere", () => {
    expect(cells()).toEqual([
      [
        `https://sepolia.etherscan.io/address/${proof.proverId}`,
        "0xa0a0a0a0…a0a0a0a0",
      ],
      [
        `https://sepolia.etherscan.io/tx/${proof.l1TransactionHash}#eventlog`,
        "0x87878787…87878787",
      ],
      ["/checkpoints/33608", "#33,608"],
      ["https://sepolia.etherscan.io/block/12169799", "#12,169,799"],
    ]);
  });

  it("shows the page's own checkpoint as the end without a link", () => {
    expect(cells(33608n).map(([href]) => href)).not.toContain(
      "/checkpoints/33608",
    );
  });
});
