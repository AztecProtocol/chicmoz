import {
  NotFoundError,
  ServiceUnavailableError,
  createErrorMiddleware,
} from "@chicmoz-pkg/error-middleware";
import express from "express";
import { runInNewContext } from "node:vm";
import supertest from "supertest";
import {
  type MockInstance,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const db = vi.hoisted(() => ({
  getDroppedTxByHash: vi.fn<() => Promise<unknown>>(),
}));

// Only the store is replaced: routing, validation, the cache wrapper and the
// error handling are the ones the service runs.
vi.mock("../../src/svcs/database/index.js", () => ({
  controllers: {
    droppedTx: { getDroppedTxByHash: db.getDroppedTxByHash },
    l2Block: { getLatestHeight: () => Promise.resolve(1n) },
  },
}));
vi.mock("@chicmoz-pkg/redis-helper", () => ({
  getEntry: (keys: unknown[]) =>
    Promise.resolve({ keysStr: keys.join(","), value: null }),
  setEntry: () => Promise.resolve(true),
}));

// The environment module reads this at import.
vi.stubEnv("L2_NETWORK_ID", "SANDBOX");
const { logger } = await import("../../src/logger.js");
const { setup } = await import("../../src/svcs/http-server/express-config.js");

const HASH = `0x${"ab".repeat(32)}`;
const JSON_TYPE = "application/json; charset=utf-8";
const INTERNAL = JSON.stringify({ message: "An internal error occurred" });

const app = setup(express(), {
  BODY_LIMIT: "1kb",
  PARAMETER_LIMIT: 10,
  NODE_ENV: "test",
});

/** The middleware alone, answering whatever value one route passes on. */
const appPassing = (value: unknown) => {
  const bare = express();
  bare.get("/fails", (_req, _res, next) => {
    next(value);
  });
  bare.use(createErrorMiddleware(logger));
  return bare;
};

let errorSpy: MockInstance<typeof logger.error>;
let warnSpy: MockInstance<typeof logger.warn>;
let infoSpy: MockInstance<typeof logger.info>;
const lines = (spy: MockInstance<(...data: unknown[]) => void>) =>
  spy.mock.calls.map((args) => args.join(" "));
const faultLines = () => [...lines(errorSpy), ...lines(warnSpy)];

beforeEach(() => {
  errorSpy = vi.spyOn(logger, "error").mockImplementation(() => undefined);
  warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  infoSpy = vi.spyOn(logger, "info").mockImplementation(() => undefined);
  db.getDroppedTxByHash.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const ISSUES = [
  {
    code: "custom",
    path: ["params", "txEffectHash"],
    message: "Expected a hex string",
  },
];

// A client's own outcome is answered with a 4xx and is not a fault: a line at
// warn or error must mean the server failed. Status, type and body are pinned
// byte for byte because they are the public API.
describe("a 4xx writes no line at warn or error", () => {
  it.each([
    {
      outcome: "a lookup that finds nothing",
      send: () => supertest(app).get(`/l2/dropped-txs/${HASH}`),
      answer: [404, JSON_TYPE, ""],
      info: [],
    },
    {
      outcome: "a malformed path parameter",
      send: () => supertest(app).get("/l2/dropped-txs/not-a-hash"),
      answer: [
        400,
        JSON_TYPE,
        JSON.stringify({ message: "Schema validation error", errors: ISSUES }),
      ],
      info: [JSON.stringify(ISSUES)],
    },
    {
      outcome: "an oversized body",
      send: () =>
        supertest(app)
          .post("/l2/search")
          .send({ padding: "x".repeat(2048) }),
      answer: [
        413,
        JSON_TYPE,
        JSON.stringify({
          name: "PayloadTooLargeError",
          message: "request entity too large",
        }),
      ],
      info: [],
    },
    {
      outcome: "a typed 4xx error",
      send: () =>
        supertest(appPassing(new NotFoundError("no such class"))).get("/fails"),
      answer: [404, JSON_TYPE, JSON.stringify({ message: "no such class" })],
      info: [],
    },
  ])("$outcome", async ({ send, answer, info }) => {
    db.getDroppedTxByHash.mockResolvedValue(null);

    const res = await send();

    expect([res.status, res.headers["content-type"], res.text]).toEqual(answer);
    expect(faultLines()).toEqual([]);
    expect(lines(infoSpy)).toEqual(info);
  });
});

describe("a 5xx is logged at error with its route", () => {
  it.each([
    {
      outcome: "a store failure, with its cause and stack",
      send: () => {
        db.getDroppedTxByHash.mockRejectedValue(
          new Error("store unreachable", { cause: new Error("socket closed") }),
        );
        return supertest(app).get(`/l2/dropped-txs/${HASH}`);
      },
      answer: [500, JSON_TYPE, INTERNAL],
      logged: [
        `store unreachable (for route: GET /l2/dropped-txs/${HASH})`,
        "cause name: Error, message: socket closed",
        "stack: Error: store unreachable\n    at ",
      ],
    },
    {
      outcome: "a body that is not JSON",
      send: () =>
        supertest(app)
          .post("/l2/search")
          .set("content-type", "application/json")
          .send("{bad"),
      answer: [500, JSON_TYPE, INTERNAL],
      logged: ["name: SyntaxError", "(for route: POST /l2/search)"],
    },
    {
      outcome: "an empty index, with a cause that cannot be stringified",
      send: () =>
        supertest(
          appPassing(
            new Error("CACHE_ERROR: latest height not found", { cause: 1n }),
          ),
        ).get("/fails"),
      answer: [
        500,
        "text/html; charset=utf-8",
        "Aztec indexer has not been able to index any blocks from chain yet",
      ],
      logged: [
        "latest height not found (for route: GET /fails)",
        "cause: <unserializable>",
      ],
    },
    {
      outcome: "a typed 5xx error",
      send: () =>
        supertest(appPassing(new ServiceUnavailableError("store busy"))).get(
          "/fails",
        ),
      answer: [503, JSON_TYPE, JSON.stringify({ message: "store busy" })],
      logged: ["store busy (for route: GET /fails)"],
    },
    {
      outcome: "an Error from another realm, with a cause from there",
      send: () =>
        supertest(
          appPassing(
            runInNewContext('new Error("boom", { cause: new Error("inner") })'),
          ),
        ).get("/fails"),
      answer: [500, JSON_TYPE, INTERNAL],
      logged: [
        "message: boom (for route: GET /fails)",
        "cause name: Error, message: inner",
        "cause stack: Error: inner",
        "stack: Error: boom",
      ],
    },
    {
      outcome: "an Error whose cause, from another realm, throws when read",
      send: () => {
        const cause = runInNewContext('new Error("inner")') as Error;
        Object.defineProperty(cause, "message", {
          get: () => {
            throw new Error("unreadable");
          },
        });
        return supertest(appPassing(new Error("boom", { cause }))).get(
          "/fails",
        );
      },
      answer: [500, JSON_TYPE, INTERNAL],
      logged: [
        "message: boom (for route: GET /fails)",
        "a fault that cannot be described (for route: GET /fails)",
      ],
    },
    {
      outcome: "an error value that is not an Error",
      send: () => supertest(appPassing("socket closed")).get("/fails"),
      answer: [500, JSON_TYPE, INTERNAL],
      logged: ['"socket closed" (for route: GET /fails)'],
    },
  ])("$outcome", async ({ send, answer, logged }) => {
    const res = await send();

    expect([res.status, res.headers["content-type"], res.text]).toEqual(answer);
    const record = lines(errorSpy).join("\n");
    for (const part of logged) {
      expect(record).toContain(part);
    }
  });

  // An issue with a bigint bound cannot be stringified for the info line;
  // Express then answers 500 itself. Outside production its page carries the
  // stack, so the production page is the one pinned.
  it("a schema error that cannot be stringified", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const production = express();
    production.set("env", "production");
    setup(production, {
      BODY_LIMIT: "1kb",
      PARAMETER_LIMIT: 10,
      NODE_ENV: "test",
    });

    const res = await supertest(production).get("/l2/blocks?from=-1");

    expect([res.status, res.headers["content-type"], res.text]).toEqual([
      500,
      "text/html; charset=utf-8",
      '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<title>Error</title>\n</head>\n<body>\n<pre>Internal Server Error</pre>\n</body>\n</html>\n',
    ]);
    expect(lines(errorSpy).join("\n")).toContain(
      "BigInt (for route: GET /l2/blocks?from=-1)",
    );
  });
});
