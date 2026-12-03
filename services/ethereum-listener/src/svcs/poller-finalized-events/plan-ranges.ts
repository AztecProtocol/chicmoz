/** A stream and the first block it has yet to read. */
export type StreamCursor<S> = { stream: S; fromBlock: bigint };

/**
 * Blocks `fromBlock` to `toBlock`, read with one log query for every member;
 * each member keeps only its logs from its own `fromBlock` on.
 */
export type LogRange<S> = {
  fromBlock: bigint;
  toBlock: bigint;
  members: StreamCursor<S>[];
};

/**
 * Groups the streams behind `finalized` into ranges, lowest first. The lowest
 * next block starts a range of at most `span` + 1 blocks, up to `finalized`;
 * every stream whose next block falls inside it joins it, and the next stream
 * above starts the next range. So streams at one height share one query, and
 * a stream far behind gets its own without holding the others back.
 */
export const planRanges = <S>(
  cursors: StreamCursor<S>[],
  finalized: bigint,
  span: bigint,
): LogRange<S>[] => {
  const behind = cursors
    .filter(({ fromBlock }) => fromBlock <= finalized)
    .sort((a, b) =>
      a.fromBlock === b.fromBlock ? 0 : a.fromBlock < b.fromBlock ? -1 : 1,
    );
  const ranges: LogRange<S>[] = [];
  for (const cursor of behind) {
    const current = ranges.at(-1);
    if (current !== undefined && cursor.fromBlock <= current.toBlock) {
      current.members.push(cursor);
      continue;
    }
    ranges.push({
      fromBlock: cursor.fromBlock,
      toBlock:
        finalized - cursor.fromBlock > span
          ? cursor.fromBlock + span
          : finalized,
      members: [cursor],
    });
  }
  return ranges;
};
