/* eslint-disable no-console */
import { MicroserviceBaseSvc } from "@chicmoz-pkg/microservice-base";
import { once } from "node:events";
import { createClient } from "redis";
import { buildCacheKey, type CacheKeys } from "./cache-key.js";
import {
  CACHE_NAMESPACE,
  L2_NETWORK_ID,
  REDIS_HOST,
  REDIS_PORT,
  getConfigStr,
} from "./environment.js";

export type { CacheKeys } from "./cache-key.js";

const CONNECT_TIMEOUT_MS = 2_000;
const MAX_RECONNECT_WAIT_MS = 8_000;

/** Its own `isReady` says whether the cache can be used now. */
let cache: ReturnType<typeof createClient> | undefined;

/**
 * Connects, and keeps trying for as long as the service runs. Resolves after
 * the first attempt, failed or not: the service works without Redis.
 */
export const init = async () => {
  cache = createClient({
    // A command waiting for a lost connection would hold its request for as
    // long as Redis is away.
    disableOfflineQueue: true,
    socket: {
      host: REDIS_HOST,
      port: REDIS_PORT,
      connectTimeout: CONNECT_TIMEOUT_MS,
      reconnectStrategy: (retries) =>
        Math.min(2 ** retries * 250, MAX_RECONNECT_WAIT_MS),
    },
  });

  cache.on("error", (err) => {
    console.error(`[REDIS] Error: ${(err as Error).message}`);
  });
  cache.on("ready", () => {
    console.info("[REDIS] Connection ready");
  });

  const firstAttempt = once(cache, "ready");
  // Stays pending while it retries; a failed attempt is an `error` event.
  cache.connect().catch((err: Error) => {
    console.error(`[REDIS] No longer connecting: ${err.message}`);
  });
  await firstAttempt.catch(() => undefined);
};

export type CacheValue = string | number;

const cacheKey = (keys: CacheKeys) =>
  buildCacheKey(keys, L2_NETWORK_ID, CACHE_NAMESPACE);

export const setEntry = async (
  keys: CacheKeys,
  value: CacheValue,
  secondsTtl: number,
) => {
  if (!cache?.isReady) {
    console.warn("[REDIS] Cache unavailable, skipping setEntry");
    return false;
  }

  try {
    return await cache.set(cacheKey(keys), value, {
      EX: secondsTtl,
    });
  } catch (error) {
    console.error(
      `[REDIS] setEntry error: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return false;
  }
};

export const getEntry = async (keys: CacheKeys) => {
  const keysStr = cacheKey(keys);

  if (!cache?.isReady) {
    console.warn("[REDIS] Cache unavailable, returning null for getEntry");
    return { keysStr, value: null };
  }

  try {
    const value = await cache.get(keysStr);
    return { keysStr, value };
  } catch (error) {
    console.error(
      `[REDIS] getEntry error: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return { keysStr, value: null };
  }
};

export const cacheService: MicroserviceBaseSvc = {
  svcId: "CACHE",
  init,
  getConfigStr,
  health: () => cache?.isReady ?? false,
  shutdown: async () => {
    // node-redis can still finish an attempt that is under way.
    const closing = cache;
    cache = undefined;
    try {
      await closing?.disconnect();
    } catch (error) {
      console.error(
        `[REDIS] Disconnect error: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  },
};
