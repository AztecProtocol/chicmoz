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
describe("a parsed request holding U+0000 or a lone surrogate", () => {
  it.each([
    {
      place: "an object key holding U+0000",
      schema: z.object({ body: z.record(z.string(), z.string()) }),
      req: { body: { ok: "x", "a\u0000b": "y" } },
      issue: {
        code: "custom",
        path: ["body"],
        message: "Invalid key: must not contain U+0000 or a lone surrogate",
      },
    },
    {
      place: "an object key holding a lone surrogate",
      schema: z.object({ body: z.record(z.string(), z.string()) }),
      req: { body: { ok: "x", "a\udc00b": "y" } },
      issue: {
        code: "custom",
        path: ["body"],
        message: "Invalid key: must not contain U+0000 or a lone surrogate",
      },
    },
    {
      place: "an array element holding U+0000",
      schema: z.object({ body: z.object({ args: z.string().array() }) }),
      req: { body: { args: ["1", "2\u0000"] } },
      issue: {
        code: "custom",
        path: ["body", "args", 1],
        message: "Invalid string: must not contain U+0000 or a lone surrogate",
      },
    },
  ])("is refused at $place", ({ schema, req, issue }) => {
    expect(refusal(() => parseRequest(schema, req))).toEqual([issue]);
  });

  it("accepts a surrogate pair, in a key and in a string", () => {
    const schema = z.object({ body: z.record(z.string(), z.string()) });
    const req = { body: { "a\u{1f600}": "b\u{1f600}" } };

    expect(parseRequest(schema, req)).toEqual(req);
  });
});
