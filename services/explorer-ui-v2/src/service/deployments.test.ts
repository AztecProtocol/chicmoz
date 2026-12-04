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

  it("reads Name|url entries and skips empty ones", () => {
    expect(parseUiDeployments(undefined)).toEqual([]);
    expect(
      parseUiDeployments(",|,Testnet|, testnet | https://testnet.aztecscan.xyz "),
    ).toEqual([{ network: "TESTNET", url: "https://testnet.aztecscan.xyz" }]);
  });

  it("links a network listed twice to its canonical entry, else its first, in first-seen order", () => {
    expect(
      parseUiDeployments(
        [
          "Testnet|https://v5.testnet.aztecscan.xyz|v5|archived",
          "Devnet|https://v5.devnet.aztecscan.xyz|v5|archived",
          "Testnet|https://testnet.aztecscan.xyz|v6|canonical",
          "Devnet|https://v4.devnet.aztecscan.xyz|v4|live",
          "Testnet|https://v7.testnet.aztecscan.xyz|v7|canonical",
          "Mainnet|https://v5.aztecscan.xyz|v5|live",
          "Mainnet|https://aztecscan.xyz|v6|CANONICAL",
          "Sandbox|https://v5.sandbox.aztecscan.xyz|v5|archived",
          "Sandbox|https://sandbox.aztecscan.xyz",
        ].join(","),
      ),
    ).toEqual([
      { network: "TESTNET", url: "https://testnet.aztecscan.xyz" },
      { network: "DEVNET", url: "https://v5.devnet.aztecscan.xyz" },
      { network: "MAINNET", url: "https://aztecscan.xyz" },
      { network: "SANDBOX", url: "https://sandbox.aztecscan.xyz" },
    ]);
  });
});
