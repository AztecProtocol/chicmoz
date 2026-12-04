import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const KEY = "aztecscan:notice:v5-retired";
const TITLE =
  '<strong id="retired-notice-title">Alpha V5 no longer supported</strong>';
const BODY =
  "<p>Alpha V5 rollup is no longer supported. Its blocks, transactions and contracts are no longer available on this site, nor via the API. AztecScan will continue to index and support Alpha V6 normally.</p>";

type Env = { notice?: string; version?: string; deployments?: string };

// The settings are read when constants.ts is first imported, and a dismissal
// for this page view lives in module state.
const loadNotice = async ({ notice, version, deployments }: Env) => {
  vi.resetModules();
  vi.stubEnv("VITE_L2_NETWORK_ID", "TESTNET");
  vi.stubEnv("VITE_CHICMOZ_V5_RETIRED_NOTICE", notice);
  vi.stubEnv("VITE_NETWORK_VERSION", version);
  vi.stubEnv("VITE_CHICMOZ_ALL_UI_URLS", deployments);
  const { RetiredVersionNotice } = await import("./retired-version-notice");
  const { dismissRetiredNotice, subscribeToRetiredNotice } = await import(
    "./retired-notice-dismissal"
  );
  return {
    render: () => renderToStaticMarkup(<RetiredVersionNotice />),
    dismiss: dismissRetiredNotice,
    subscribe: subscribeToRetiredNotice,
  };
};

// A stand-in for the browser's storage, or one that throws as when blocked.
const stubStorage = (stored: Map<string, string> | "blocked") => {
  const blocked = () => {
    throw new Error("storage is blocked");
  };
  vi.stubGlobal(
    "localStorage",
    stored === "blocked"
      ? { getItem: blocked, setItem: blocked }
      : {
          getItem: (key: string) => stored.get(key) ?? null,
          setItem: (key: string, value: string) => {
            stored.set(key, value);
          },
        },
  );
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("RetiredVersionNotice", () => {
  it.each([undefined, "false", "1"])(
    "stays hidden when the setting is %s",
    async (notice) => {
      stubStorage(new Map());
      const { render } = await loadNotice({ notice });
      expect(render()).toBe("");
    },
  );

  it("shows its title, body and button when the setting is true", async () => {
    stubStorage(new Map());
    const html = (await loadNotice({ notice: "true" })).render();
    expect(html).toContain(TITLE);
    expect(html).toContain(BODY);
    expect(html).toContain(
      '<button type="button" class="retired-notice-dismiss">Dismiss</button>',
    );
  });

  it("shows on its setting alone, whatever version and status the build lists", async () => {
    stubStorage(new Map());
    const { render } = await loadNotice({
      notice: "true",
      version: "v5",
      deployments: "Testnet|https://v5.example.test|v5|archived",
    });
    expect(render()).toContain(TITLE);
  });

  it("hides on Dismiss and stores the dismissal under its key", async () => {
    const stored = new Map<string, string>();
    stubStorage(stored);
    const { render, dismiss } = await loadNotice({ notice: "true" });
    expect(render()).toContain(TITLE);
    dismiss();
    expect(render()).toBe("");
    expect(stored.has(KEY)).toBe(true);
  });

  it("tells subscribers about a dismissal until they unsubscribe", async () => {
    stubStorage(new Map());
    const { dismiss, subscribe } = await loadNotice({ notice: "true" });
    const listener = vi.fn();
    const unsubscribe = subscribe(listener);
    dismiss();
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    dismiss();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("stays hidden once a dismissal is stored", async () => {
    stubStorage(new Map([[KEY, "dismissed"]]));
    const { render } = await loadNotice({ notice: "true" });
    expect(render()).toBe("");
  });

  it("shows, and hides on Dismiss, when storage throws", async () => {
    stubStorage("blocked");
    const { render, dismiss } = await loadNotice({ notice: "true" });
    expect(render()).toContain(TITLE);
    dismiss();
    expect(render()).toBe("");
  });
});
