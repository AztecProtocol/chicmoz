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
const redirect = (location: string) => () =>
  Promise.resolve(new Response(null, { status: 301, headers: { location } }));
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
const FOUND = '{"title":"Upgrade","body":null}';
const tooLong = answer(200, FOUND.padEnd(1024 * 1024 + 1));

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

  it.each<[string, ...(typeof fetch)[]]>([
    ["a refusal, as for a rate limit", answer(403, FOUND)],
    ["a rate limit", answer(429, FOUND)],
    ["a server error", answer(502, FOUND)],
    ["no connection", noConnection],
    ["a redirect to another host", redirect("https://example.com/")],
    ["a redirect without TLS", redirect("http://api.github.com/")],
    ["a redirect to a subdomain", redirect("https://a.ipfs.api.github.com/")],
    [
      "a fourth redirect",
      redirect("/1"),
      redirect("/2"),
      redirect("/3"),
      redirect("/4"),
    ],
    ["a body that never ends", stalled],
    ["a body over the size limit", tooLong],
  ])("has no answer from GitHub on %s", async (_name, ...responses) => {
    for (const response of responses) {
      fetchMock.mockImplementationOnce(response);
    }
    // What asking on, or reading on, would find.
    fetchMock.mockImplementation(answer(200, FOUND));

    expect(await resolvePayloadMetadata(PR)).toBeNull();
  });

  it("follows a redirect within the host, and to a gateway's subdomain for the document", async () => {
    fetchMock
      .mockImplementationOnce(redirect("/repositories/1/pulls/7"))
      .mockImplementationOnce(answer(200, '{"title":"Moved","body":null}'));
    expect((await resolvePayloadMetadata(PR))?.title).toBe("Moved");

    fetchMock
      .mockImplementationOnce(noConnection)
      .mockImplementationOnce(noConnection)
      .mockImplementationOnce(redirect("https://bafyproposal.ipfs.dweb.link/"))
      .mockImplementationOnce(answer(200, "# Found"));
    expect((await resolvePayloadMetadata(IPFS))?.title).toBe("Found");
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      "https://api.github.com/repos/AztecProtocol/governance/pulls/7",
      "https://api.github.com/repositories/1/pulls/7",
      "https://ipfs.io/ipfs/bafyproposal",
      "https://cloudflare-ipfs.com/ipfs/bafyproposal",
      "https://dweb.link/ipfs/bafyproposal",
      "https://bafyproposal.ipfs.dweb.link/",
    ]);
  });

  it.each([
    ["ipfs://bafydir/a/b.json", "https://ipfs.io/ipfs/bafydir/a/b.json"],
    ["ipfs://bafydir/%2e%2e/b.json", "https://ipfs.io/ipfs/bafydir/b.json"],
    [
      "https://example.com/ipfs/bafydir/b.json?download=1",
      "https://ipfs.io/ipfs/bafydir/b.json",
    ],
  ])("asks for the document %s names", async (uri, url) => {
    fetchMock.mockImplementation(answer(200, "{}"));

    await resolvePayloadMetadata(uri);

    expect(fetchMock.mock.calls.map(([asked]) => asked)).toEqual([url]);
  });

  it.each([
    ["a host name", "https://ipfs/bafyother"],
    ["a path without a content id", "https://example.com/ipfs/"],
    ["a content id with other characters", "ipfs://bafy_dir/x.json"],
    ["a second id after such a one", "ipfs://bafy_dir/ipfs/bafyother"],
    [
      "a second id at a gateway",
      "https://example.com/ipfs/bafy_dir/ipfs/bafyother",
    ],
    ["dots for a content id", "ipfs://../ipns/example.com"],
    ["encoded dots for one", "ipfs://%2e%2e/ipns/example.com"],
    ["a path that leaves it", "ipfs://bafydir/\\..\\..\\ipns\\example.com"],
    ["a path in a query", "https://example.com/?next=/ipfs/bafyother"],
  ])("takes no document from %s", async (_name, uri) => {
    expect(await resolvePayloadMetadata(uri)).toEqual({
      ...NOTHING,
      description: uri,
    });
    expect(fetchMock).not.toHaveBeenCalled();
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

  // Postgres refuses either one, and the event would come back for ever.
  it.each([PR, IPFS])(
    "leaves no U+0000 and no half of an emoji in the text from %s",
    async (uri) => {
      fetchMock.mockImplementation(
        answer(
          200,
          JSON.stringify({ title: "\0Up", body: `${"b".repeat(499)}😀` }),
        ),
      );

      expect(await resolvePayloadMetadata(uri)).toMatchObject({
        title: "Up",
        description: `${"b".repeat(499)}\uFFFD`,
      });
    },
  );
});
