import {
  BlockNumber,
  CheckpointNumber,
  IndexWithinCheckpoint,
  SlotNumber,
} from "@aztec-labs/foundation/branded-types";
import { Fr } from "@aztec-labs/foundation/curves/bn254";
import { EthAddress } from "@aztec-labs/foundation/eth-address";
import { Body, L2Block } from "@aztec-labs/stdlib/block";
import { AppendOnlyTreeSnapshot } from "@aztec-labs/stdlib/trees";
import {
  BlockHeader,
  GlobalVariables,
  TxEffect,
  TxHash,
} from "@aztec-labs/stdlib/tx";
import {
  type CatchupBlockEvent,
  type NewBlockEvent,
} from "@chicmoz-pkg/message-registry";
import { type HexString } from "@chicmoz-pkg/types";
import {
  type FixtureData,
  listFixtures,
  loadFixture,
} from "@chicmoz/test-harness";

export type BuiltBlock = {
  hex: string;
  hash: HexString;
  height: bigint;
  txHashes: HexString[];
  archive: AppendOnlyTreeSnapshot;
};

const recorded = (
  what: string,
  wanted: (expected: FixtureData["l2-block"]["expected"]) => boolean,
): L2Block => {
  const fixture = listFixtures("local-network", "l2-block")
    .map((name) => loadFixture("local-network", "l2-block", name))
    .find((f) => wanted(f.data.expected));
  if (!fixture) {
    throw new Error(`no recorded local-network block with ${what}`);
  }
  return L2Block.fromBuffer(Buffer.from(fixture.data.hex, "hex"));
};

type Effect = "plain" | "publishesClass" | "deploysInstance";

// Recorded effects to clone. A plain one has public logs and no contract
// logs, so its clones add no contract rows. The others publish the recorded
// contract class and deploy the recorded instance of it: their clones share
// one row each.
const EFFECTS: Record<
  Effect,
  [string, (expected: FixtureData["l2-block"]["expected"]) => boolean]
> = {
  plain: [
    "public logs and no contract logs",
    (e) =>
      e.counts.publicLogs > 0 &&
      e.counts.contractClassLogs === 0 &&
      e.contractInstanceAddresses.length === 0,
  ],
  publishesClass: [
    "a contract class log",
    (e) => e.counts.contractClassLogs > 0,
  ],
  deploysInstance: [
    "a contract instance deployment",
    (e) => e.contractInstanceAddresses.length > 0,
  ],
};
const bases = new Map<Effect, L2Block>();
const baseBlock = (effect: Effect): L2Block => {
  const base = bases.get(effect) ?? recorded(...EFFECTS[effect]);
  bases.set(effect, base);
  return base;
};

/**
 * The coinbase is salted to tell headers at one height apart. The handler
 * does not recompute the body's commitments, so cloned effects are accepted.
 * `version` replaces the recorded rollup version. Each block gets an archive
 * of its own, unless `archive` names one; `parent` makes the block's last
 * archive the parent's archive, the link a chain's consecutive blocks have.
 * `effect` names the recorded effect the txs clone. `slotNumber`,
 * `checkpointNumber` and `indexWithinCheckpoint` replace the recorded base
 * block's.
 */
