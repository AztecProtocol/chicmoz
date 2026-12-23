import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolvePayloadMetadata } from "../../src/svcs/metadata-resolver/index.js";

vi.mock("../../src/logger.js", () => ({
  logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

const PR = "https://github.com/AztecProtocol/governance/pull/7";
const IPFS = "ipfs://bafyproposal";
const NOTHING = { title: null, github_pr: null, forum_link: null };

const fetchMock = vi.fn<typeof fetch>();
const answer =
  (status: number, body = "") =>
  () =>
    Promise.resolve(new Response(body, { status }));
const noConnection = () => Promise.reject(new TypeError("fetch failed"));
/** Sends its headers and then nothing, until the request is aborted. */
const stalled = (_url: unknown, init?: RequestInit) =>
  Promise.resolve(
    new Response(
      new ReadableStream({
        start: (controller) =>
          init?.signal?.addEventListener("abort", () =>
            controller.error(init.signal?.reason),
          ),
      }),
    ),
  );
const tooLong = answer(200, " ".repeat(1024 * 1024 + 1));

describe("resolvePayloadMetadata, by what the host it asks answers", () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");

  beforeEach(() => {
    vi.stubGlobal("fetch", fetchMock);
    timeout.mockImplementation((ms) => {
      expect(ms).toBe(5_000);
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error("timed out")), 20);
      return controller.signal;
    });
  });

  afterEach(() => {
    fetchMock.mockReset();
    vi.unstubAllGlobals();
  });

  it.each([404, 410])(
    "takes GitHub's %i as an answer: there is no pull request",
    async (status) => {
      fetchMock.mockImplementation(answer(status, "{}"));

      expect(await resolvePayloadMetadata(PR)).toEqual({
        ...NOTHING,
        description: PR,
      });
    },
  );

  it.each([
    ["a refusal, as for a rate limit", answer(403, "{}")],
    ["a rate limit", answer(429, "{}")],
    ["a server error", answer(502, "{}")],
    ["no connection", noConnection],
    ["a body that never ends", stalled],
    ["a body over the size limit", tooLong],
  ])("has no answer from GitHub on %s", async (_name, respond) => {
    fetchMock.mockImplementation(respond);

    expect(await resolvePayloadMetadata(PR)).toBeNull();
  });

  it("asks the next IPFS gateway until one has the content, and has no answer when none does", async () => {
    fetchMock
      .mockImplementationOnce(answer(404))
      .mockImplementationOnce(stalled)
      .mockImplementationOnce(answer(200, "# Upgrade\n\nBody"));
    expect(await resolvePayloadMetadata(IPFS)).toEqual({
      ...NOTHING,
      title: "Upgrade",
      description: "# Upgrade\n\nBody",
    });

    fetchMock.mockImplementation(answer(504));
    expect(await resolvePayloadMetadata(IPFS)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  // The response schema takes strings alone: another type in one row would
  // fail the whole list in the explorer.
  it("keeps only text from an IPFS document, 500 characters at most", async () => {
    fetchMock.mockImplementation(
      answer(200, JSON.stringify({ title: 7, body: "b".repeat(501) })),
    );

    expect(await resolvePayloadMetadata(IPFS)).toEqual({
      ...NOTHING,
      description: "b".repeat(500),
    });
  });
});
