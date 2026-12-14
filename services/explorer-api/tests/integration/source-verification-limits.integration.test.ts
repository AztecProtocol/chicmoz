import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import {
  type SeededClass,
  classPath,
  rawArtifact,
  seedClass,
} from "./support/contracts.js";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";

type MessageBus = typeof import("../../src/svcs/message-bus/index.js");

vi.mock("../../src/svcs/message-bus/index.js", async (importOriginal) => {
  const actual = await importOriginal<MessageBus>();
  return { ...actual, publishMessage: vi.fn(actual.publishMessage) };
});

const publishCalls = async () => {
  const { publishMessage } = await import(
    "../../src/svcs/message-bus/index.js"
  );
  return vi.mocked(publishMessage).mock.calls;
};

const jobsOf = async ({ contractClassId, version }: SeededClass) => {
  const { controllers } = await import("../../src/svcs/database/index.js");
  return controllers.l2Contract.getSourceVerificationJobsByContractClass(
    contractClassId,
    version,
  );
};

// Every request in this file comes from one socket address, as through one
// reverse proxy; only the header tells the clients apart. Each test uses its
// own addresses.
const ADDRESS_HEADER = "X-Test-Client-Address";

describe("source verification request limits", () => {
  let api: ExplorerApiForTest;
  let unverified: SeededClass;
  const body = { githubUrl: "https://github.com/example/token" };

  // An array sends the header once per value.
  const submit = (clientAddress?: string | string[]) => {
    const req = api.request.post(`${classPath(unverified)}/verify-source`);
    return (
      clientAddress === undefined
        ? req
        : req.set({ [ADDRESS_HEADER]: clientAddress })
    ).send(body);
  };

  beforeAll(async () => {
    process.env.CLIENT_ADDRESS_HEADER = ADDRESS_HEADER;
    process.env.CLIENT_ADDRESS_HEADER_FORMAT = "ip:port";
    api = await startExplorerApiForTest();
    unverified = await seedClass(rawArtifact("auth_contract-Auth"));
  });

  beforeEach(async () => {
    const { publishMessage } = await import(
      "../../src/svcs/message-bus/index.js"
    );
    vi.mocked(publishMessage).mockClear();
  });

  afterAll(async () => {
    await api?.close();
  });

  it("limits each client behind one proxy by the address its header carries, without its port", async () => {
    // An unbracketed IPv6 address with the port appended, as some edges send.
    const first = "203.0.113.10";
    const second = "2001:db8:a:b::7";

    for (const port of [40001, 40002, 40003]) {
      expect((await submit(`${first}:${port}`)).status).toBe(202);
    }
    expect((await submit(`${first}:40004`)).status).toBe(429);
    expect((await submit(`${second}:51034`)).status).toBe(202);
  });

  it("refuses a request whose client address header is absent, repeated or malformed, creating no job", async () => {
    const jobsBefore = await jobsOf(unverified);

    for (const clientAddress of [
      undefined,
      ["203.0.113.20:40001", "203.0.113.21:40001"],
      "203.0.113.20",
      "unknown",
    ]) {
      const res = await submit(clientAddress);
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        error: "The request does not identify the client's address.",
      });
    }

    expect(await jobsOf(unverified)).toEqual(jobsBefore);
    expect(await publishCalls()).toEqual([]);
  });
});
