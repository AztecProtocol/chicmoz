import {
  RequestValidationError,
  parseRequest,
} from "@chicmoz-pkg/error-middleware";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const refusal = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error instanceof RequestValidationError ? error.issues : error;
  }
  return undefined;
};

// No route's schema keeps a key the client chose, so only a direct parse
// reaches a key; an array element is covered here at its index.
describe("a parsed request holding U+0000", () => {
  it.each([
    {
      place: "an object key",
      schema: z.object({ body: z.record(z.string(), z.string()) }),
      req: { body: { ok: "x", "a\u0000b": "y" } },
      issue: {
        code: "custom",
        path: ["body"],
        message: "Invalid key: must not contain U+0000",
      },
    },
    {
      place: "an array element",
      schema: z.object({ body: z.object({ args: z.string().array() }) }),
      req: { body: { args: ["1", "2\u0000"] } },
      issue: {
        code: "custom",
        path: ["body", "args", 1],
        message: "Invalid string: must not contain U+0000",
      },
    },
  ])("is refused at $place", ({ schema, req, issue }) => {
    expect(refusal(() => parseRequest(schema, req))).toEqual([issue]);
  });
});
