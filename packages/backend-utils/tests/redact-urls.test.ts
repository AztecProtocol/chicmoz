import { describe, expect, it } from "vitest";
import { urlRedactor } from "../src/redact-urls.js";

describe("urlRedactor", () => {
  it("redacts the whole of a URL that holds a part of a configured one", () => {
    const redact = urlRedactor(["https://node.example/v1/key123secret"]);

    expect(
      redact(
        "Moved to https://other.example/v1/key123secret?apikey=key456secret.",
      ),
    ).toBe("Moved to <url>.");
  });
});
