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
  publishKeyedMessage: () => Promise.resolve(),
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

// The header values: a key; a token with a space and characters that JSON and
// URLs escape; and a value too short to redact, a word error text holds.
const KEY = "hk-7d41c9e2b8a05f36";
const TOKEN = 'Bearer 9f3c"2b\\d17e6a';
const SHORT = "invalid";
const WITH_URL = "key=tenant-1234;issuer=https://issuer.example";
const HEADERS = {
  "X-Api-Key": KEY,
  "X-Token": TOKEN,
  "X-Short": SHORT,
  "X-Issuer": WITH_URL,
};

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
  vi.stubEnv("ETHEREUM_HTTP_RPC_HEADERS", JSON.stringify(HEADERS));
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

/**
 * The client module imported afresh with ETHEREUM_HTTP_RPC_HEADERS set to
 * `headers`, or unset, and initialized; the next import reads the usual ones.
 */
const freshClient = async (headers: string | undefined) => {
  vi.stubEnv("ETHEREUM_HTTP_RPC_HEADERS", headers);
  vi.resetModules();
  try {
    const fresh = await import("../src/network-client/client/index.js");
    fresh.initClient();
    return fresh;
  } finally {
    vi.stubEnv("ETHEREUM_HTTP_RPC_HEADERS", JSON.stringify(HEADERS));
    vi.resetModules();
  }
};

const sentHeaders = (server: Server) =>
  server.requests.map((headers) => [
    headers["x-api-key"],
    headers["x-token"],
    headers["x-short"],
  ]);

