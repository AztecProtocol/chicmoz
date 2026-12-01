import { type Hash } from "viem";
import { BLOCK_TIMESTAMP_CACHE_MAX_ENTRIES } from "../../environment.js";

const cache = new Map<Hash, Promise<number>>();

const evictOldestEntries = () => {
  while (cache.size > BLOCK_TIMESTAMP_CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) {
      return;
    }
    cache.delete(oldestKey);
  }
};

export const getCachedBlockTimestamp = async (
  blockHash: Hash,
  readTimestamp: () => Promise<number>,
): Promise<number> => {
  const cached = cache.get(blockHash);
  if (cached !== undefined) {
    cache.delete(blockHash);
    cache.set(blockHash, cached);
    return cached;
  }

  const timestampPromise: Promise<number> = readTimestamp().catch((error) => {
    // The entry may have been evicted and requested again meanwhile.
    if (cache.get(blockHash) === timestampPromise) {
      cache.delete(blockHash);
    }
    throw error;
  });
  cache.set(blockHash, timestampPromise);
  evictOldestEntries();
  return timestampPromise;
};
