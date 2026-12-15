import {
  type AbiEvent,
  type AbiParameter,
  type Address,
  type Hex,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  hexToBigInt,
  multicall3Abi,
  pad,
  toHex,
} from "viem";

/** A log as a node sends it in an `eth_getLogs` answer. */
export type RawLog = {
  address: Hex;
  topics: Hex[];
  data: Hex;
  blockNumber: Hex;
  blockHash: Hex;
  logIndex: Hex;
  transactionHash: Hex;
  transactionIndex: Hex;
  removed: boolean;
};

export type RpcCall = { method: string; params: unknown[] };

/** A JSON-RPC result or error, or an HTTP status with any JSON body. */
export type Reply =
  | { result: unknown }
  | { error: { code: number; message: string } }
  | { status: number; body?: unknown };

type LogFilter = {
  address?: Hex | Hex[];
  topics?: (Hex | Hex[] | null)[];
  fromBlock: Hex;
  toBlock: Hex;
};

const asList = <T>(value: T | T[] | undefined | null): T[] | undefined =>
  value === undefined || value === null
    ? undefined
    : Array.isArray(value)
      ? value
      : [value];

/** The time of block 0, in seconds; each block is 12 s later. */
const BLOCK_ZERO_SECONDS = 1_700_000_000n;

/** The block hash `rawLog` gives a block, so a test can name it. */
export const blockHashOf = (blockNumber: bigint) =>
  pad(toHex(blockNumber), { size: 32 });

/**
 * An L1 node for viem's HTTP transport, as a `fetch` stub. `eth_getLogs`
 * answers the logs of `logs` that a node's filter keeps (any of the
 * addresses, any of the first topics, the block range), in the order given;
 * `eth_getBlockByHash` answers a time from a block hash made by `blockHashOf`;
 * `eth_getBlockByNumber` answers `finalized` for any tag; `eth_call` asks
 * `call`. `script` may answer any call first. Every call is recorded in
 * `calls`.
 */
export const createFakeL1Node = ({
  url,
  call = () => undefined,
}: {
  url: string;
  call?: (to: Hex, data: Hex, block: unknown) => Hex | undefined;
}) => {
  const logs: RawLog[] = [];
  const calls: RpcCall[] = [];
  let script: (call: RpcCall) => Reply | undefined = () => undefined;
  let finalized = 0n;

  const getLogs = (filter: LogFilter): RawLog[] => {
    const addresses = asList(filter.address)?.map((a) => a.toLowerCase());
    const topics = asList(filter.topics?.[0])?.map((t) => t.toLowerCase());
    const [from, to] = [
      hexToBigInt(filter.fromBlock),
      hexToBigInt(filter.toBlock),
    ];
    return logs.filter((log) => {
      const block = hexToBigInt(log.blockNumber);
      return (
        block >= from &&
        block <= to &&
        (addresses === undefined ||
          addresses.includes(log.address.toLowerCase())) &&
        (topics === undefined || topics.includes(log.topics[0].toLowerCase()))
      );
    });
  };

  const standardReply = ({ method, params }: RpcCall): Reply => {
    switch (method) {
      case "eth_getLogs":
        return { result: getLogs(params[0] as LogFilter) };
      case "eth_getBlockByHash":
        return {
          result: {
            timestamp: toHex(
              BLOCK_ZERO_SECONDS + hexToBigInt(params[0] as Hex) * 12n,
            ),
          },
        };
      case "eth_getBlockByNumber":
        return {
          result: {
            number: toHex(finalized),
            hash: blockHashOf(finalized),
            timestamp: toHex(BLOCK_ZERO_SECONDS + finalized * 12n),
          },
        };
      case "eth_call": {
        const { to, data } = params[0] as { to: Hex; data: Hex };
        const result = call(to, data, params[1]);
        return result === undefined
          ? { error: { code: 3, message: "execution reverted" } }
          : { result };
      }
      default:
        return { error: { code: -32601, message: `no ${method} here` } };
    }
  };

  const fetchStub = (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ) => {
    const target = input instanceof Request ? input.url : String(input);
    if (target !== url) {
      return Promise.reject(new Error(`not the L1 node: ${target}`));
    }
    const body = JSON.parse(String(init?.body)) as RpcCall & { id: number };
    calls.push({ method: body.method, params: body.params });
    const reply = script(body) ?? standardReply(body);
    if ("status" in reply) {
      return Promise.resolve(
        new Response(JSON.stringify(reply.body ?? {}), {
          status: reply.status,
        }),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, ...reply }), {
        headers: { "content-type": "application/json" },
      }),
    );
  };

  return {
    logs,
    calls,
    fetch: fetchStub,
    setScript: (next: (call: RpcCall) => Reply | undefined) => {
      script = next;
    },
    setFinalized: (blockNumber: bigint) => {
      finalized = blockNumber;
    },
    callsOf: (method: string) => calls.filter((c) => c.method === method),
  };
};

