import { RegistryAbi } from "@aztec-foundation/l1-artifacts";
import { encodeFunctionData } from "viem";
import { describe, expect, it } from "vitest";
import { l1RequestsOf, summarizeL1Requests } from "./l1-requests.js";

const to = "0x00000000000000000000000000000000000000aa";

describe("L1 request count", () => {
  // Catches a batch counted as one request, or an eth_call left unnamed, which
  // would hide which reads the listener repeats.
  it("counts every call of a batch, each eth_call under its function", () => {
    const getGovernance = encodeFunctionData({
      abi: RegistryAbi,
      functionName: "getGovernance",
    });
    const records = [
      ...l1RequestsOf(
        [
          { id: 1, method: "eth_blockNumber", params: [] },
          {
            id: 2,
            method: "eth_call",
            params: [{ to, data: getGovernance }, "latest"],
          },
          {
            id: 3,
            method: "eth_call",
            params: [{ to, input: "0xdeadbeef" }, "0x1"],
          },
        ],
        undefined,
        1_000,
      ),
      ...l1RequestsOf(
        {
          id: 4,
          method: "eth_call",
          params: [{ to, data: getGovernance }, "latest"],
        },
        undefined,
        61_000,
      ),
    ];
    expect(summarizeL1Requests(records)).toEqual({
      total: 4,
      seconds: 60,
      perMinute: 4,
      byCall: [
        ["eth_call getGovernance", 2],
        ["eth_blockNumber", 1],
        ["eth_call 0xdeadbeef", 1],
      ],
    });
  });
});
