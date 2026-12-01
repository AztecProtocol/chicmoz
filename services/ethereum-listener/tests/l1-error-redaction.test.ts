import { once } from "node:events";
import { type IncomingMessage, createServer } from "node:http";
import { type AddressInfo } from "node:net";
import { inspect } from "node:util";
import { loadFixture } from "@chicmoz/test-harness";
import { type IBackOffOptions } from "exponential-backoff";
import {
  ContractFunctionExecutionError,
  HttpRequestError,
  InternalRpcError,
  InvalidInputRpcError,
  RpcRequestError,
} from "viem";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { WebSocketServer } from "ws";
import { describeError } from "../src/utils/describe-error.js";

const seam = vi.hoisted(() => {
  vi.stubEnv("L2_NETWORK_ID", "TESTNET");
  vi.stubEnv("KAFKA_NAMESPACE", undefined);
  return {
    lines: [] as string[],
    rows: [] as { addresses: unknown }[],
  };
});

// Start-up's ten attempts pause from 1 ms, not 100 ms.
vi.mock("exponential-backoff", async (importOriginal) => {
  const actual = await importOriginal<typeof import("exponential-backoff")>();
  return {
    ...actual,
    backOff: <T>(
      request: () => Promise<T>,
      options: Partial<IBackOffOptions> = {},
    ) => actual.backOff(request, { ...options, startingDelay: 1 }),
  };
});
vi.mock("@chicmoz-pkg/message-bus", () => ({
  publishMessage: () => Promise.resolve(),
  generateSvc: () => ({}),
  startSubscribe: () => Promise.resolve(),
}));
vi.mock("@chicmoz-pkg/postgres-helper", () => ({
  generateSvc: () => ({}),
  getDb: () => ({
    insert: () => ({
      values: ({ addresses }: { addresses: unknown }) => ({
        onConflictDoUpdate: () => {
          seam.rows = [{ addresses }];
          return Promise.resolve();
        },
      }),
    }),
    select: () => ({
      from: () => ({
        where: () => ({ limit: () => Promise.resolve(seam.rows) }),
      }),
    }),
  }),
}));
vi.mock("../src/logger.js", () => {
  const log = (line: string) => {
    seam.lines.push(line);
  };
  return { logger: { debug: log, info: log, warn: log, error: log } };
});

// Every secret-bearing part of the endpoints holds the marker. fetch refuses
// a URL with credentials, so only the WebSocket endpoint has userinfo.
const MARKER = "mk7c19e";
const KEY = `${MARKER}-key`;
const PATH = `${MARKER}-path/v1`;

/**
 * JSON-RPC over HTTP and WebSocket on one port that refuses every request
 * with a message echoing its host and the key, without a scheme; over HTTP,
 * eth_getBlockByHash is refused with status 404.
 */
const startNode = async () => {
  let host = "";
  const reply = (raw: string) => {
    const { id, method } = JSON.parse(raw) as { id: number; method: string };
    return {
      status: method === "eth_getBlockByHash" ? 404 : 200,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: -32000, message: `refused at ${host} for key ${KEY}` },
      }),
    };
  };
  const readBody = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString();
  };
  const server = createServer((req, res) => {
    void readBody(req).then((raw) => {
      const { status, body } = reply(raw);
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.end(body);
    });
  });
  const wss = new WebSocketServer({ server });
  wss.on("connection", (socket) => {
    socket.on("message", (data) => socket.send(reply(String(data)).body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    host,
    close: async () => {
      wss.clients.forEach((client) => client.terminate());
      wss.close();
      server.closeAllConnections();
      server.close();
      await once(server, "close");
    },
  };
};

let node: Awaited<ReturnType<typeof startNode>>;
let client: typeof import("../src/network-client/client/index.js");
let network: typeof import("../src/network-client/index.js");
let received: typeof import("../src/events/received/index.js");

beforeAll(async () => {
  node = await startNode();
  vi.stubEnv("ETHEREUM_HTTP_RPC_URL", `http://${node.host}/${PATH}?key=${KEY}`);
  vi.stubEnv(
    "ETHEREUM_WS_RPC_URL",
    `ws://${MARKER}-user:${MARKER}-pass@${node.host}/${PATH}?key=${KEY}`,
  );
  // Imported after the stubs: the environment is read at import.
  client = await import("../src/network-client/client/index.js");
  network = await import("../src/network-client/index.js");
  received = await import("../src/events/received/index.js");
  client.initClient();
});
afterEach(() => {
  seam.lines.splice(0);
});
afterAll(async () => {
  await node.close();
  vi.unstubAllEnvs();
});

const expectNoEndpoint = (error: unknown) => {
  if (!(error instanceof Error)) {
    throw new Error(`not an error: ${String(error)}`);
  }
  const inspected = inspect(error, { depth: Infinity });
  for (const text of [error.message, error.stack, inspected, ...seam.lines]) {
    expect(text).not.toContain(MARKER);
    expect(text).not.toContain(node.host);
  }
  // The node's answer reached the error.
  expect(inspected).toContain("refused at <redacted> for key <redacted>");
};

describe("L1 endpoint in errors", () => {
  // Catches an error that carries the endpoint, from viem's message or the
  // node's, to the crash report of a failed start.
  it("an error escaping start-up after its retries holds no part of the endpoint", async () => {
    const error: unknown = await network.init().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InvalidInputRpcError);
    expectNoEndpoint(error);
  });

  // Catches the same through an error viem builds above the transport, over
  // the WebSocket, escaping to the message bus.
  it("an error escaping the chain info handler holds no part of the endpoint", async () => {
    const { l1ContractAddresses } = loadFixture(
      "testnet",
      "node-info",
      "node-info",
    ).data.result;

    const error: unknown = await received
      .onChainInfo({ chainInfo: { l1ContractAddresses } } as never)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ContractFunctionExecutionError);
    expectNoEndpoint(error);
  });

  // Catches redaction that rewrites the request its caller still holds.
  it("a failed request leaves the params its caller passed unchanged", async () => {
    const params = [KEY, false];

    const error: unknown = await client
      .getPublicHttpClient()
      .request({ method: "eth_getBlockByHash", params } as never)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(HttpRequestError);
    expectNoEndpoint(error);
    expect(params).toEqual([KEY, false]);
  });

  // Catches a log line that drops why a request failed.
  it("describeError gives an HTTP failure's status and a node's JSON-RPC error code", () => {
    const body = { method: "eth_blockNumber", params: [] };
    const url = "http://127.0.0.1:1/";

    expect(
      describeError(new HttpRequestError({ body, status: 503, url })),
    ).toBe(
      "HttpRequestError: HTTP request failed. | HTTP status 503 | eth_blockNumber()",
    );
    expect(
      describeError(
        new InternalRpcError(
          new RpcRequestError({
            body,
            error: { code: -32603, message: "internal failure" },
            url,
          }),
        ),
      ),
    ).toBe(
      "InternalRpcError: An internal error was received. | JSON-RPC code -32603 | internal failure | eth_blockNumber()",
    );
  });
});