describe("ETHEREUM_HTTP_RPC_HEADERS", () => {
  // Catches a client of the endpoint sending no headers, or the backup
  // endpoint receiving them.
  it("every request of the shared client carries the headers, and no request of the backup client does", async () => {
    const shared = client.getPublicHttpClient();
    await shared.getBlockNumber({ cacheTime: 0 });
    await shared.getChainId();
    await client.getPublicHttpBackupClient()?.getBlockNumber({ cacheTime: 0 });

    expect(sentHeaders(node)).toEqual([
      [KEY, TOKEN, SHORT],
      [KEY, TOKEN, SHORT],
    ]);
    expect(sentHeaders(backup)).toEqual([[undefined, undefined, undefined]]);
  });

  // Catches a redirect followed, with the headers when there are any, to
  // wherever it points.
  it.each([
    {
      name: "shared client, with the headers",
      origin: () => node,
      get: () => Promise.resolve(client.getPublicHttpClient()),
    },
    {
      name: "shared client, without headers",
      origin: () => node,
      get: async () => (await freshClient(undefined)).getPublicHttpClient(),
    },
    {
      name: "backup client",
      origin: () => backup,
      get: () => Promise.resolve(client.getPublicHttpBackupClient()!),
    },
  ])(
    "a redirect to another origin fails a request of the $name, and that origin gets no request",
    async ({ origin, get }) => {
      const error: unknown = await (
        await get()
      )
        .request({ method: "test_redirect" } as never, { retryCount: 0 })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(HttpRequestError);
      expect(origin().requests).toHaveLength(1);
      expect(elsewhere.requests).toEqual([]);
    },
  );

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

  // Catches a form in which a node may echo the value that is not redacted,
  // a value cut at the URL it holds, or a URL left with its tail after a value.
  it.each([
    ["whole", TOKEN, "<redacted>"],
    ["JSON-escaped", 'Bearer 9f3c\\"2b\\\\d17e6a', "<redacted>"],
    ["URL-encoded", "Bearer%209f3c%222b%5Cd17e6a", "<redacted>"],
    ["form-encoded", "Bearer+9f3c%222b%5Cd17e6a", "<redacted>"],
    ["as its part after the space", '9f3c"2b\\d17e6a', "<redacted>"],
    ["whole, holding a URL", WITH_URL, "<redacted>"],
    [
      "in a URL's query, before a short parameter",
      `https://node.example/rpc?key=${KEY}&x=1`,
      "<url>",
    ],
  ])(
    "describeError and summarizeError redact a header value echoed %s",
    (_form, echo, replacement) => {
      const error = new RpcRequestError({
        body: { method: "eth_blockNumber" },
        // Spaces around it: a URL runs to the next space or quote.
        error: { code: -32000, message: `echo ${echo} end` },
        url: node.origin,
      });

      for (const line of [describeError(error), summarizeError(error)]) {
        expect(line).toContain(`echo ${replacement} end`);
      }
    },
  );

  // Catches a short value redacted inside error text the service reads (a
  // pre-deploy read is told apart by "Missing or invalid parameters"), one
  // left unredacted without a word, or a warning that prints a header name,
  // which redaction does not cover and which can hold another header's value.
  it("a value under 9 characters leaves error text intact, and a start warning counts such values without a name or value", async () => {
    const text = "Missing or invalid parameters";
    const shortValueWarnings = (lines: string[]) =>
      lines.filter((line) => line.includes("not redacted from logs"));

    expect(describeError(new Error(text))).toContain(text);
    expect(shortValueWarnings(warningsAtStart)).toEqual([
      "ETHEREUM_HTTP_RPC_HEADERS: 1 header value is under 9 characters and not redacted from logs",
    ]);

    const collision = {
      "X-Api-Key": "tenant-1234",
      "X-tenant-1234": "1",
      "X-Region": "eu",
    };
    seam.warnings.splice(0);
    await freshClient(JSON.stringify(collision));

    const warnings = shortValueWarnings(seam.warnings);
    expect(warnings).toEqual([
      "ETHEREUM_HTTP_RPC_HEADERS: 2 header values are under 9 characters and not redacted from logs",
    ]);
    for (const name of [...Object.keys(collision), ...Object.keys(HEADERS)]) {
      expect(warnings[0]).not.toContain(name);
    }
    expect(warnings[0]).not.toContain("tenant-1234");
  });

  // Catches headers, a key among them, sent in clear text without a word.
  it("headers for an http URL give one warning at start, naming no value", () => {
    const lines = warningsAtStart.filter((line) =>
      line.includes("not an https URL"),
    );

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(KEY);
    expect(lines[0]).not.toContain(node.origin);
  });

  // Catches a value printed in the configuration the service logs at start.
  it("the start-up configuration shows the setting as configured, without a value", async () => {
    const { ethereumNetworkClientService } = await import(
      "../src/svcs/network-client/index.js"
    );
    const config = ethereumNetworkClientService.getConfigStr();

    expect(config).toContain(
      "ETHEREUM_HTTP_RPC_HEADERS:  configured (redacted)",
    );
    for (const value of [KEY, TOKEN, SHORT]) {
      expect(config).not.toContain(value);
    }
  });

  // Catches `{}` turning on the redirect rule and the warnings with no header to send.
  it("an empty object counts as unset", () => {
    expect(parseRpcHeaders("{}")).toBeUndefined();
  });

  // Catches a header that fetch would refuse, replace or drop, one the client
  // sets, a value fetch would send other than as given, or a refusal that
  // echoes the value.
  const SECRET = "s3cr3t-v4lue";
  it.each([
    // JSON.parse's own message would quote it.
    ["a bare value, not JSON", SECRET],
    ["a HOST header", JSON.stringify({ HOST: SECRET })],
    ["a Content-Type header", JSON.stringify({ "Content-Type": SECRET })],
    ["an Expect header", JSON.stringify({ Expect: SECRET })],
    ["an Upgrade header", JSON.stringify({ Upgrade: SECRET })],
    ["a Keep-Alive header", JSON.stringify({ "Keep-Alive": SECRET })],
    ["a Sec-Fetch-Mode header", JSON.stringify({ "Sec-Fetch-Mode": SECRET })],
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
