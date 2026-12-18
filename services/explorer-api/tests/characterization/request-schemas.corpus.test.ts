import { type SafeParser, canonicalParse } from "@chicmoz/test-harness";
import { describe, expect, it, vi } from "vitest";

// The deployment-verification body schema depends on NODE_ENV, which
// @chicmoz-pkg/types reads when it is first imported.
vi.stubEnv("NODE_ENV", "test");
const routes = await import(
  "../../src/svcs/http-server/routes/paths_and_validation.js"
);

const HASH = `0x${"ab".repeat(32)}`;
const ETH = `0x${"cd".repeat(20)}`;
const UUID_V4 = "3f1b8a6e-2c4d-4e8f-9a1b-7c6d5e4f3a2b";

const deploymentArguments = {
  salt: HASH,
  deployer: HASH,
  publicKeysString: `0x${"00".repeat(224)}`,
  constructorArgs: ["0x1", "2"],
};

// Each request exercises a coercion, a default or an absent optional key:
// where a zod major changes what a handler receives.
const cases: Array<[string, SafeParser, unknown]> = [
  [
    "block by height coerces a decimal height",
    routes.getBlockByHeightOrHashSchema,
    { params: { heightOrHash: "12" } },
  ],
  [
    "block by hash keeps the hex string",
    routes.getBlockByHeightOrHashSchema,
    { params: { heightOrHash: HASH } },
  ],
  [
    "blocks coerce from and to",
    routes.getBlocksSchema,
    { query: { from: "1", to: "10" } },
  ],
  [
    "blocks leave an absent range absent",
    routes.getBlocksSchema,
    { query: {} },
  ],
  [
    "blocks refuse a negative from",
    routes.getBlocksSchema,
    { query: { from: "-1" } },
  ],
  [
    "ui blocks take a status filter without a range",
    routes.getUiBlocksSchema,
    { query: { status: "proven" } },
  ],
  [
    "tx effect coerces height and index",
    routes.getTxEffectByBlockHeightAndIndexSchema,
    { params: { blockHeight: "5", txEffectIndex: "0" } },
  ],
  [
    "public call requests keep one absent address absent and default the page",
    routes.getPublicCallRequestsSchema,
    { query: { contractAddress: HASH } },
  ],
  [
    "public call requests coerce limit and offset",
    routes.getPublicCallRequestsSchema,
    { query: { senderAddress: HASH, limit: "100", offset: "40" } },
  ],
  [
    "public call requests summary lowercases its address",
    routes.getPublicCallRequestsSummarySchema,
    { query: { senderAddress: `0x${"AB".repeat(32)}` } },
  ],
  [
    "contract instance reads includeArtifactJson=false as true",
    routes.getContractInstanceSchema,
    { params: { address: HASH }, query: { includeArtifactJson: "false" } },
  ],
  [
    "contract instances coerce every query key",
    routes.getContractInstancesSchema,
    {
      query: {
        fromHeight: "1",
        toHeight: "9",
        offset: "0",
        limit: "10",
        verified: "true",
        protocol: "0",
      },
    },
  ],
  [
    "contract class coerces the version",
    routes.getContractClassSchema,
    { params: { contractClassId: HASH, version: "1" }, query: {} },
  ],
  [
    "contract classes take an empty query",
    routes.getContractClassesSchema,
    { query: {} },
  ],
  [
    "private function coerces the selector",
    routes.getContractClassPrivateFunctionSchema,
    { params: { contractClassId: HASH, functionSelector: "123" } },
  ],
  [
    "standard artifact takes a name of its version",
    routes.postContrctClassStandardArtifactSchema,
    {
      params: { contractClassId: HASH, version: "1" },
      body: { version: "6.0.0", name: "token" },
    },
  ],
  [
    "standard artifact refuses a name of no standard",
    routes.postContrctClassStandardArtifactSchema,
    {
      params: { contractClassId: HASH, version: "1" },
      body: { version: "6.0.0", name: "not-a-standard" },
    },
  ],
  [
    "class artifact upload keeps the artifact string",
    routes.postContrctClassArtifactSchema,
    {
      params: { contractClassId: HASH, version: "1" },
      query: {},
      body: { stringifiedArtifactJson: "{}" },
    },
  ],
  [
    "deployment verification without metadata",
    routes.postVerifiedContractInstanceSchema,
    {
      params: { address: HASH },
      query: {},
      body: { verifiedDeploymentArguments: deploymentArguments },
    },
  ],
  [
    "deployment verification with metadata, null dates and notes",
    routes.postVerifiedContractInstanceSchema,
    {
      params: { address: HASH },
      query: {},
      body: {
        verifiedDeploymentArguments: {
          ...deploymentArguments,
          stringifiedArtifactJson: "{}",
        },
        deployerMetadata: {
          contractIdentifier: "token",
          details: "d",
          creatorName: "c",
          creatorContact: "c@example.org",
          appUrl: "https://example.org",
          repoUrl: "https://github.com/example/token",
          reviewedAt: null,
          contractType: null,
          aztecScanNotes: {
            name: "n",
            origin: "o",
            comment: "c",
            category: null,
            uploadedAt: "2026-01-01T00:00:00Z",
          },
        },
      },
    },
  ],
  [
    "search turns a decimal phrase into a bigint",
    routes.getSearchSchema,
    { query: { q: "42" } },
  ],
  [
    "search prefixes a bare hex phrase",
    routes.getSearchSchema,
    { query: { q: "ab" } },
  ],
  [
    "public log search coerces the index",
    routes.getSearchPublicLogsSchema,
    { query: { frLogEntry: HASH, index: "3" } },
  ],
  [
    "hourly counts default hours to 24",
    routes.getL1ContractEventsHourlyCountsSchema,
    { query: {} },
  ],
  [
    "hourly counts coerce hours",
    routes.getL1ContractEventsHourlyCountsSchema,
    { query: { hours: "48" } },
  ],
  [
    "validators page defaults limit and offset",
    routes.getL1L2ValidatorsPaginatedSchema,
    { query: {} },
  ],
  [
    "rpc node by name",
    routes.getRpcNodeSchema,
    { params: { rpcNodeName: "node-1" } },
  ],
  [
    "fee juice deposits by address",
    routes.getFeeJuicePortalDepositsByAddressSchema,
    { params: { address: "0xab" } },
  ],
  [
    "contract instances with notes take an empty query",
    routes.getContractInstancesWithAztecScanNotesSchema,
    { query: {} },
  ],
  [
    "source verification request leaves gitRef and subPath absent",
    routes.postVerifySourceSchema,
    {
      params: { contractClassId: HASH, version: "2" },
      body: { githubUrl: "https://github.com/example/token" },
    },
  ],
  [
    "source verification job takes an RFC 4122 job id",
    routes.getVerifySourceJobSchema,
    { params: { contractClassId: HASH, version: "1", jobId: UUID_V4 } },
  ],
  [
    "governance proposals coerce the range and default the page",
    routes.getGovernanceProposalsSchema,
    { query: { state: "Active", from: "1", to: "5" } },
  ],
  [
    "governance votes coerce support and default the page",
    routes.getGovernanceProposalVotesSchema,
    { params: { proposalId: "1" }, query: { support: "false" } },
  ],
  [
    "governance signals coerce the round to bigint",
    routes.getGovernanceSignalsSchema,
    { query: { round: "3", payloadAddress: ETH } },
  ],
  [
    "governance signals by round coerce the round",
    routes.getGovernanceSignalsByRoundSchema,
    { params: { round: "7" } },
  ],
  [
    "governance configurations default the page",
    routes.getGovernanceConfigurationsSchema,
    { query: {} },
  ],
  [
    "governance proposer history defaults the page",
    routes.getGovernanceProposerHistorySchema,
    { query: {} },
  ],
];

