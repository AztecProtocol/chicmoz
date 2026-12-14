import { QueryClient } from "@tanstack/react-query";
import { AxiosError, type AxiosAdapter, type AxiosResponse } from "axios";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BlockAPI } from "./block";
import { CheckpointAPI } from "./checkpoint";
import client from "./client";
import { ContractL2API } from "./contract";
import { DroppedTxAPI } from "./dropped-tx";
import { EpochAPI } from "./epoch";
import { GovernanceAPI } from "./governance";
import { L1L2ValidatorAPI } from "./l1-l2-validator";
import { TxAPI } from "./tx";
import { TxEffectsAPI } from "./tx-effect";

vi.mock("~/service/constants", () => ({
  API_URL: "https://api.test/key",
  aztecExplorer: {
    getL2BlockByHash: "/l2/blocks/",
    getL2BlockByHeight: "/l2/blocks/",
    getL2Checkpoint: (n: string) => `/l2/checkpoints/${n}`,
    getL2ContractClassByIdAndVersion: (id: string, version: string) =>
      `/l2/contract-classes/${id}/versions/${version}`,
    getL2ContractInstance: (address: string) =>
      `/l2/contract-instances/${address}`,
    getL2DroppedTxByHash: (hash: string) => `/l2/dropped-txs/${hash}`,
    getL2Epoch: (n: string) => `/l2/epochs/${n}`,
    getL2PendingTxsByHash: (hash: string) => `/l2/txs/${hash}`,
    getL2TxEffectByHash: (hash: string) => `/l2/tx-effects/${hash}`,
    getL1L2Validator: (address: string) => `/l1/l2-validators/${address}`,
    getGovernanceProposal: (id: string) => `/l1/governance/proposals/${id}`,
  },
}));

const TX = `0x${"cd".repeat(32)}`;

// A custom adapter must reject on its own: axios applies validateStatus only in its built-in adapters.
const answer =
  (status: number, data: unknown): AxiosAdapter =>
  (config) => {
    const response: AxiosResponse = {
      data,
      status,
      statusText: "",
      headers: {},
      config,
    };
    return status < 400
      ? Promise.resolve(response)
      : Promise.reject(
          new AxiosError(
            `Request failed with status code ${status}`,
            AxiosError.ERR_BAD_REQUEST,
            config,
            {},
            response,
          ),
        );
  };

const { adapter } = client.defaults;
afterEach(() => {
  client.defaults.adapter = adapter;
});

describe.each([
  {
    name: "DroppedTxAPI.getDroppedTxByHash",
    lookup: DroppedTxAPI.getDroppedTxByHash,
    row: { txHash: TX, createdAsPendingAt: 1, droppedAt: 2 },
  },
  {
    name: "TxAPI.getPendingTxsByHash",
    lookup: TxAPI.getPendingTxsByHash,
    row: { txHash: TX, feePayer: `0x${"0e".repeat(32)}`, birthTimestamp: 1 },
  },
])("$name", ({ name, lookup, row }) => {
  it("answers null once the tx has no row, so a refetch clears the row it found before", async () => {
    const queryClient = new QueryClient();
    const query = {
      queryKey: [name, TX],
      queryFn: (): Promise<unknown> => lookup(TX),
      retry: false,
    };
    client.defaults.adapter = answer(200, row);
    await queryClient.fetchQuery(query);

    client.defaults.adapter = answer(404, "not found");
    await queryClient.refetchQueries({ queryKey: query.queryKey });

    expect(queryClient.getQueryData(query.queryKey)).toBeNull();
  });

  it("still fails on any other error", async () => {
    client.defaults.adapter = answer(500, "boom");

    await expect(lookup(TX)).rejects.toMatchObject({ status: 500 });
  });
});

// A 404 resolves, so react-query neither retries it nor keeps what an earlier
// fetch of the same key found; any other failure still rejects and retries.
describe.each([
  {
    name: "BlockAPI.getBlockByHash",
    lookup: () => BlockAPI.getBlockByHash(TX),
  },
  {
    name: "BlockAPI.getBlockByHeight",
    lookup: () => BlockAPI.getBlockByHeight("7"),
  },
  {
    name: "CheckpointAPI.getCheckpoint",
    lookup: () => CheckpointAPI.getCheckpoint("7"),
  },
  {
    name: "ContractL2API.getContractClass",
    lookup: () => ContractL2API.getContractClass({ classId: TX, version: "1" }),
  },
  {
    name: "ContractL2API.getContractInstance",
    lookup: () => ContractL2API.getContractInstance(TX),
  },
  {
    name: "DroppedTxAPI.getDroppedTxByHash",
    lookup: () => DroppedTxAPI.getDroppedTxByHash(TX),
  },
  { name: "EpochAPI.getEpoch", lookup: () => EpochAPI.getEpoch("7") },
  {
    name: "GovernanceAPI.getProposal",
    lookup: () => GovernanceAPI.getProposal("7"),
  },
  {
    name: "L1L2ValidatorAPI.getValidatorByAddress",
    lookup: () => L1L2ValidatorAPI.getValidatorByAddress(TX),
  },
  {
    name: "TxAPI.getPendingTxsByHash",
    lookup: () => TxAPI.getPendingTxsByHash(TX),
  },
  {
    name: "TxEffectsAPI.getTxEffectByHash",
    lookup: () => TxEffectsAPI.getTxEffectByHash(TX),
  },
])("$name", ({ lookup }) => {
  it("answers null for a 404 and rejects any other failure", async () => {
    client.defaults.adapter = answer(404, "not found");
    const missing = await lookup();
    client.defaults.adapter = answer(503, "unavailable");

    expect(missing).toBeNull();
    await expect(lookup()).rejects.toMatchObject({ status: 503 });
  });
});
