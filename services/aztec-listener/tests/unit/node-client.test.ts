import {
  type IncomingMessage,
  type ServerResponse,
  createServer,
} from "node:http";
import { type AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { inspect } from "node:util";
import {
  overwriteLoggingStream,
  setLogLevel,
} from "@aztec-labs/foundation/log";
import { BSON } from "bson";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  onL2RpcNodeAlive,
  onL2RpcNodeInfo,
} from "../../src/events/emitted/index.js";
import { boundedElectionReaders } from "../../src/svcs/poller/network-client/election-probe.js";
import { callNodeFunction } from "../../src/svcs/poller/network-client/index.js";
import { nodeClient } from "../../src/svcs/poller/network-client/pool.js";
import { readLatestRollupVersion } from "../../src/svcs/poller/network-client/rollup-version.js";

const logger = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}));
// What the listener hands Kafka, as the message bus serializes it.
const sent = vi.hoisted(() => [] as { topic: string; bytes: Uint8Array }[]);
const KEYED = vi.hoisted(() => [
  {
    kind: "userinfo",
    url: "http://operator-key789secret:pw-key789secret@rpc.example:8080/",
    origin: "http://rpc.example:8080",
  },
  {
    kind: "a key in the path",
    url: "http://rpc.example:8081/v1/key789secret",
    origin: "http://rpc.example:8081",
  },
  {
    kind: "a key in the query",
    url: "http://rpc.example:8082/?apikey=key789secret",
    origin: "http://rpc.example:8082",
  },
]);
vi.mock("../../src/logger.js", () => ({ logger }));
vi.mock("@chicmoz-pkg/message-bus", async () => {
  const { BSON: bson } = await import("bson");
  const publish = (topic: string, payload: unknown) => {
    sent.push({ topic, bytes: bson.serialize({ data: payload }) });
    return Promise.resolve();
  };
  return {
    publishMessage: publish,
    publishKeyedMessage: (topic: string, _key: string, payload: unknown) =>
      publish(topic, payload),
    generateSvc: vi.fn(),
    startSubscribe: vi.fn(),
  };
});
vi.mock("../../src/svcs/database/index.js", () => ({ txsController: {} }));
vi.mock("../../src/environment.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/environment.js")>()),
  AZTEC_RPC_URLS: [
    { name: "gateway", url: "http://gateway:8080" },
    ...KEYED.map(({ kind, url }) => ({ name: kind, url })),
  ],
}));

const KEYS = /key123secret|key456secret|key789secret/;
const sdkOutput: string[] = [];

beforeAll(() => {
  // Vitest runs the SDK's logger silent.
  overwriteLoggingStream(
    new Writable({
      write(chunk, _encoding, done) {
        sdkOutput.push(String(chunk));
        done();
      },
    }),
  );
  setLogLevel("info");
});

beforeEach(() => {
  vi.clearAllMocks();
  sdkOutput.length = 0;
  sent.length = 0;
});

/** The messages published to `eventType`'s topic, and their bytes as text. */
const published = (eventType: string) => {
  const frames = sent.filter(({ topic }) => topic.endsWith(`__${eventType}`));
  return {
    events: frames.map(
      ({ bytes }) => (BSON.deserialize(bytes) as { data: unknown }).data,
    ),
    bytes: frames.map(({ bytes }) => Buffer.from(bytes).toString()).join(""),
  };
};

type NodeErrorEvent = {
  nodeError: { message: string; rpcUrl: string };
};

