import { CONTRACT_STANDARDS, type ContractStandard } from "@chicmoz-pkg/types";
import { describe, expect, it } from "vitest";
import {
  getVerifiedStandard,
  getVersions,
} from "../../src/utils/standard-contracts.js";

// The class ids the @aztec-foundation/aztec-standards 6.0.0 artifacts give
// with the 6.0.0 SDK.
const CLASS_IDS: Record<string, string> = {
  token: "0x2ff0939914ff64bd3f7979926dbe8cf3332bc2fee55928bf3cc9ca802568ea9f",
  dripper: "0x000a28895ddc01c312b2a660446b54667c4a3c4f4cc6142ff3463343a153a5f3",
  escrow: "0x05e91150667728fa18e80efa3c804c5f55fb2ffce9ab15b86894393f1b674b0c",
  nft: "0x2d2d5ccc8eba7d4e9573c2b8f0523539402d71455728f69ac94556cd7b7b6d13",
  multitoken:
    "0x0dcb25a79b43e0be46c46145fa99c63471b20f5c91788cc64d0a54a5f4315e48",
  vault: "0x2fb39fc96211c90d418487dada58a55ed59a0d92c46464ffafb81396b98a6714",
  vault_deployer:
    "0x2015ef9c5847104f287f60b650ed55cb2721e915d00b1c34af6a78a19febf6eb",
};

const bundled = getVersions().flatMap(({ version, contracts }) =>
  contracts.map((name) => ({ version, name }) as ContractStandard),
);

describe("the bundled standard artifacts", () => {
  it("are exactly the offered standards, in the request schema and the bundle", () => {
    expect([CONTRACT_STANDARDS, getVersions()]).toEqual([
      { "6.0.0": Object.keys(CLASS_IDS) },
      [{ version: "6.0.0", contracts: Object.keys(CLASS_IDS) }],
    ]);
  });

  it.each(bundled)(
    "$name $version passes the artifact check for its own class",
    async (standard) => {
      const { classId } = await getVerifiedStandard(standard);

      expect(classId.toString()).toBe(CLASS_IDS[standard.name]);
    },
  );
});