export type FakeL1Node = ReturnType<typeof createFakeL1Node>;

/**
 * Multicall3's answer to the aggregate3 call `data`, each inner call answered
 * by `inner` (undefined fails it), with the inner calls as decoded.
 */
export const answerAggregate3 = (
  data: Hex,
  inner: (target: Address, callData: Hex) => Hex | undefined,
) => {
  const { args } = decodeFunctionData({ abi: multicall3Abi, data });
  const calls = (args?.[0] ?? []) as readonly {
    target: Address;
    callData: Hex;
  }[];
  return {
    calls,
    result: encodeFunctionResult({
      abi: multicall3Abi,
      functionName: "aggregate3",
      // Wrapped: viem reads a bare list as one value per output.
      result: [
        calls.map(({ target, callData }) => {
          const returnData = inner(target, callData);
          return {
            success: returnData !== undefined,
            returnData: returnData ?? "0x",
          };
        }),
      ] as never,
    }),
  };
};

const sampleValue = (param: AbiParameter, seed: number): unknown => {
  const { type } = param;
  if (type.endsWith("[]")) {
    return [sampleValue({ ...param, type: type.slice(0, -2) }, seed)];
  }
  if (type === "tuple" && "components" in param) {
    return Object.fromEntries(
      param.components.map((component, i) => [
        component.name ?? String(i),
        sampleValue(component, seed + i),
      ]),
    );
  }
  if (type === "address") {
    return pad(toHex(0xa000 + seed), { size: 20 });
  }
  if (type === "bool") {
    return seed % 2 === 0;
  }
  if (type === "string") {
    return `value ${seed}`;
  }
  if (type === "bytes") {
    return toHex(`bytes ${seed}`);
  }
  if (type.startsWith("bytes")) {
    return pad(toHex(seed + 1), { size: Number(type.slice(5)) });
  }
  if (type.startsWith("uint") || type.startsWith("int")) {
    return BigInt(seed + 7);
  }
  throw new Error(`no sample for ${type}`);
};

/**
 * A log of `event` at `address`, with sample arguments derived from `seed`,
 * encoded as the contract would emit it.
 */
export const encodedLog = ({
  event,
  address,
  blockNumber,
  logIndex,
  seed = logIndex,
}: {
  event: AbiEvent;
  address: Address;
  blockNumber: bigint;
  logIndex: number;
  seed?: number;
}): RawLog => {
  const args = Object.fromEntries(
    event.inputs.map((input, i) => [
      input.name ?? String(i),
      sampleValue(input, seed + i),
    ]),
  );
  const nonIndexed = event.inputs.filter((input) => !input.indexed);
  return {
    address,
    topics: encodeEventTopics({
      abi: [event],
      eventName: event.name,
      args,
    } as Parameters<typeof encodeEventTopics>[0]) as Hex[],
    data: encodeAbiParameters(
      nonIndexed,
      nonIndexed.map((input, i) => args[input.name ?? String(i)]),
    ),
    blockNumber: toHex(blockNumber),
    blockHash: blockHashOf(blockNumber),
    logIndex: toHex(logIndex),
    transactionHash: pad(toHex(1_000_000 + logIndex), { size: 32 }),
    transactionIndex: toHex(logIndex % 7),
    removed: false,
  };
};

/**
 * A recorded log (viem's output) as the node sent it, moved to `blockNumber`.
 * The fixture format checks that its fields are hex.
 */
export const rawRecordedLog = (
  log: {
    address: string;
    data: string;
    topics: string[];
    transactionHash: string;
    transactionIndex: number;
  },
  blockNumber: bigint,
  logIndex: number,
): RawLog => ({
  address: log.address as Hex,
  topics: log.topics as Hex[],
  data: log.data as Hex,
  blockNumber: toHex(blockNumber),
  blockHash: blockHashOf(blockNumber),
  logIndex: toHex(logIndex),
  transactionHash: log.transactionHash as Hex,
  transactionIndex: toHex(log.transactionIndex),
  removed: false,
});
