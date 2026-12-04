/** A stream and the first block it has yet to read. */
export type StreamCursor<S> = { stream: S; fromBlock: bigint };

/** Blocks `fromBlock` to `toBlock`, read with one log query for all `streams`. */
export type LogRange<S> = { fromBlock: bigint; toBlock: bigint; streams: S[] };

/**
 * Groups the streams behind `finalized` by the block each reads next, lowest
 * first. A group reads at most `span` + 1 blocks from there, up to
 * `finalized`: the range each of its streams would read alone. So streams at
 * one height share one query, and a stream at another height, such as one
 * reset to replay from genesis, keeps a query and a stride of its own.
 */
export const planRanges = <S>(
  cursors: StreamCursor<S>[],
  finalized: bigint,
  span: bigint,
): LogRange<S>[] => {
  const byBlock = new Map<bigint, S[]>();
  for (const { stream, fromBlock } of cursors) {
    if (fromBlock <= finalized) {
      byBlock.set(fromBlock, [...(byBlock.get(fromBlock) ?? []), stream]);
    }
  }
  return [...byBlock]
    .sort(([a], [b]) => (a === b ? 0 : a < b ? -1 : 1))
    .map(([fromBlock, streams]) => ({
      fromBlock,
      toBlock: finalized - fromBlock > span ? fromBlock + span : finalized,
      streams,
    }));
};
