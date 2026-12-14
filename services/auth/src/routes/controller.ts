import { Logger } from "@chicmoz-pkg/logger-server";
import { apiKeySchema } from "@chicmoz-pkg/types";
import autoBind from "auto-bind";
import { type Request, type RequestHandler, type Response } from "express";
import { LRUCache } from "lru-cache";
import { Core } from "../core.js";
import { DB } from "../database/db.js";

export class Controller {
  db: DB;
  core: Core;
  logger: Logger;

  apiKeyCache: LRUCache<string, boolean>;

  constructor(deps: { db: DB; core: Core; logger: Logger }) {
    this.db = deps.db;
    this.core = deps.core;
    this.logger = deps.logger;

    this.apiKeyCache = new LRUCache({ max: 100, ttl: 1000 * 60 * 5 });
    autoBind(this);
  }

  // Express 4 ignores the promise a handler returns: a rejection reaches the
  // error middleware only through `next`.
  GET_EXISTS: RequestHandler = (req, res, next) => {
    this.checkApiKey(req, res).catch(next);
  };

  private async checkApiKey(req: Request, res: Response) {
    const toString = (value?: string | string[]) =>
      Array.isArray(value) ? value[0] : value;

    const normalizePath = (value?: string | string[]) => {
      const str = toString(value);
      if (!str) {
        return undefined;
      }
      const stripped = str.replace(/^\/_external-auth-[^/]+/, "");
      return stripped.startsWith("/") ? stripped : undefined;
    };

    const originalRoute =
      normalizePath(req.url) ??
      normalizePath(req.headers["x-envoy-original-path"]) ??
      normalizePath(req.headers["x-forwarded-uri"]) ??
      normalizePath(req.headers[":path"]) ??
      normalizePath(req.headers["x-auth-request-redirect"]);

    if (!originalRoute) {
      this.logger.info("Missing forwarded headers for API key extraction");
      res.status(400).send("API key not provided");
      return;
    }

    const [found, apiKey] = this.core.extractApiKey(originalRoute);
    if (!found) {
      res.status(400).send("API key not provided");
      // Not the path: a key placed where auth does not read it would be in it.
      this.logger.info("Did not find api-key in the request path");
      return;
    }

    let exists: boolean;
    //if (this.apiKeyCache.get(apiKey)) {
    //  exists = true;
    //} else {
    //  exists = (await this.db.getByApiKey(apiKey)) !== null;
    //  if (exists) this.apiKeyCache.set(apiKey, true);
    //}

    try {
      apiKeySchema.parse(apiKey);
      exists = true;
    } catch {
      exists = false;
    }

    if (!exists) {
      // Neither the submitted key nor the schema's message, which names the
      // keys it accepts.
      this.logger.info("API key in the request path is not accepted");
      res.status(403).send("Invalid API key");
      return;
    }

    //const xOriginalUrl = req.get("x-original-url");

    //if (!xOriginalUrl) {
    // this.logger.info("Invalid original URL");
    // res.status(404).send("Invalid original URL");
    // return;
    //}

    const overrideLimitsForNow = true;

    const isSecLimitReached = await this.core.checkRequestLimitReached(
      "seconds",
      apiKey,
    );
    if (isSecLimitReached && !overrideLimitsForNow) {
      this.logger.info("Reached request limit per second");
      res.status(403).send("Reached request limit per second");
      return;
    }

    const isMonthLimitReached = await this.core.checkRequestLimitReached(
      "month",
      apiKey,
    );
    if (isMonthLimitReached && !overrideLimitsForNow) {
      this.logger.info("Reached request limit per month");
      res.status(403).send("Reached request limit per month");
      return;
    }

    res.sendStatus(200);
  }

  GET_HEALTH: RequestHandler = (_req, res) => {
    res.sendStatus(200);
  };
}
