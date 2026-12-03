import {
  ContractFunctionExecutionError,
  ContractFunctionRevertedError,
  type PublicClient,
  createPublicClient,
  encodeErrorResult,
  getAddress,
  http,
  parseAbi,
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
import { withRedactedErrors } from "../src/network-client/client/redacting-transport.js";

const seam = vi.hoisted(() => {
  const nodeUrl = "http://l1-node.test/";
  const backupUrl = "http://l1-backup.test/";
  vi.stubEnv("L2_NETWORK_ID", "TESTNET");
  vi.stubEnv("KAFKA_NAMESPACE", undefined);
  vi.stubEnv("ETHEREUM_HTTP_RPC_URL", nodeUrl);
  vi.stubEnv("ETHEREUM_ALCHEMY_HTTP_URL", backupUrl);
  vi.stubEnv("ETHEREUM_HTTP_RPC_HEADERS", undefined);
  return {
    nodeUrl,
    backupUrl,
    /** The client each WebSocket watcher polls with. */
    watcherClients: [] as { ccipRead?: unknown }[],
  };
});

vi.mock("viem/actions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  watchContractEvent: (watcherClient: { ccipRead?: unknown }) => {
    seam.watcherClients.push(watcherClient);
    return () => undefined;
  },
}));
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
    warn: () => undefined,
    error: () => undefined,
  },
}));

const contract = getAddress("0x00000000000000000000000000000000000000aa");
const OFFCHAIN_LOOKUP_SELECTOR = "0x556f1830";
// The revert of a contract asking for an off-chain lookup. A client follows it
// only when the sender is the contract read.
const offchainLookupRevert = encodeErrorResult({
  abi: parseAbi([
    "error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)",
  ]),
  errorName: "OffchainLookup",
  args: [
    contract,
    ["https://gateway.test/{sender}/{data}.json"],
    "0x",
    "0x12345678",
    "0x",
  ],
});
/** The URL a client following the lookup fetches. */
const gatewayUrl = `https://gateway.test/${contract}/0x.json`;

/** The read's error, or undefined when it resolves. */
const readUri = (reader: PublicClient | undefined) =>
  reader
    ?.readContract({
      address: contract,
      // Without the OffchainLookup error, so viem names the revert by selector.
      abi: parseAbi(["function getURI() view returns (string)"]),
      functionName: "getURI",
    })
    .then(
      () => undefined,
      (error: unknown) => error,
    );

/** Every URL fetched, in order. */
const fetched: string[] = [];

// The L1 nodes answer every call with the revert; any other URL is refused.
const fetchStub = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => {
  const url = input instanceof Request ? input.url : String(input);
  fetched.push(url);
  if (url !== seam.nodeUrl && url !== seam.backupUrl) {
    return Promise.reject(new Error("not an L1 node"));
  }
  const { id } = JSON.parse(String(init?.body)) as { id: number };
  return Promise.resolve(
    new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: {
          code: 3,
          message: "execution reverted",
          data: offchainLookupRevert,
        },
      }),
      { headers: { "content-type": "application/json" } },
    ),
  );
};

let client: typeof import("../src/network-client/client/index.js");

beforeAll(async () => {
  vi.stubGlobal("fetch", fetchStub);
  client = await import("../src/network-client/client/index.js");
  client.initClient();
});
afterEach(() => {
  fetched.splice(0);
});
afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("off-chain lookups", () => {
  // Catches a fixture that no longer reaches the lookup, which would let the
  // reads below pass with lookups on.
  it("the same read on a client built like the backup, with lookups left on, fetches the gateway", async () => {
    await readUri(
      createPublicClient({ transport: withRedactedErrors(http(seam.nodeUrl)) }),
    );

    expect(fetched).toEqual([seam.nodeUrl, gatewayUrl]);
  });

  // Catches a contract read that follows an off-chain lookup, a fetch the
  // transport's timeout does not cover.
  it.each([
    ["HTTP", () => client.getPublicHttpClient(), seam.nodeUrl],
    ["backup HTTP", () => client.getPublicHttpBackupClient(), seam.backupUrl],
  ])(
    "a read on the %s client that reverts asking for one fails with that revert, having fetched nothing but its L1 node",
    async (_client, get, nodeUrl) => {
      const error = await readUri(get());

      expect(fetched).toEqual([nodeUrl]);
      expect(error).toBeInstanceOf(ContractFunctionExecutionError);
      const { cause } = error as ContractFunctionExecutionError;
      expect(cause).toBeInstanceOf(ContractFunctionRevertedError);
      expect((cause as ContractFunctionRevertedError).signature).toBe(
        OFFCHAIN_LOOKUP_SELECTOR,
      );
    },
  );

  // Catches a client, or the copy of the WebSocket client its watchers poll
  // with, that drops the setting.
  it("every client, and the client WebSocket watchers poll with, has them turned off", () => {
    const webSocket = client.getPublicWsClient();
    const unwatch = webSocket.watchContractEvent({
      address: contract,
      abi: parseAbi(["event Foo()"]),
      onLogs: () => undefined,
    });
    unwatch();

    expect({
      webSocket: webSocket.ccipRead,
      webSocketWatchers: seam.watcherClients.map(({ ccipRead }) => ccipRead),
      http: client.getPublicHttpClient().ccipRead,
      backupHttp: client.getPublicHttpBackupClient()?.ccipRead,
    }).toEqual({
      webSocket: false,
      webSocketWatchers: [false],
      http: false,
      backupHttp: false,
    });
  });
});
