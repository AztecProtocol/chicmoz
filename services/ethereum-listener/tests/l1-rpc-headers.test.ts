import { once } from "node:events";
import {
  type IncomingHttpHeaders,
  type IncomingMessage,
  createServer,
} from "node:http";
import { type AddressInfo } from "node:net";
import { inspect } from "node:util";
import { HttpRequestError, RpcRequestError } from "viem";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { describeError, summarizeError } from "../src/utils/describe-error.js";
import { parseRpcHeaders } from "../src/utils/rpc-headers.js";

const seam = vi.hoisted(() => {
  vi.stubEnv("L2_NETWORK_ID", "TESTNET");
  vi.stubEnv("KAFKA_NAMESPACE", undefined);
  return { warnings: [] as string[] };
});

vi.mock("@chicmoz-pkg/message-bus", () => ({
  publishMessage: () => Promise.resolve(),
  generateSvc: () => ({}),
  startSubscribe: () => Promise.resolve(),
}));
vi.mock("@chicmoz-pkg/postgres-helper", () => ({
  generateSvc: () => ({}),
  getDb: () => {
    throw new Error("no database in this test");
  },
}));
vi.mock("../src/logger.js", () => ({
  logger: {
    debug: () => undefined,
    info: () => undefined,
    warn: (message: string) => {
      seam.warnings.push(message);
    },
    error: () => undefined,
  },
}));

// The header values: a key, and a short value holding characters that JSON
// and URLs escape.
const KEY = "hk-7d41c9e2b8a05f36";
const SHORT = 'k"y\\ z';

type Answer = {
  status: number;
  headers?: Record<string, string>;
  body: Record<string, unknown>;
};

const readBody = async (req: IncomingMessage) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString();
};

