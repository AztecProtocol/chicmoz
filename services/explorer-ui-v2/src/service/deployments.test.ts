import { describe, expect, it } from "vitest";
import { parseUiDeployments } from "./deployments";

describe("parseUiDeployments", () => {
  it("reads Name|url|version|status entries as their network and URL", () => {
    expect(
      parseUiDeployments(
        "Mainnet|https://aztecscan.xyz|v6|canonical,Testnet|https://testnet.aztecscan.xyz|v6|canonical",
      ),
    ).toEqual([
      { network: "MAINNET", url: "https://aztecscan.xyz" },
      { network: "TESTNET", url: "https://testnet.aztecscan.xyz" },
    ]);
  });

  it("reads Name|url entries, skips empty ones and keeps a network's first entry", () => {
    expect(parseUiDeployments(undefined)).toEqual([]);
    expect(
      parseUiDeployments(
        ",|,Testnet|, testnet | https://testnet.aztecscan.xyz ,Testnet|https://v5.testnet.aztecscan.xyz|v5|retired",
      ),
    ).toEqual([{ network: "TESTNET", url: "https://testnet.aztecscan.xyz" }]);
  });
});
