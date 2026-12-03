import { RollupAbi } from "@aztec-foundation/l1-artifacts";
import { BlockNumber } from "@aztec-labs/aztec.js/fields";
import { type AztecNode } from "@aztec-labs/aztec.js/node";
import { createPublicClient, http } from "viem";

/** What the node and the rollup on anvil say about one L2 block. */
export type Expected = {
  height: number;
  hash: string;
  archive: string;
  slot: number;
  checkpointNumber: number;
  indexWithinCheckpoint: number;
  proposal?: { l1BlockNumber: bigint; l1TransactionHash: string };
};

const rollupOnAnvil = async (node: AztecNode, anvilUrl: string) => {
  const { rollupAddress } = await node.getL1ContractAddresses();
  return {
    address: rollupAddress.toString(),
    l1: createPublicClient({
      transport: http(anvilUrl, { timeout: 10_000 }),
    }),
  };
};

/**
 * Heights 1..`upTo` from the node, with the slot and checkpoint placement it
 * reports, each joined to the rollup's `CheckpointProposed` log carrying its
 * archive root. The local network builds one block per checkpoint, so every
 * block has its own log.
 */
export const expectedBlocks = async (
  node: AztecNode,
  anvilUrl: string,
  upTo: number,
): Promise<Expected[]> => {
  const { address, l1 } = await rollupOnAnvil(node, anvilUrl);
  const logs = await l1.getContractEvents({
    address,
    abi: RollupAbi,
    eventName: "CheckpointProposed",
    fromBlock: 0n,
  });
  const byArchive = new Map(
    logs.map((log) => [
      String(log.args.archive).toLowerCase(),
      {
        l1BlockNumber: log.blockNumber,
        l1TransactionHash: log.transactionHash,
      },
    ]),
  );
  const expected: Expected[] = [];
  for (let height = 1; height <= upTo; height++) {
    const block = await node.getBlock(BlockNumber(height));
    if (!block) {
      throw new Error(`the node has no block ${height}`);
    }
    const archive = block.archive.root.toString().toLowerCase();
    expected.push({
      height,
      hash: block.hash.toString().toLowerCase(),
      archive,
      slot: Number(block.header.globalVariables.slotNumber),
      checkpointNumber: block.checkpointNumber,
      indexWithinCheckpoint: block.indexWithinCheckpoint,
      proposal: byArchive.get(archive),
    });
  }
  return expected;
};

/**
 * The rollup's slot length in seconds, and when epoch `epochNumber` closes
 * in Unix ms: the start of the next epoch, as the rollup on anvil gives them.
 */
export const rollupEpochClose = async (
  node: AztecNode,
  anvilUrl: string,
  epochNumber: number,
): Promise<{ slotDuration: number; endTimestamp: number }> => {
  const { address, l1 } = await rollupOnAnvil(node, anvilUrl);
  const [slotDuration, nextEpochStart] = await Promise.all([
    l1.readContract({
      address,
      abi: RollupAbi,
      functionName: "getSlotDuration",
    }),
    l1.readContract({
      address,
      abi: RollupAbi,
      functionName: "getTimestampForEpoch",
      args: [BigInt(epochNumber + 1)],
    }),
  ]);
  return {
    slotDuration: Number(slotDuration),
    endTimestamp: Number(nextEpochStart * 1000n),
  };
};

/** The rollup's slots per epoch, as the rollup on anvil gives it. */
export const rollupEpochDuration = async (
  node: AztecNode,
  anvilUrl: string,
): Promise<number> => {
  const { address, l1 } = await rollupOnAnvil(node, anvilUrl);
  return Number(
    await l1.readContract({
      address,
      abi: RollupAbi,
      functionName: "getEpochDuration",
    }),
  );
};
