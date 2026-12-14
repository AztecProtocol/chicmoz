import { createErrorMiddleware } from "@chicmoz-pkg/error-middleware";
import { type Logger } from "@chicmoz-pkg/logger-server";
import cors from "cors";
import express, { type Router } from "express";
import helmet from "helmet";
import { type StreamOptions } from "morgan";
import { createAccessLog } from "./utils/access-log.js";
import { withoutApiKey } from "./utils/without-api-key.js";

/** auth's middleware around `router`; the access log goes to stdout by default. */
export const createApp = ({
  router,
  logger,
  bodyLimit,
  parameterLimit,
  production,
  accessLogStream,
}: {
  router: Router;
  logger: Logger;
  bodyLimit: string;
  parameterLimit: number;
  production: boolean;
  accessLogStream?: StreamOptions;
}) => {
  const app = express();

  app.disable("etag");

  if (production) {
    app.use(helmet());
  }
  app.use(cors({ credentials: true }));

  app.use(express.json({ limit: bodyLimit }));
  app.use(
    express.urlencoded({ extended: true, limit: bodyLimit, parameterLimit }),
  );
  app.use(createAccessLog(accessLogStream));

  app.use(router);
  app.use(createErrorMiddleware(logger, { urlForLog: withoutApiKey }));
  return app;
};
