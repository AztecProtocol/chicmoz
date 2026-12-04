import { readFileSync } from "node:fs";
import {
  FeeJuicePortalAbi,
  GovernanceAbi,
  GovernanceProposerAbi,
  RegistryAbi,
  RollupAbi,
} from "@aztec-foundation/l1-artifacts";
import { type Abi, erc20Abi, multicall3Abi, toFunctionSelector } from "viem";
import { z } from "zod";

export const l1RequestSchema = z.object({
  /** When the node's answer reached the tap, in ms since the epoch. */
  at: z.number(),
  method: z.string(),
  /** An `eth_call`'s function: its name when known, else its selector. */
  fn: z.string().optional(),
});

export type L1Request = z.infer<typeof l1RequestSchema>;

const callSchema = z.object({
  method: z.string(),
  params: z.array(z.unknown()).optional(),
});

const ethCallSchema = z.tuple([
  z.object({ data: z.string().optional(), input: z.string().optional() }),
  z.unknown(),
]);

// Every function the listener calls on L1, by selector.
const FUNCTION_NAMES = new Map<string, string>(
  (
    [
      RollupAbi,
      RegistryAbi,
      GovernanceAbi,
      GovernanceProposerAbi,
      FeeJuicePortalAbi,
      multicall3Abi,
      erc20Abi,
    ] as readonly Abi[]
  ).flatMap((abi) =>
    abi.flatMap((item) =>
      item.type === "function"
        ? [[toFunctionSelector(item), item.name] as const]
        : [],
    ),
  ),
);

const asList = (body: unknown): unknown[] =>
  Array.isArray(body) ? body : [body];

const functionOf = (params: unknown[] | undefined) => {
  const call = ethCallSchema.safeParse(params);
  const data = call.success
    ? (call.data[0].data ?? call.data[0].input)
    : undefined;
  if (data === undefined) {
    return "unknown";
  }
  const selector = data.slice(0, 10).toLowerCase();
  return FUNCTION_NAMES.get(selector) ?? selector;
};

/** One record per JSON-RPC call of an exchange, batched or not. */
export const l1RequestsOf = (
  requestBody: unknown,
  _replyBody: unknown,
  at: number,
): L1Request[] =>
  asList(requestBody).flatMap((item): L1Request[] => {
    const call = callSchema.safeParse(item);
    if (!call.success) {
      return [];
    }
    const { method, params } = call.data;
    return [
      method === "eth_call"
        ? { at, method, fn: functionOf(params) }
        : { at, method },
    ];
  });

/** The tap's records so far; a line still being written is left out. */
export const readL1Requests = (file: string): L1Request[] =>
  readFileSync(file, "utf8")
    .split("\n")
    .slice(0, -1)
    .map((line) => l1RequestSchema.parse(JSON.parse(line)));

export type L1RequestSummary = {
  total: number;
  /** From the first request to the last. */
  seconds: number;
  perMinute: number;
  /** By method, an `eth_call` by `eth_call <function>`, most first. */
  byCall: [string, number][];
};

export const summarizeL1Requests = (
  requests: L1Request[],
): L1RequestSummary => {
  const counts = new Map<string, number>();
  for (const { method, fn } of requests) {
    const key = fn === undefined ? method : `${method} ${fn}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const first = requests.reduce((min, { at }) => Math.min(min, at), Infinity);
  const last = requests.reduce((max, { at }) => Math.max(max, at), -Infinity);
  const seconds = requests.length > 1 ? (last - first) / 1000 : 0;
  return {
    total: requests.length,
    seconds: Math.round(seconds),
    perMinute: seconds > 0 ? Math.round((requests.length * 60) / seconds) : 0,
    byCall: [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)),
  };
};

export const formatL1RequestSummary = ({
  total,
  seconds,
  perMinute,
  byCall,
}: L1RequestSummary) =>
  `${total} in ${seconds} s (${perMinute}/min): ${byCall.map(([call, n]) => `${call} ${n}`).join(", ")}`;
