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

  it.each([
    ["-http://h/p", "-<url>"],
    [".http://h/p", ".<url>"],
    ["+http://h/p", "+<url>"],
    ["x.file://h/p", "<url>"],
    [".file://h/p", ".file://h/p"],
    ["at f (file:///app/x.js:1:2)", "at f (file:///app/x.js:1:2)"],
    ["_a.http://h/p", "_a.<url>"],
    ["1a.http://h/p", "1a.<url>"],
    ["_http://h/p", "_http://h/p"],
    ["1http://h/p", "1http://h/p"],
    [
      "_a2.http://h 2http://x _http://y",
      "_a2.<url> 2http://x _http://y",
    ],
  ])("starts a URL at the first letter on a word boundary: %j", (text, out) => {
    expect(urlRedactor([])(text)).toBe(out);
  });

  // A start at each boundary inside one run of scheme characters rescans the
  // rest of the run: seconds on this text.
  it("scans a long run of scheme characters in linear time", () => {
    const text = "a.".repeat(50_000);

    expect(urlRedactor([])(text)).toBe(text);
  }, 1_000);

  // A pattern that saves a backtrack entry per character of a run throws
  // here: the regexp stack is bounded.
  it("finds a URL after a 16,000,000-character run of scheme characters", () => {
    const run = "1".repeat(16_000_000);

    const redacted = urlRedactor([])(`${run} http://h/p`);

    expect(redacted.length).toBe(run.length + " <url>".length);
    expect(redacted.endsWith(" <url>")).toBe(true);
  });
});
