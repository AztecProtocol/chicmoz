import { Logger } from "@chicmoz-pkg/logger-server";
import { apiKeySchema } from "@chicmoz-pkg/types";
import express from "express";
import { type Server } from "node:http";
import { type AddressInfo } from "node:net";
import { inspect } from "node:util";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createApp } from "./app.js";
import { Core } from "./core.js";
import { type DB } from "./database/db.js";
import { type RateLimitDb } from "./database/rate-limit.js";
import { newRouter } from "./routes/index.js";

// SECRETTEXT stands for a key or another credential the client sent.
const logger = new Logger("auth-test");
const written: string[] = [];
// A key auth refuses reaches neither the database nor the rate limiter.
const core = new Core({ logger, db: {} as DB, rateLimitDb: {} as RateLimitDb });
const router = express.Router();
router.all("/_external-auth-ok/*", (_req, res) => {
  res.sendStatus(200);
});
router.all("/_external-auth-fault/*", (_req, _res, next) => {
  next(new Error("store unreachable"));
});
router.use(newRouter({ logger, db: {} as DB, core }));
const app = createApp({
  router,
  logger,
  bodyLimit: "1kb",
  parameterLimit: 10,
  production: false,
  accessLogStream: { write: (line) => written.push(line) },
});

let server: Server;
let base: string;
beforeAll(async () => {
  server = await new Promise<Server>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("auth's middleware", () => {
  it("writes the access line without the API key or the Basic user", async () => {
    const basic = Buffer.from("SECRETTEXT:x").toString("base64");

    await fetch(`${base}/_external-auth-ok/v1/SECRETTEXT/l2/blocks`, {
      headers: { authorization: `Basic ${basic}` },
    });

    // Written when the response finishes, which the client may see first.
    const line = () => written.find((w) => w.includes("/_external-auth-ok/"));
    await vi.waitFor(() => expect(line()).toBeDefined());
    expect(line()).toMatch(
      /^127\.0\.0\.1 - - \[[^\]]+\] "GET \/_external-auth-ok\/v1\/<key>\/l2\/blocks HTTP\/1\.1" 200 2\n$/,
    );
  });

  it("names the route of a fault without the API key", async () => {
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);

    const res = await fetch(`${base}/_external-auth-fault/v1/SECRETTEXT/l2`);

    expect(res.status).toBe(500);
    const logged = error.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(logged).toContain(
      "(for route: GET /_external-auth-fault/v1/<key>/l2)",
    );
    expect(logged).not.toContain("SECRETTEXT");
  });

  it("answers a key check whose rate-limit read fails with a 500 and a fault line", async () => {
    // Accepts the made-up key, so the check goes on to the rate limiter.
    vi.spyOn(apiKeySchema, "parse").mockImplementation(
      (key: unknown) => key as ReturnType<typeof apiKeySchema.parse>,
    );
    vi.spyOn(core, "checkRequestLimitReached").mockRejectedValue(
      new Error("store unreachable"),
    );
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const others = (["warn", "info", "debug"] as const).map((level) =>
      vi.spyOn(logger, level).mockImplementation(() => undefined),
    );

    const res = await fetch(`${base}/_external-auth-check/v1/SECRETTEXT/l2`, {
      signal: AbortSignal.timeout(2000),
    });

    expect([
      res.status,
      res.headers.get("content-type"),
      await res.text(),
    ]).toEqual([
      500,
      "application/json; charset=utf-8",
      '{"message":"An internal error occurred"}',
    ]);
    const logged = error.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(logged).toContain(
      "message: store unreachable (for route: GET /_external-auth-check/v1/<key>/l2)",
    );
    // Inspected whole, at every level, so an object argument is seen too.
    expect(
      inspect(
        [error, ...others].map((spy) => spy.mock.calls),
        { depth: Infinity },
      ),
    ).not.toContain("SECRETTEXT");
  });

  it.each([
    ["/_external-auth-slash", "/v1//SECRETTEXT/l2"],
    ["/_external-auth-query", "?next=/api/SECRETTEXT"],
    ["/_external-auth-twice", "/v1/SECRETTEXT?api_key=SECRETTEXT"],
  ])(
    "writes no part of the key auth reads from %s%s into the access line",
    async (prefix, rest) => {
      vi.spyOn(logger, "info").mockImplementation(() => undefined);
      const read = vi.spyOn(core, "extractApiKey");

      await fetch(`${base}${prefix}${rest}`);

      expect(read).toHaveReturnedWith([
        true,
        expect.stringContaining("SECRETTEXT"),
      ]);
      const line = () => written.find((w) => w.includes(prefix));
      await vi.waitFor(() => expect(line()).toBeDefined());
      expect(line()).not.toContain("SECRETTEXT");
    },
  );
});
