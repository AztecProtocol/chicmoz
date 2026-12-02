import { type PublicCallRequest } from "@chicmoz-pkg/types";
import { type ReactNode, act } from "react";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  FakeDocument,
  type FakeElement,
  click,
  findAll,
} from "~/test-support/fake-dom";

const ADDRESS = `0x${"ef".repeat(32)}`;
const requests = vi.hoisted(() => [] as string[]);

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: ReactNode }) => children,
  useParams: () => ({ address: ADDRESS }),
}));
vi.mock("~/components/layout", () => ({
  Shell: ({ children }: { children: ReactNode }) => children,
  ConsoleHead: () => null,
}));
// HashCell fits a hash to its column by measuring layout, which needs a browser.
vi.mock("~/components/common/hash-cell", () => ({
  HashCell: ({ value }: { value: string }) => value,
}));
vi.mock("~/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: ReactNode }) => children,
  TooltipContent: () => null,
  TooltipTrigger: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("~/hooks/api", () => {
  const none = () => ({ data: undefined });
  const answered = (data: unknown) => ({
    status: "success",
    data,
    isSuccess: true,
    isPending: false,
    isError: false,
    isFetching: false,
    isFetched: true,
    isPlaceholderData: false,
    error: null,
    refetch: () => Promise.resolve(),
  });
  const row = (i: number): PublicCallRequest => ({
    msgSender: `0x${"0b".repeat(32)}`,
    contractAddress: ADDRESS,
    isStaticCall: false,
    calldataHash: `0x${i.toString(16).padStart(64, "0")}`,
    callType: "revertible",
    timestamp: 1_700_000_000_000 - i,
  });
  return {
    useContractInstance: () =>
      answered({
        address: ADDRESS,
        blockHash: `0x${"ab".repeat(32)}`,
        contractClassId: `0x${"12".repeat(32)}`,
        version: 1,
        deployer: `0x${"34".repeat(32)}`,
        salt: `0x${"56".repeat(32)}`,
        initializationHash: `0x${"78".repeat(32)}`,
        immutablesHash: `0x${"9a".repeat(32)}`,
        isOrphaned: false,
      }),
    useContractInstanceBalance: none,
    useContractInstanceBalanceHistory: none,
    useContractInstanceFpcRelationships: none,
    useContractInstanceFpcTransactions: none,
    useChainInfo: none,
    useL2ToL1MsgsByContract: none,
    useL1FeeJuicePortalDepositsByAddress: none,
    usePublicCallRequests: (
      { by, address }: { by: string; address: string },
      { limit, offset }: { limit: number; offset: number },
      enabled: boolean,
    ) => {
      if (enabled) {
        requests.push(`${by}/${address}/${limit}/${offset}`);
      }
      return answered(Array.from({ length: limit }, (_, i) => row(offset + i)));
    },
    usePublicCallRequestsSummary: () =>
      answered({
        total: 45,
        staticCalls: 0,
        distinctContracts: 1,
        distinctSenders: 1,
      }),
  };
});

vi.stubGlobal("window", { event: undefined, HTMLIFrameElement: class {} });
vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
// The components read these from the env at import.
vi.stubEnv("VITE_L2_NETWORK_ID", "SANDBOX");
vi.stubEnv("VITE_API_URL", "https://api.test");
vi.stubEnv("VITE_API_KEY", "dev-api-key");
afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const { createRoot } = await import("react-dom/client");
const { ContractInstancePage } = await import("./index");

describe("ContractInstancePage's public calls tab, mounted", () => {
  it("asks for no calls on the balance tab, the first page on opening the calls tab, and the next page on next", () => {
    const container = new FakeDocument().createElement("div");
    const root = createRoot(container as unknown as Element);
    const press = (target: FakeElement | undefined) => {
      if (!target) {
        throw new Error("no such button");
      }
      act(() => {
        click(target);
      });
    };
    const buttons = () => findAll(container, (el) => el.tagName === "BUTTON");
    const callsTab = () =>
      buttons().find((el) => el.textContent.startsWith("Public calls"));

    act(() => {
      root.render(<ContractInstancePage />);
    });
    const onBalance = { requests: [...requests], tab: callsTab()?.textContent };
    press(callsTab());
    const opened = { requests: [...requests], text: container.textContent };
    press(
      buttons().find((el) => el.getAttribute("aria-label") === "next page"),
    );
    const turned = { requests: [...requests], text: container.textContent };
    act(() => {
      root.unmount();
    });

    expect(onBalance).toEqual({ requests: [], tab: "Public calls45" });
    expect(new Set(opened.requests)).toEqual(
      new Set([`contract/${ADDRESS}/20/0`]),
    );
    expect(opened.text).toContain("page 1 of 3");
    expect(new Set(turned.requests)).toEqual(
      new Set([`contract/${ADDRESS}/20/0`, `contract/${ADDRESS}/20/20`]),
    );
    expect(turned.text).toContain("page 2 of 3");
  });
});