describe("request schemas", () => {
  it.each(cases)("%s", (_, schema, request) => {
    expect(canonicalParse(schema, request)).toMatchSnapshot();
  });

  describe("known changes", () => {
    it("refuses a job id without the RFC 4122 variant bits (.uuid() check)", () => {
      expect(
        canonicalParse(routes.getVerifySourceJobSchema, {
          params: {
            contractClassId: HASH,
            version: "1",
            jobId: "11111111-1111-1111-1111-111111111111",
          },
        }),
      ).toEqual({ $fails: ["params"] });
    });

    it("refuses a non-numeric bigint path value as a validation error (coerce.bigint)", () => {
      expect(
        canonicalParse(routes.getGovernanceSignalsByRoundSchema, {
          params: { round: "abc" },
        }),
      ).toEqual({ $fails: ["params"] });
    });

    it.each([
      ["class", routes.getContractClassSchema],
      ["source verification", routes.postVerifySourceSchema],
      ["source verification job", routes.getVerifySourceJobSchema],
      ["class source", routes.getContractClassSourceSchema],
    ])(
      "refuses a fractional, zero or unsafe-integer version on the %s route",
      (_, schema) => {
        const withVersion = (version: string) => ({
          params: { contractClassId: HASH, version, jobId: UUID_V4 },
          body: { githubUrl: "https://github.com/o/r" },
          query: {},
        });

        expect(
          ["1.5", "0", "-0", "9007199254740992"].map((version) =>
            canonicalParse(schema, withVersion(version)),
          ),
        ).toEqual([
          { $fails: ["params"] },
          { $fails: ["params"] },
          { $fails: ["params"] },
          { $fails: ["params"] },
        ]);
      },
    );

    it("refuses offset=Infinity on a contract list route (non-finite numbers)", () => {
      expect(
        canonicalParse(routes.getContractInstancesSchema, {
          query: { offset: "Infinity" },
        }),
      ).toEqual({ $fails: ["query"] });
    });

    // Postgres refuses a parameter its column cannot hold: int8 for a height
    // or a round, int4 for a tx effect index. A hash read as a number is far
    // above int8.
    const INT8_MAX = "9223372036854775807";
    const INT8_OVER = "9223372036854775808";
    const effectAt = (txEffectIndex: string) => ({
      params: { blockHeight: "1", txEffectIndex },
    });
    it.each<[string, SafeParser, Record<string, object>]>([
      [
        "a path height above int8",
        routes.getTxEffectsByBlockHeightSchema,
        { params: { blockHeight: INT8_OVER } },
      ],
      [
        "a hash as a path height",
        routes.getTxEffectsByBlockHeightSchema,
        { params: { blockHeight: HASH } },
      ],
      [
        "a height or hash above int8",
        routes.getBlockByHeightOrHashSchema,
        { params: { heightOrHash: INT8_OVER } },
      ],
      [
        "a range end above int8",
        routes.getBlocksSchema,
        { query: { to: INT8_OVER } },
      ],
      [
        "a hash as a range start",
        routes.getContractInstancesSchema,
        { query: { fromHeight: HASH } },
      ],
      [
        "a round above int8",
        routes.getGovernanceSignalsByRoundSchema,
        { params: { round: INT8_OVER } },
      ],
      [
        "a hash as a round",
        routes.getGovernanceSignalsSchema,
        { query: { round: HASH } },
      ],
      [
        "a tx effect index above int4",
        routes.getTxEffectByBlockHeightAndIndexSchema,
        effectAt("2147483648"),
      ],
      [
        "a fractional offset",
        routes.getGovernanceProposalsSchema,
        { query: { offset: "1.5" } },
      ],
    ])("refuses %s", (_, schema, request) => {
      expect(canonicalParse(schema, request)).toEqual({
        $fails: Object.keys(request),
      });
    });

    it("takes the largest value each column holds", () => {
      expect([
        canonicalParse(routes.getTxEffectsByBlockHeightSchema, {
          params: { blockHeight: INT8_MAX },
        }),
        canonicalParse(routes.getBlocksSchema, {
          query: { from: INT8_MAX, to: INT8_MAX },
        }),
        canonicalParse(routes.getGovernanceSignalsByRoundSchema, {
          params: { round: INT8_MAX },
        }),
        canonicalParse(
          routes.getTxEffectByBlockHeightAndIndexSchema,
          effectAt("2147483647"),
        ),
      ]).toEqual([
        { params: { blockHeight: { $bigint: INT8_MAX } } },
        {
          query: { from: { $bigint: INT8_MAX }, to: { $bigint: INT8_MAX } },
        },
        { params: { round: { $bigint: INT8_MAX } } },
        {
          params: { blockHeight: { $bigint: "1" }, txEffectIndex: 2147483647 },
        },
      ]);
    });
  });
});
