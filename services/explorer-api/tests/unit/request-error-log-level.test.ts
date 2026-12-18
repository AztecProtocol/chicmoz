import {
  NotFoundError,
  RequestValidationError,
  ServiceUnavailableError,
  createErrorMiddleware,
} from "@chicmoz-pkg/error-middleware";
import express from "express";
import { once } from "node:events";
import { type Server } from "node:http";
import { type AddressInfo, connect } from "node:net";
import { Readable } from "node:stream";
import { inspect, stripVTControlCharacters } from "node:util";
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
import { z } from "zod";

const db = vi.hoisted(() => ({
  getDroppedTxByHash: vi.fn<() => Promise<unknown>>(),
  getValidatorTotals: vi.fn<() => Promise<unknown>>(),
  getTxEffectForUiTable: vi.fn<() => Promise<unknown>>(),
}));

// Only the store is replaced: routing, validation, the cache wrapper and the
// error handling are the ones the service runs.
vi.mock("../../src/svcs/database/index.js", () => ({
  controllers: {
    droppedTx: { getDroppedTxByHash: db.getDroppedTxByHash },
    l1: { getValidatorTotals: db.getValidatorTotals },
    l2Block: { getLatestHeight: () => Promise.resolve(1n) },
    ui: { getTxEffectForUiTable: db.getTxEffectForUiTable },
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
  db.getValidatorTotals.mockReset();
  db.getTxEffectForUiTable.mockReset();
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
// A bigint bound is answered and logged as its decimal string.
const bigintIssues = (path: string[]) => [
  {
    origin: "bigint",
    code: "too_small",
    minimum: "0",
    inclusive: true,
    path,
    message: "Too small: expected bigint to be >=0",
  },
];
// A block height that is not decimal digits within int8.
const heightIssues = (path: string[]) => [
  {
    code: "custom",
    path,
    message:
      "Must be a decimal number of at most 19 digits, at most 9223372036854775807",
  },
];
const HEIGHT_ISSUES = heightIssues(["query", "from"]);
const PATH_HEIGHT_ISSUES = heightIssues(["params", "blockHeight"]);
// A value of the wrong type is refused with this one issue alone.
const typeIssues = (expected: string, received: string, path: string[]) => [
  {
    expected,
    code: "invalid_type",
    path,
    message: `Invalid input: expected ${expected}, received ${received}`,
  },
];
const DEPLOYMENT = ["body", "verifiedDeploymentArguments"];
const OBJECT_SALT_ISSUES = typeIssues("string", "object", [
  ...DEPLOYMENT,
  "salt",
]);
const OBJECT_ARGS_ISSUES = typeIssues("array", "object", [
  ...DEPLOYMENT,
  "constructorArgs",
]);
const ARRAY_LOG_ENTRY_ISSUES = typeIssues("string", "array", [
  "query",
  "frLogEntry",
]);
const OBJECT_ADDRESS_ISSUES = typeIssues("string", "object", [
  "query",
  "payloadAddress",
]);
// A `length` that no conversion to a number takes.
const UNCONVERTIBLE_LENGTH = { valueOf: 1, toString: 1 };
const postDeployment = (verifiedDeploymentArguments: object) =>
  supertest(app)
    .post(`/l2/contract-instances/${HASH}`)
    .send({ verifiedDeploymentArguments });
const postJson = (
  body: string,
  contentType = "application/json",
  path = "/l2/search",
) => supertest(app).post(path).set("content-type", contentType).send(body);

// The error express.json() raises for a body shorter than its Content-Length.
const sizeMismatch = await new Promise<unknown>((resolve) => {
  const req = Object.assign(Readable.from([Buffer.from("{}")]), {
    headers: { "content-type": "application/json", "content-length": "5" },
  });
  express.json()(
    req as unknown as express.Request,
    {} as express.Response,
    resolve,
  );
});

/** Everything the process writes to stdout and stderr, the access log included. */
const captureWrites = () => {
  const chunks: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, "write").mockImplementation(
      (chunk: unknown, ...rest: unknown[]) => {
        chunks.push(String(chunk));
        // A writer may wait on the callback, in either argument position;
        // Node calls it after write returns.
        const callback = rest.find((arg) => typeof arg === "function");
        if (callback) {
          process.nextTick(callback as () => void);
        }
        return true;
      },
    );
  }
  return chunks;
};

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
    {
      outcome: "a body that is not JSON",
      send: () => postJson("{bad"),
      answer: [
        400,
        JSON_TYPE,
        JSON.stringify({ message: "Request body could not be parsed" }),
      ],
      info: [],
    },
    {
      outcome: "a JSON body in an unsupported charset",
      send: () => postJson("{}", "application/json; charset=klingon"),
      answer: [
        415,
        JSON_TYPE,
        JSON.stringify({ message: "Unsupported request body charset" }),
      ],
      info: [],
    },
    {
      outcome: "a form body in an unsupported charset",
      send: () =>
        postJson("a=1", "application/x-www-form-urlencoded; charset=klingon"),
      answer: [
        415,
        JSON_TYPE,
        JSON.stringify({ message: "Unsupported request body charset" }),
      ],
      info: [],
    },
    {
      outcome: "a body in an unsupported content encoding",
      send: () => postJson("{}").set("content-encoding", "br"),
      answer: [
        415,
        JSON_TYPE,
        JSON.stringify({
          message: "Unsupported request body content encoding",
        }),
      ],
      info: [],
    },
    {
      outcome: "a form body nested deeper than the parser reads",
      send: () =>
        postJson(`a${"[a]".repeat(40)}=1`, "application/x-www-form-urlencoded"),
      answer: [
        400,
        JSON_TYPE,
        JSON.stringify({ message: "Request body is nested too deeply" }),
      ],
      info: [],
    },
    {
      outcome: "a body shorter than its declared length",
      send: () => supertest(appPassing(sizeMismatch)).get("/fails"),
      answer: [
        400,
        JSON_TYPE,
        JSON.stringify({ message: "Request body could not be read" }),
      ],
      info: [],
    },
    {
      outcome: "a path parameter that is not valid percent-encoded UTF-8",
      send: () => supertest(app).get("/l2/dropped-txs/%E0%A4%A"),
      answer: [
        400,
        JSON_TYPE,
        JSON.stringify({
          message: "Request path parameter is not valid percent-encoded UTF-8",
        }),
      ],
      info: [],
    },
    {
      outcome: "a negative block height",
      send: () => supertest(app).get("/l2/blocks?from=-1"),
      answer: [
        400,
        JSON_TYPE,
        JSON.stringify({
          message: "Schema validation error",
          errors: HEIGHT_ISSUES,
        }),
      ],
      info: [JSON.stringify(HEIGHT_ISSUES)],
    },
    {
      outcome: "a block height above the int8 maximum",
      send: () => {
        // What Postgres answers for an int8 parameter it cannot hold.
        db.getTxEffectForUiTable.mockRejectedValue(
          Object.assign(
            new Error(
              'value "9223372036854775808" is out of range for type bigint',
            ),
            { code: "22003" },
          ),
        );
        return supertest(app).get(
          "/l2/ui/tx-effects-for-table/9223372036854775808",
        );
      },
      answer: [
        400,
        JSON_TYPE,
        JSON.stringify({
          message: "Schema validation error",
          errors: PATH_HEIGHT_ISSUES,
        }),
      ],
      info: [JSON.stringify(PATH_HEIGHT_ISSUES)],
    },
    {
      outcome:
        "a JSON body field value whose toString is not a function and whose length is not a number",
      send: () =>
        postDeployment({
          salt: { toString: 1, length: UNCONVERTIBLE_LENGTH },
          deployer: HASH,
          publicKeysString: "",
          constructorArgs: [],
        }),
      answer: [
        400,
        JSON_TYPE,
        JSON.stringify({
          message: "Schema validation error",
          errors: OBJECT_SALT_ISSUES,
        }),
      ],
      info: [JSON.stringify(OBJECT_SALT_ISSUES)],
    },
    {
      outcome:
        "a JSON body list field holding an object whose length is not a number",
      send: () =>
        postDeployment({
          salt: HASH,
          deployer: HASH,
          publicKeysString: "",
          constructorArgs: { length: UNCONVERTIBLE_LENGTH },
        }),
      answer: [
        400,
        JSON_TYPE,
        JSON.stringify({
          message: "Schema validation error",
          errors: OBJECT_ARGS_ISSUES,
        }),
      ],
      info: [JSON.stringify(OBJECT_ARGS_ISSUES)],
    },
    {
      outcome: "a query value holding an object whose length is not a number",
      send: () =>
        supertest(app).get(
          "/l1/governance/signals?payloadAddress[length][valueOf]=1&payloadAddress[length][toString]=1",
        ),
      answer: [
        400,
        JSON_TYPE,
        JSON.stringify({
          message: "Schema validation error",
          errors: OBJECT_ADDRESS_ISSUES,
        }),
      ],
      info: [JSON.stringify(OBJECT_ADDRESS_ISSUES)],
    },
    {
      outcome: "a query value that holds an object no string conversion takes",
      send: () =>
        supertest(app).get(
          "/l2/search/public-logs?frLogEntry[0][toString]=1&index=0",
        ),
      answer: [
        400,
        JSON_TYPE,
        JSON.stringify({
          message: "Schema validation error",
          errors: ARRAY_LOG_ENTRY_ISSUES,
        }),
      ],
      info: [JSON.stringify(ARRAY_LOG_ENTRY_ISSUES)],
    },
    {
      outcome:
        "a request schema error with a bigint bound, in an app with no JSON replacer",
      send: () => {
        const { error } = z
          .object({ height: z.coerce.bigint().nonnegative() })
          .safeParse({ height: "-1" });
        if (!error) {
          throw new Error("the schema accepted a negative height");
        }
        return supertest(appPassing(new RequestValidationError(error))).get(
          "/fails",
        );
      },
      answer: [
        400,
        JSON_TYPE,
        JSON.stringify({
          message: "Schema validation error",
          errors: bigintIssues(["height"]),
        }),
      ],
      info: [JSON.stringify(bigintIssues(["height"]))],
    },
  ])("$outcome", async ({ send, answer, info }) => {
    db.getDroppedTxByHash.mockResolvedValue(null);

    const res = await send();

    expect([res.status, res.headers["content-type"], res.text]).toEqual(answer);
    expect(faultLines()).toEqual([]);
    expect(lines(infoSpy)).toEqual(info);
  });

  // The JSON parser's message quotes the start of the body, newlines included.
  it("a body that is not JSON leaves none of its text in any log line", async () => {
    const debugSpy = vi
      .spyOn(logger, "debug")
      .mockImplementation(() => undefined);
    const written = captureWrites();

    await postJson("BODYTEXT\nerror: forged");

    // Inspected whole, so text inside an object argument is seen too.
    const logged = [
      inspect(
        [errorSpy, warnSpy, infoSpy, debugSpy].map((spy) => spy.mock.calls),
        { depth: Infinity },
      ),
      ...written,
    ].join("\n");
    for (const bodyText of ["BODYTEXT", "forged"]) {
      expect(logged).not.toContain(bodyText);
    }
  });

  // The whole line is pinned, so it carries no header and no body.
  it("a request the body parser rejects has its access line", async () => {
    const written = captureWrites();
    const accessLine = () =>
      written
        .map(stripVTControlCharacters)
        .find((line) => line.includes("/l2/search?access-log"));

    await postJson(
      "BODYTEXT\nerror: forged",
      "application/json",
      "/l2/search?access-log",
    ).set("x-marker", "HEADERTEXT");

    // Written when the response finishes, which the client may see first.
    await vi.waitFor(() => expect(accessLine()).toBeDefined());
    expect(accessLine()).toMatch(
      /^POST \/l2\/search\?access-log 400 \d+\.\d+ ms - \d+\n$/,
    );
  });

  // No client receives this answer, and the access line is written when the
  // connection closes, before it: the server's response object is what shows it.
  it("a request whose client leaves mid-body is answered 400", async () => {
    const server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    });
    const socket = connect((server.address() as AddressInfo).port, "127.0.0.1");
    try {
      await once(socket, "connect");
      // Express runs up to the body parser within the request event.
      const requested = once(server, "request") as Promise<
        [express.Request, express.Response]
      >;
      socket.write(
        "POST /l2/search HTTP/1.1\r\nHost: test\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{",
      );
      const [, res] = await requested;
      socket.destroy();

      await vi.waitFor(() => expect(res.headersSent).toBe(true));
      expect(res.statusCode).toBe(400);
      expect(faultLines()).toEqual([]);
    } finally {
      socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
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
      outcome:
        "a stored value its schema refuses, parsed outside the cache wrapper",
      send: () => {
        db.getValidatorTotals.mockResolvedValue({ validating: "many" });
        return supertest(app).get("/l1/l2-validators/totals");
      },
      answer: [500, JSON_TYPE, INTERNAL],
      logged: ["name: ZodError", "(for route: GET /l1/l2-validators/totals)"],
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
      outcome: "a URIError the app raises itself",
      send: () =>
        supertest(appPassing(new URIError("URI malformed"))).get("/fails"),
      answer: [500, JSON_TYPE, INTERNAL],
      logged: [
        "name: URIError, message: URI malformed (for route: GET /fails)",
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

  it("a URL rewrite that throws leaves the URL out and the answer as it is", async () => {
    const bare = express();
    bare.get("/fails/:secret", (_req, _res, next) => {
      next(new Error("store unreachable"));
    });
    bare.use(
      createErrorMiddleware(logger, {
        urlForLog: () => {
          throw new Error("cannot rewrite");
        },
      }),
    );

    const res = await supertest(bare).get("/fails/SECRETTEXT");

    expect([res.status, res.headers["content-type"], res.text]).toEqual([
      500,
      JSON_TYPE,
      INTERNAL,
    ]);
    const record = lines(errorSpy).join("\n");
    expect(record).toContain("(for route: GET <URL not shown>)");
    expect(record).not.toContain("SECRETTEXT");
  });
});
