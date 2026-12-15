import { isDatabaseNotReadyError } from "@chicmoz-pkg/postgres-helper";
import { type MicroserviceBaseSvc } from "@chicmoz-pkg/microservice-base";
import { logger } from "../../logger.js";
import { getLatestFinalizedHeight } from "../../network-client/client/index.js";
import { getL1Contracts } from "../../network-client/contracts/index.js";
import { describeError } from "../../utils/describe-error.js";
import { FINALIZED_SPAN, runFinalizedPass } from "./finalized-pass.js";

let started = false;
let timeoutId: NodeJS.Timeout | undefined;
let isFinalizedPollStarted = false;

const runPass = async () => {
  const contracts = await getL1Contracts();
  const finalized = await getLatestFinalizedHeight();
  return runFinalizedPass({ contracts, finalized, observedAt: Date.now() });
};

const pollFinalizedEvents = async () => {
  if (isFinalizedPollStarted) {
    logger.info(
      "Skipping finalized event poll because previous poll is still running",
    );
    return;
  }

  isFinalizedPollStarted = true;
  try {
    await runPass();
  } finally {
    isFinalizedPollStarted = false;
  }
};

// eslint-disable-next-line @typescript-eslint/require-await
const init = async () => {
  if (started) {
    return;
  }
  started = true;
  timeoutId = setInterval(() => {
    runCatchup()
      .then((isComplete) => {
        if (isComplete) {
          pollFinalizedEvents().catch((e) => {
            logger.error(
              `🐻 error getting finalized events: ${describeError(e)}`,
            );
          });
        }
      })
      .catch((e) => {
        logger.error(`🐻 error running catchup: ${describeError(e)}`);
      });
  }, 10000);
};

let isCatchupStarted = false;
let isCatchupComplete = false;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const logCatchupProgress = (
  previous: { lag: bigint; at: number } | undefined,
  lag: bigint,
) => {
  logger.info(`🐻 finalized events: furthest stream ${lag} blocks behind`);
  if (previous === undefined) {
    return;
  }
  const blocksGained = Number(previous.lag - lag);
  if (blocksGained > 0) {
    const msPerBlock = (Date.now() - previous.at) / blocksGained;
    logger.info(
      `🐻🐻 estimated time to catch up: ${(msPerBlock * Number(lag)) / 1000 / 60 / 60} hrs`,
    );
  } else {
    logger.info(
      `🐻🐻 no catchup progress in last loop; progressBlocks=${blocksGained}, skipping ETA`,
    );
  }
};

/** Passes back to back until every stream is within one span of the finalized block. */
const runCatchup = async (): Promise<boolean> => {
  if (isCatchupStarted) {
    return isCatchupComplete;
  }
  isCatchupStarted = true;
  let previous: { lag: bigint; at: number } | undefined;
  for (;;) {
    await sleep(1000);
    try {
      const { lag } = await runPass();
      if (lag < FINALIZED_SPAN) {
        break;
      }
      logCatchupProgress(previous, lag);
      previous = { lag, at: Date.now() };
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : "";
      if (
        errMsg === "L1 contracts not initialized" ||
        isDatabaseNotReadyError(e)
      ) {
        logger.info(
          `🐻 waiting for dependencies during catchup (${errMsg})...`,
        );
        await sleep(5000);
      } else {
        logger.error(
          `🐻 error getting finalized events while catching up: ${describeError(e)}`,
        );
      }
    }
  }
  logger.info("🐻🐻🐻🐻🐻🐻🐻🐻🐻🐻🐻🐻🐻🐻🐻🐻🐻🐻 catchup complete");
  isCatchupComplete = true;
  return isCatchupComplete;
};

// eslint-disable-next-line @typescript-eslint/require-await
const shutdown = async () => {
  if (timeoutId) {
    clearInterval(timeoutId);
    timeoutId = undefined;
  }
};

export const finalizedEventsPollerService: MicroserviceBaseSvc = {
  svcId: "finalizedEventsPoller",
  init,
  shutdown,
  health: () => true,
  getConfigStr: () => `N/A`, // TODO: add config
};
