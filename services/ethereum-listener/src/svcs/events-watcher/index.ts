import { MicroserviceBaseSvc } from "@chicmoz-pkg/microservice-base";
import { getL1NetworkId } from "@chicmoz-pkg/types";
import { L1_LIVE_POLL_INTERVAL_MS, L2_NETWORK_ID } from "../../environment.js";
import { logger } from "../../logger.js";
import { getPublicHttpClient } from "../../network-client/client/index.js";
import { getLiveL1Contracts } from "../../network-client/contracts/index.js";
import { refusePublishes } from "../message-bus/index.js";
import { type LiveLoop, type RawRequest, createLiveLoop } from "./live-loop.js";
import { buildLiveRoutes } from "./routes.js";

let starting: Promise<void> | undefined;
let loop: LiveLoop | undefined;
let shuttingDown = false;

const start = async () => {
  if (shuttingDown) {
    return;
  }
  const routes = buildLiveRoutes(await getLiveL1Contracts());
  if (shuttingDown) {
    return;
  }
  const client = getPublicHttpClient();
  const l1NetworkId = getL1NetworkId(L2_NETWORK_ID);
  loop = createLiveLoop({
    request: client.request as unknown as RawRequest,
    routes,
    intervalMs: L1_LIVE_POLL_INTERVAL_MS,
    chainId: client.chain?.id,
    // A local network may run against another chain (a devnet on Sepolia).
    enforceChainId:
      l1NetworkId === "ETH_MAINNET" || l1NetworkId === "ETH_SEPOLIA",
  });
  loop.start();
};

/**
 * Starts the live L1 event loop once, whoever calls first; a start that
 * failed is tried again by the next call.
 */
export const ensureStarted = () => {
  starting ??= start().catch((error: unknown) => {
    starting = undefined;
    throw error;
  });
  return starting;
};

/** Where the live loop stands, once it started. */
export const getLiveLoopStatus = () => loop?.status();

export const eventsWatcherService: MicroserviceBaseSvc = {
  svcId: "eventsWatcher",
  init: async () => {
    try {
      await ensureStarted();
    } catch (e) {
      if (e instanceof Error && e.message === "L1 contracts not initialized") {
        logger.info(
          "⚠️  L1 contracts not initialized, waiting for chain info event",
        );
      } else {
        throw e;
      }
    }
  },
  // The pollers stop before this; the publishes this refuses are those of
  // consumer handlers, whose messages are delivered again.
  shutdown: async () => {
    shuttingDown = true;
    refusePublishes();
    await loop?.stop();
  },
  health: () => true,
  getConfigStr: () => `L1_LIVE_POLL_INTERVAL_MS: ${L1_LIVE_POLL_INTERVAL_MS}`,
};