/** A keyed node at a local server that answers each request with `answer`. */
const keyedNode = async (
  answer: (req: IncomingMessage, res: ServerResponse) => void,
) => {
  const server = createServer(answer);
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${port}/v1/key123secret?apikey=key456secret`;
  return {
    node: { name: "keyed", url, instance: nodeClient(url) },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};

const ours = () =>
  [logger.info, logger.warn, logger.error]
    .flatMap((log) => log.mock.calls.map(([message]) => String(message)))
    .join("\n");

describe("node client", () => {
  it("redacts the node's URL in a transport failure's error, the SDK's log and the listener's", async () => {
    const { node, close } = await keyedNode((req) => req.socket.destroy());
    let failure: unknown;
    try {
      failure = await callNodeFunction("getNodeInfo", [], node).catch(
        (e: unknown) => e,
      );
      expect(await readLatestRollupVersion([node], 10_000)).toBeUndefined();
    } finally {
      await close();
    }

    const thrown = inspect(failure, { depth: Infinity });
    expect(thrown).toContain(
      "Error fetching from host <url>: [TypeError: fetch failed]",
    );
    expect(ours()).toContain(
      "Node keyed reported no rollup version: Error fetching from host <url>",
    );
    expect(sdkOutput.join("")).toContain(
      "Failed to fetch from the remote server",
    );
    expect(thrown + ours() + sdkOutput.join("")).not.toMatch(KEYS);
  });

  it("still marks a node offline on an answer naming Service Unavailable, the URL redacted in its error event", async () => {
    const { node, close } = await keyedNode((_req, res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Service Unavailable" } }));
    });
    try {
      await expect(callNodeFunction("getNodeInfo", [], node)).rejects.toThrow(
        "Service Unavailable",
      );
    } finally {
      await close();
    }

    const { events, bytes } = published("L2_RPC_NODE_ERROR_EVENT");
    expect(events).toHaveLength(1);
    const { nodeError } = events[0] as NodeErrorEvent;
    expect(nodeError.message).toBe(
      "Error 503 from server <url>: Service Unavailable",
    );
    expect(nodeError.rpcUrl).toBe(new URL(node.url).origin);
    expect(bytes + ours() + sdkOutput.join("")).not.toMatch(KEYS);
  });

  it("redacts and bounds a node's own JSON-RPC error in the offline warning, still naming the node", async () => {
    const { node, close } = await keyedNode((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([
          {
            jsonrpc: "2.0",
            id: 0,
            error: {
              code: -32000,
              message: `Service Unavailable behind http://127.0.0.1${req.url} ${"x".repeat(300_000)}`,
            },
          },
        ]),
      );
    });
    try {
      // Named like the pool's configured host, which redaction would blank.
      await expect(
        callNodeFunction("getNodeInfo", [], { ...node, name: "gateway" }),
      ).rejects.toThrow("Service Unavailable");
    } finally {
      await close();
    }

    const warning = logger.warn.mock.calls
      .map(([message]) => String(message))
      .find((message) => message.includes("failed to call"));
    expect(warning).toContain("Node gateway failed to call getNodeInfo");
    expect(warning).toContain('Cause: {"code":-32000,"message":"Service');
    expect(warning).toMatch(/…\[cut\] marking it as offline\.$/);
    expect(warning?.length).toBeLessThan(2_200);
    expect(ours()).not.toMatch(KEYS);
  });

  it("still marks a node offline on Bad Gateway when a pool host is named gateway", async () => {
    const url = "http://gateway:8080";
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        new Response(JSON.stringify({ error: { message: "Bad Gateway" } }), {
          status: 502,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    try {
      await expect(
        callNodeFunction("getNodeInfo", [], {
          name: "gateway",
          url,
          instance: nodeClient(url),
        }),
      ).rejects.toThrow("Bad Gateway");
    } finally {
      vi.unstubAllGlobals();
    }

    const { events } = published("L2_RPC_NODE_ERROR_EVENT");
    expect(events).toHaveLength(1);
    expect((events[0] as NodeErrorEvent).nodeError.message).toBe(
      "Error 502 from server <url>: Bad Gateway",
    );
  });

  it("redacts a userinfo URL in the election probe's errors", async () => {
    const url = "http://operator:pw-key123secret@127.0.0.1:1/v1/key456secret";
    const failure = await boundedElectionReaders(10_000)({
      name: "userinfo",
      url,
      instance: nodeClient(url),
    })
      .getChainTips()
      .catch((e: unknown) => e);

    const thrown = inspect(failure, { depth: Infinity });
    expect(thrown).toContain("includes credentials: <url>");
    expect(thrown + sdkOutput.join("")).not.toMatch(KEYS);
  });

  it("fails an election probe past its deadline with the fetch's TimeoutError", async () => {
    const { node, close } = await keyedNode(() => undefined);
    let failure: unknown;
    try {
      failure = await boundedElectionReaders(50)(node)
        .getChainTips()
        .catch((e: unknown) => e);
    } finally {
      await close();
    }

    expect((failure as Error).message).toBe(
      "The operation was aborted due to timeout",
    );
    const { data } = (failure as Error).cause as { data: unknown };
    expect(data).toBeInstanceOf(DOMException);
    expect((data as DOMException).name).toBe("TimeoutError");
    expect(
      inspect(failure, { depth: Infinity }) + sdkOutput.join(""),
    ).not.toMatch(KEYS);
  });
});

describe("RPC node events", () => {
  // A gateway can answer 200 with a JSON-RPC error that echoes the request
  // target; that error never passes the node client's fetch.
  it.each(KEYED)(
    "name only the origin of a node at a URL with $kind, and none of its URL in an error the node answers",
    async ({ kind, url, origin }) => {
      vi.stubGlobal("fetch", (target: string, init: RequestInit) => {
        const { pathname, search } = new URL(target);
        const requests = JSON.parse(String(init.body)) as { id: number }[];
        const answers = requests.map(({ id }) => ({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32000,
            message: `Service Unavailable for ${pathname}${search} via 192.0.2.7`,
          },
        }));
        return Promise.resolve(
          new Response(JSON.stringify(answers), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      });
      try {
        await expect(
          callNodeFunction("getNodeInfo", [], {
            name: kind,
            url,
            instance: nodeClient(url),
          }),
        ).rejects.toThrow("Service Unavailable");
      } finally {
        vi.unstubAllGlobals();
      }

      const { events, bytes } = published("L2_RPC_NODE_ERROR_EVENT");
      expect(events).toHaveLength(1);
      expect((events[0] as NodeErrorEvent).nodeError.rpcUrl).toBe(origin);
      expect(bytes + ours()).not.toMatch(KEYS);
      expect(bytes).not.toContain("192.0.2.7");
    },
  );

  it.each(KEYED)(
    "name only the origin of a node at a URL with $kind when it answers",
    async ({ kind, url, origin }) => {
      await onL2RpcNodeInfo({
        rpcNodeName: kind,
        rpcUrl: url,
        l2NetworkId: "SANDBOX",
        rollupVersion: 1n,
        nodeVersion: "6.0.0",
        l1ChainId: 31337,
        createdAt: new Date(),
        lastSeenAt: new Date(),
      });
      onL2RpcNodeAlive(url, kind);
      await vi.waitFor(() =>
        expect(published("L2_RPC_NODE_ALIVE_EVENT").events).toHaveLength(1),
      );

      const info = published("L2_RPC_NODE_INFO_EVENT");
      const alive = published("L2_RPC_NODE_ALIVE_EVENT");
      expect(info.events).toEqual([
        { rpcNode: expect.objectContaining({ rpcUrl: origin }) as unknown },
      ]);
      expect(alive.events).toEqual([
        expect.objectContaining({ rpcNodeName: kind, rpcUrl: origin }),
      ]);
      expect(info.bytes + alive.bytes + ours()).not.toMatch(KEYS);
    },
  );
});
