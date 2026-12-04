/** A network's UI deployment, which the network picker links to. */
export type UiDeployment = {
  network: string;
  url: string;
};

/**
 * Parses `VITE_CHICMOZ_ALL_UI_URLS`: comma-separated `Network|URL` entries,
 * e.g. `Mainnet|https://aztecscan.xyz,Testnet|https://testnet.aztecscan.xyz`.
 * A legacy `|version|status` suffix is ignored, except that a network listed
 * twice links to its first entry whose status is `canonical` or absent, else
 * to its first entry.
 */
export const parseUiDeployments = (raw: string | undefined): UiDeployment[] => {
  const byNetwork = new Map<string, UiDeployment>();
  const canonical = new Set<string>();
  for (const entry of (raw ?? "").split(",")) {
    const [name = "", url = "", , status = ""] = entry
      .split("|")
      .map((part) => part.trim());
    const network = name.toUpperCase();
    if (!network || !url || canonical.has(network)) {
      continue;
    }
    const isCanonical = status === "" || status.toLowerCase() === "canonical";
    if (isCanonical || !byNetwork.has(network)) {
      byNetwork.set(network, { network, url });
    }
    if (isCanonical) {
      canonical.add(network);
    }
  }
  return [...byNetwork.values()];
};
