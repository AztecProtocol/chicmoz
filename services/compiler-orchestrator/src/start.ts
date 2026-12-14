import { shutdownMicroservice } from "@chicmoz-pkg/microservice-base";
import { logger } from "./logger.js";
import { recoverActiveJobs, startJobPoller } from "./svcs/job-manager/index.js";
import { subscribeHandlers } from "./svcs/message-bus/handlers.js";

export const start = async () => {
  try {
    await recoverActiveJobs();
  } catch (error) {
    // Running on would leave jobs untracked and their results unpublished. A
    // shutdown for any reason but a signal exits non-zero, so the supervisor
    // starts the service again; a rejected start would exit without closing
    // the message bus.
    logger.error(`${(error as Error).message}; shutting down`);
    await shutdownMicroservice("restart recovery failed");
    return;
  }
  startJobPoller();
  await subscribeHandlers();
};