/** An HTTP server that records the headers of each request it gets. */
const startServer = async (answer: (method: string) => Answer) => {
  const requests: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    void readBody(req).then((raw) => {
      requests.push(req.headers);
      const { id, method } = (raw ? JSON.parse(raw) : {}) as {
        id?: number;
        method?: string;
      };
      const { status, headers = {}, body } = answer(method ?? "");
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify({ jsonrpc: "2.0", id, ...body }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
};

type Server = Awaited<ReturnType<typeof startServer>>;

let elsewhere: Server;
let node: Server;
let backup: Server;
let client: typeof import("../src/network-client/client/index.js");
let warningsAtStart: string[];

const answerAsNode = (method: string): Answer => {
  switch (method) {
    case "test_redirect":
      return { status: 302, headers: { location: elsewhere.origin }, body: {} };
    case "test_refuse":
      // A node may echo what it was sent, in its body and in its headers.
      return {
        status: 404,
        headers: { "x-echo": KEY },
        body: { error: { code: -32000, message: `refused for key ${KEY}` } },
      };
    case "eth_chainId":
      return { status: 200, body: { result: "0xaa36a7" } };
    default:
      return { status: 200, body: { result: "0x10" } };
  }
};

beforeAll(async () => {
  elsewhere = await startServer(() => ({ status: 200, body: {} }));
  node = await startServer(answerAsNode);
  backup = await startServer(answerAsNode);
  vi.stubEnv("ETHEREUM_HTTP_RPC_URL", node.origin);
  vi.stubEnv("ETHEREUM_ALCHEMY_HTTP_URL", backup.origin);
  vi.stubEnv(
    "ETHEREUM_HTTP_RPC_HEADERS",
    JSON.stringify({ "X-Api-Key": KEY, "X-Short": SHORT }),
  );
  // Imported after the stubs: the environment is read at import.
  client = await import("../src/network-client/client/index.js");
  client.initClient();
  warningsAtStart = [...seam.warnings];
});
afterEach(() => {
  for (const server of [elsewhere, node, backup]) {
    server.requests.splice(0);
  }
});
afterAll(async () => {
  await Promise.all([elsewhere, node, backup].map((server) => server.close()));
  vi.unstubAllEnvs();
});

const sentHeaders = (server: Server) =>
  server.requests.map((headers) => [headers["x-api-key"], headers["x-short"]]);

describe("ETHEREUM_HTTP_RPC_HEADERS", () => {
  // Catches a client of the endpoint sending no headers, or the backup
  // endpoint receiving them.
  it("every request of the shared client carries the headers, and no request of the backup client does", async () => {
    const shared = client.getPublicHttpClient();
    await shared.getBlockNumber({ cacheTime: 0 });
    await shared.getChainId();
    await client.getPublicHttpBackupClient()?.getBlockNumber({ cacheTime: 0 });

    expect(sentHeaders(node)).toEqual([
      [KEY, SHORT],
      [KEY, SHORT],
    ]);
    expect(sentHeaders(backup)).toEqual([[undefined, undefined]]);
  });

  // Catches a redirect followed with the headers to wherever it points.
  it("a redirect to another origin fails the request, and that origin gets no request", async () => {
    const error: unknown = await client
      .getPublicHttpClient()
      .request({ method: "test_redirect" } as never, { retryCount: 0 })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpRequestError);
    expect(node.requests).toHaveLength(1);
    expect(elsewhere.requests).toEqual([]);
  });

  // Catches a key echoed by the node reaching a log through the error.
  it("a failed request's error keeps no response headers and no header value", async () => {
    const error: unknown = await client
      .getPublicHttpClient()
      .request({ method: "test_refuse" } as never, { retryCount: 0 })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpRequestError);
    expect((error as HttpRequestError).headers).toBeUndefined();
    const inspected = inspect(error, { depth: Infinity });
    expect(inspected).not.toContain(KEY);
    expect(inspected).toContain("refused for key <redacted>");
  });

  // Catches a short value, or an escaped or encoded echo of one, left in a log line.
  it("describeError and summarizeError redact a 6-character value echoed raw, JSON-escaped and URL-encoded", () => {
    const echoes = [
      SHORT,
      JSON.stringify(SHORT).slice(1, -1),
      encodeURIComponent(SHORT),
    ];
    const error = new RpcRequestError({
      body: { method: "eth_blockNumber" },
      error: { code: -32000, message: `echoes ${echoes.join(" ; ")}` },
      url: node.origin,
    });

    for (const line of [describeError(error), summarizeError(error)]) {
      expect(line).toContain("echoes <redacted> ; <redacted> ; <redacted>");
    }
  });

  // Catches headers, a key among them, sent in clear text without a word.
  it("headers for an http URL give one warning at start, naming no value", () => {
    const lines = warningsAtStart.filter((line) =>
      line.includes("ETHEREUM_HTTP_RPC_HEADERS"),
    );

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(KEY);
    expect(lines[0]).not.toContain(node.origin);
  });

  // Catches a setting that overrides what fetch or the client must set, that
  // fetch would send other than as given, or a refusal that echoes the value.
  const SECRET = "s3cr3t-v4lue";
  it.each([
    // JSON.parse's own message would quote it.
    ["a bare value, not JSON", SECRET],
    ["a HOST header", JSON.stringify({ HOST: SECRET })],
    ["a Content-Type header", JSON.stringify({ "Content-Type": SECRET })],
    [
      "two names that differ only by case",
      JSON.stringify({ "x-api-key": SECRET, "X-Api-Key": SECRET }),
    ],
    ["a __proto__ name", `{"__proto__": "${SECRET}"}`],
    [
      "a value with a leading space",
      JSON.stringify({ "X-Api-Key": ` ${SECRET}` }),
    ],
    [
      "more than 8 headers",
      JSON.stringify(
        Object.fromEntries(
          Array.from({ length: 9 }, (_, i) => [`x-h${i}`, SECRET]),
        ),
      ),
    ],
  ])("%s is refused without echoing a value", (_case, raw) => {
    const refusal = (() => {
      try {
        parseRpcHeaders(raw);
      } catch (error: unknown) {
        return error;
      }
      return undefined;
    })();

    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toMatch(
      /^ETHEREUM_HTTP_RPC_HEADERS is refused: /,
    );
    expect(inspect(refusal, { depth: Infinity })).not.toContain(SECRET);
  });
});
