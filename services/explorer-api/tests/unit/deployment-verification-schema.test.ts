import { PublicKeys } from "@aztec-labs/aztec.js/keys";
import { describe, expect, it } from "vitest";
import { postVerifiedContractInstanceSchema } from "../../src/svcs/http-server/routes/paths_and_validation.js";

const HASH = `0x${"ab".repeat(32)}`;
const MODULUS =
  "30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001";
const FIELDS = [1, 2, 3, 4, 5, 6, 7].map((n) =>
  n.toString(16).padStart(64, "0"),
);
const HEX = FIELDS.join("");

const accepts = (publicKeysString: string) =>
  postVerifiedContractInstanceSchema.safeParse({
    params: { address: HASH },
    query: {},
    body: {
      verifiedDeploymentArguments: {
        salt: HASH,
        deployer: HASH,
        publicKeysString,
        constructorArgs: [],
      },
    },
  }).success;

const sdkReads = (publicKeysString: string) => {
  try {
    PublicKeys.fromString(publicKeysString);
    return true;
  } catch {
    return false;
  }
};

describe("deployment verification's public keys string", () => {
  it.each([
    ["seven fields", `0x${HEX}`, true],
    ["seven fields without 0x", HEX, true],
    ["the stored form's eight words", `0x${HEX}${"f".repeat(64)}`, true],
    ["seven fields followed by text that is not hex", `0x${HEX}zz`, true],
    ["a field at the modulus", `0x${HEX.slice(0, 384)}${MODULUS}`, false],
    ["fewer than seven fields", "0x1234", false],
    [
      "a character that is not hex, at full length",
      `0x${HEX.slice(0, 200)}z${HEX.slice(201)}`,
      false,
    ],
    ["an upper-case 0X", `0X${HEX}`, false],
  ])("decides %s as the SDK reads it", (_, value, readable) => {
    expect([accepts(value), sdkReads(value)]).toEqual([readable, readable]);
  });

  it("accepts an empty string, which is refused later, as before", () => {
    expect(accepts("")).toBe(true);
  });
});
