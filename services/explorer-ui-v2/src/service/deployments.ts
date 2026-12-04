/** A network's UI deployment, which the network picker links to. */
export type UiDeployment = {
  network: string;
  url: string;
};

/**
 * Parses `VITE_CHICMOZ_ALL_UI_URLS`: comma-separated `Network|URL` entries,
 * e.g. `Mainnet|https://aztecscan.xyz,Testnet|https://testnet.aztecscan.xyz`.
 * Fields after the URL, such as a legacy `|v6|canonical`, are ignored, and a
 * network listed twice keeps its first entry.
 */
export const parseUiDeployments = (raw: string | undefined): UiDeployment[] => {
  const byNetwork = new Map<string, UiDeployment>();
  for (const entry of (raw ?? "").split(",")) {
    const [name = "", url = ""] = entry.split("|").map((part) => part.trim());
    const network = name.toUpperCase();
    if (network && url && !byNetwork.has(network)) {
      byNetwork.set(network, { network, url });
    }
  }
  return [...byNetwork.values()];
};