export const buildBlock = async (
  height: bigint,
  txHashes: HexString[],
  {
    version,
    parent,
    archive: sharedArchive,
    effect: cloned = "plain",
    slotNumber,
    checkpointNumber,
    indexWithinCheckpoint,
  }: {
    version?: number;
    parent?: Pick<BuiltBlock, "archive">;
    archive?: AppendOnlyTreeSnapshot;
    effect?: Effect;
    slotNumber?: number;
    checkpointNumber?: number;
    indexWithinCheckpoint?: number;
  } = {},
): Promise<BuiltBlock> => {
  const base = baseBlock(cloned);
  const [effect] = base.body.txEffects;
  if (!effect) {
    throw new Error("base block has no tx effect");
  }
  const globals = GlobalVariables.from({
    ...base.header.globalVariables,
    blockNumber: BlockNumber(Number(height)),
    coinbase: EthAddress.random(),
    ...(version === undefined ? {} : { version: new Fr(version) }),
    ...(slotNumber === undefined ? {} : { slotNumber: SlotNumber(slotNumber) }),
  });
  const archive =
    sharedArchive ??
    new AppendOnlyTreeSnapshot(Fr.random(), base.archive.nextAvailableLeafIndex);
  const block = new L2Block(
    archive,
    BlockHeader.from({
      ...base.header,
      ...(parent ? { lastArchive: parent.archive } : {}),
      globalVariables: globals,
    }),
    new Body(
      txHashes.map((h) => TxEffect.from({ ...effect, txHash: TxHash.fromString(h) })),
    ),
    checkpointNumber === undefined
      ? base.checkpointNumber
      : CheckpointNumber(checkpointNumber),
    indexWithinCheckpoint === undefined
      ? base.indexWithinCheckpoint
      : IndexWithinCheckpoint(indexWithinCheckpoint),
  );
  const hex = Buffer.from(block.toBuffer() as Uint8Array).toString("hex");
  const decoded = L2Block.fromBuffer(Buffer.from(hex, "hex"));
  const built: BuiltBlock = {
    hex,
    hash: (await decoded.hash()).toString(),
    height: BigInt(decoded.number),
    txHashes: decoded.body.txEffects.map((t) => t.txHash.toString()),
    archive: decoded.archive,
  };
  if (built.height !== height || built.txHashes.join() !== txHashes.join()) {
    throw new Error(`built block does not round-trip: height ${built.height}, txs ${built.txHashes.join()}`);
  }
  const placement = [
    decoded.slot,
    decoded.checkpointNumber,
    decoded.indexWithinCheckpoint,
  ];
  if (
    [slotNumber, checkpointNumber, indexWithinCheckpoint].some(
      (wanted, i) => wanted !== undefined && wanted !== placement[i],
    )
  ) {
    throw new Error(`built block does not round-trip: slot, checkpoint and index ${placement.join()}`);
  }
  return built;
};

/** The same block, under the same hash, with another checkpoint placement and, if given, another archive: all three are outside its header. */
export const withPlacement = (
  b: BuiltBlock,
  checkpointNumber: number,
  indexWithinCheckpoint: number,
  { archive: replaced }: { archive?: AppendOnlyTreeSnapshot } = {},
): BuiltBlock => {
  const { archive, header, body } = L2Block.fromBuffer(
    Buffer.from(b.hex, "hex"),
  );
  const block = new L2Block(
    replaced ?? archive,
    header,
    body,
    CheckpointNumber(checkpointNumber),
    IndexWithinCheckpoint(indexWithinCheckpoint),
  );
  return {
    ...b,
    hex: Buffer.from(block.toBuffer() as Uint8Array).toString("hex"),
    archive: block.archive,
  };
};

export const freshTxHash = (): HexString => TxHash.random().toString();

/** `count` linked blocks from `from` up, one fresh tx each; the first links to `parent`. */
export const buildChain = async (
  from: bigint,
  count: number,
  {
    version,
    parent,
  }: { version?: number; parent?: Pick<BuiltBlock, "archive"> } = {},
): Promise<BuiltBlock[]> => {
  const chain: BuiltBlock[] = [];
  for (let i = 0; i < count; i++) {
    chain.push(
      await buildBlock(from + BigInt(i), [freshTxHash()], {
        version,
        parent: chain[i - 1] ?? parent,
      }),
    );
  }
  return chain;
};

/** As the hash-following listener sends it: `proposedTip` defaults to the block's own height. */
export const orderedEvent = (
  b: BuiltBlock,
  proposedTip = Number(b.height),
): NewBlockEvent => ({
  block: b.hex,
  blockNumber: Number(b.height),
  statusHint: "proposed",
  ordered: { proposedTip },
});

export const catchupEvent = (
  b: BuiltBlock,
  { finalized }: { finalized?: true } = {},
): CatchupBlockEvent => ({
  block: b.hex,
  blockNumber: Number(b.height),
  statusHint: "proposed",
  ...(finalized ? { finalized } : {}),
});
