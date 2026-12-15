import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";

describe("request validation errors", () => {
  let api: ExplorerApiForTest;

  beforeAll(async () => {
    api = await startExplorerApiForTest();
  });

  afterAll(async () => {
    await api?.close();
  });

  // A number bound: an issue carrying a bigint bound cannot be serialized.
  it("answers 400 with the schema error envelope and its issues", async () => {
    const res = await api.request.get(
      "/l1/contract-events/hourly-counts?hours=0",
    );

    expect({ status: res.status, body: res.body as unknown }).toEqual({
      status: 400,
      body: {
        message: "Schema validation error",
        errors: [
          {
            code: "too_small",
            inclusive: true,
            message: "Too small: expected number to be >=1",
            minimum: 1,
            origin: "number",
            path: ["query", "hours"],
          },
        ],
      },
    });
  });

  // Postgres refuses each of these for the bigint column, which the route
  // answered with a 500.
  it.each([
    {
      version: "1.5",
      issue: {
        expected: "int",
        format: "safeint",
        code: "invalid_type",
        path: ["params", "version"],
        message: "Invalid input: expected int, received number",
      },
    },
    {
      version: "1e20",
      issue: {
        code: "too_big",
        maximum: Number.MAX_SAFE_INTEGER,
        note: "Integers must be within the safe integer range.",
        origin: "int",
        inclusive: true,
        path: ["params", "version"],
        message: `Too big: expected int to be <=${Number.MAX_SAFE_INTEGER}`,
      },
    },
  ])(
    "answers a class version of $version with 400",
    async ({ version, issue }) => {
      const res = await api.request.get(
        `/l2/contract-classes/0x${"ab".repeat(32)}/versions/${version}`,
      );

      expect({ status: res.status, body: res.body as unknown }).toEqual({
        status: 400,
        body: { message: "Schema validation error", errors: [issue] },
      });
    },
  );
});
