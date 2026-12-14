import { Logger } from "@chicmoz-pkg/logger-server";
import express from "express";
import { type Server } from "node:http";
import { type AddressInfo } from "node:net";
import { inspect, isDeepStrictEqual } from "node:util";
import {
  type MockInstance,
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { Core } from "../core.js";
import { type DB } from "../database/db.js";
import { type RateLimitDb } from "../database/rate-limit.js";
import { newRouter } from "./index.js";

const logger = new Logger("auth-test");
// A refused request reaches neither the database nor the rate limiter.
const deps = { logger, db: {} as DB };
const app = express();
app.use(
  newRouter({
    ...deps,
    core: new Core({ ...deps, rateLimitDb: {} as RateLimitDb }),
  }),
);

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

let spies: Record<"error" | "warn" | "info" | "debug", MockInstance>;
const lines = (spy: MockInstance) =>
  spy.mock.calls.map((args) => args.join(" "));
beforeEach(() => {
  spies = {
    error: vi.spyOn(logger, "error").mockImplementation(() => undefined),
    warn: vi.spyOn(logger, "warn").mockImplementation(() => undefined),
    info: vi.spyOn(logger, "info").mockImplementation(() => undefined),
    debug: vi.spyOn(logger, "debug").mockImplementation(() => undefined),
  };
});
afterEach(() => {
  vi.restoreAllMocks();
});

// A line at warn or error must mean the server failed; the answer is pinned
// byte for byte because the proxy relays it to the client.
// SECRETTEXT stands for a key or another credential the client sent.
describe("a request auth refuses with 400 writes no line at warn or error", () => {
  const notFound = ["Did not find api-key in the request path"];
  it.each([
    {
      refusal: "no forwarded path",
      path: "/_external-auth-check",
      info: ["Missing forwarded headers for API key extraction"],
    },
    {
      refusal: "a path with no API key segment",
      path: "/_external-auth-check/l2/blocks",
      info: notFound,
    },
    {
      refusal: "a key in the query string",
      path: "/_external-auth-check/l2/blocks?api_key=SECRETTEXT",
      info: notFound,
    },
    {
      refusal: "a key behind a prefix auth does not strip",
      path: "/_external-auth-/api/SECRETTEXT/",
      info: notFound,
    },
  ])("$refusal", async ({ path, info }) => {
    const res = await fetch(`${base}${path}`, {
      headers: { authorization: "Bearer SECRETTEXT", cookie: "SECRETTEXT" },
    });

    expect([
      res.status,
      res.headers.get("content-type"),
      await res.text(),
    ]).toEqual([400, "text/html; charset=utf-8", "API key not provided"]);
    expect([...lines(spies.error), ...lines(spies.warn)]).toEqual([]);
    expect(lines(spies.info)).toEqual(info);
    // Inspected whole, so a header inside an object argument is seen too.
    expect(
      inspect(
        Object.values(spies).map((spy) => spy.mock.calls),
        { depth: Infinity },
      ),
    ).not.toContain("SECRETTEXT");
  });
});

describe("a key auth does not accept", () => {
  it("is answered 403 and logged as one fixed info line", async () => {
    const res = await fetch(
      `${base}/_external-auth-check/api/SECRETTEXT/l2/blocks`,
    );

    expect([
      res.status,
      res.headers.get("content-type"),
      await res.text(),
    ]).toEqual([403, "text/html; charset=utf-8", "Invalid API key"]);
    // Compared, not diffed: a failure would print what the logger received,
    // and the schema's message names the keys it accepts.
    const calls = Object.entries(spies).flatMap(([level, spy]) =>
      spy.mock.calls.map((args: unknown[]) => [level, ...args]),
    );
    expect(
      isDeepStrictEqual(calls, [
        ["info", "API key in the request path is not accepted"],
      ]),
      "the logger received something other than the one fixed info line",
    ).toBe(true);
  });
});
