import { describe, expect, it } from "vitest";
import {
  extractAztecVersionFromNargoToml,
  MAX_MANIFEST_BYTES,
} from "../../src/svcs/job-manager/manifest.js";

/** `head`, then `unit` repeated, then `tail`, filling MAX_MANIFEST_BYTES. */
const atCap = (head: string, unit: string, tail: string) =>
  head +
  unit.repeat(
    Math.floor((MAX_MANIFEST_BYTES - head.length - tail.length) / unit.length),
  ) +
  tail;

describe("extractAztecVersionFromNargoToml", () => {
  it.each([
    [
      "an inline aztec table",
      '[package]\nname = "token"\n\n[dependencies]\naztec = { git = "https://github.com/AztecProtocol/aztec-packages/", tag = "v6.1.0", directory = "noir-projects/aztec-nr/aztec" }\n',
      "v6.1.0",
    ],
    [
      "a [dependencies.aztec] table",
      '[package]\nname = "token"\n\n[dependencies.aztec]\ntag = "v6.1.0"\ngit = "https://github.com/AztecProtocol/aztec-packages/"\n',
      "v6.1.0",
    ],
    [
      "CRLF line endings",
      '[dependencies]\r\naztec = { git = "g", tag = "v6.1.0" }\r\n',
      "v6.1.0",
    ],
    [
      "an aztec dependency without a tag",
      '[dependencies]\naztec = { path = "../aztec" }\n',
      undefined,
    ],
    [
      "the [dependencies] header that starts a line",
      '[package]\nname = "a [dependencies] b"\n\n[dependencies]\naztec = { tag = "v6.1.0" }\n',
      "v6.1.0",
    ],
    [
      "an empty [dependencies] followed by [dependencies.aztec]",
      '[dependencies]\n[dependencies.aztec]\ntag = "v6.1.0"\n',
      "v6.1.0",
    ],
  ])("reads %s", (_, contents, tag) => {
    expect(extractAztecVersionFromNargoToml(contents)).toBe(tag);
  });

  it.each([
    atCap(`[dependencies]\naztec={${'tag="a"'.repeat(4_680)}}`, " ", "x"),
    atCap("[dependencies]\naztec = {", "tag      ", "}"),
    atCap("[dependencies]", " ", "x"),
  ])(
    "returns no tag within 250 ms for a manifest at the size cap (%#)",
    (contents) => {
      expect(contents.length).toBeLessThanOrEqual(MAX_MANIFEST_BYTES);
      expect(contents.length).toBeGreaterThan(MAX_MANIFEST_BYTES - 1024);

      const started = performance.now();
      const tag = extractAztecVersionFromNargoToml(contents);

      expect(performance.now() - started).toBeLessThan(250);
      expect(tag).toBeUndefined();
    },
  );
});
