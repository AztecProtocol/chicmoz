import { beforeAll, describe, expect, it } from "vitest";
import {
  redactEndpoints,
  setRedactedEndpoints,
} from "../src/utils/redact-url.js";

beforeAll(() => {
  setRedactedEndpoints([
    "https://Tok3nLabel9.provider-host.net/execution/websocket?key=K3yValue99",
    "ws://[fd00::abcd:1]:8546/",
  ]);
});

describe("redactEndpoints", () => {
  // Catches a credential in a hostname label, or an IPv6 host, echoed alone.
  it("redacts an endpoint part standing alone", () => {
    expect(
      redactEndpoints(
        "label TOK3NLABEL9 key K3yValue99 path /execution/ address fd00::abcd:1.",
      ),
    ).toBe(
      "label <redacted> key <redacted> path /<redacted>/ address <redacted>.",
    );
  });

  // Catches a path part that blanks every word holding its letters.
  it("keeps the same letters inside a longer word", () => {
    const text =
      "ContractFunctionExecutionError over WebSocket: websockets, preexecution, tok3nlabel9x, K3yValue999";

    expect(redactEndpoints(text)).toBe(text);
  });
});
