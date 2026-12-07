// Every step below is linear in the manifest's length: scans by index, and
// regular expressions anchored at one position or without overlapping
// repetitions.

const isLineTerminator = (char: string | undefined): boolean =>
  char === "\n" || char === "\r" || char === "\u2028" || char === "\u2029";

const WHITESPACE = /\s/;

/** Far above any real Nargo.toml, which is a few hundred bytes. */
export const MAX_MANIFEST_BYTES = 64 * 1024;

/**
 * The first non-blank line after the first line that starts with `header`,
 * from its first non-whitespace character to its end; "" when that line is
 * another header, undefined without such a header. A header followed by text
 * on its own line yields that text.
 */
const lineAfterHeader = (
  contents: string,
  header: string,
): string | undefined => {
  let at = contents.indexOf(header);
  while (at > 0 && !isLineTerminator(contents[at - 1])) {
    at = contents.indexOf(header, at + 1);
  }
  if (at === -1) {
    return undefined;
  }
  let start = at + header.length;
  while (start < contents.length && WHITESPACE.test(contents[start])) {
    start++;
  }
  if (contents[start] === "[" && isLineTerminator(contents[start - 1])) {
    return "";
  }
  let end = start;
  while (end < contents.length && !isLineTerminator(contents[end])) {
    end++;
  }
  return contents.slice(start, end);
};

/** `aztec = { ... tag = "<tag>" ... }`, the line ending at the brace. */
const inlineAztecTag = (line: string): string | undefined => {
  const head = /^\s*aztec\s*=\s*\{/.exec(line);
  if (!head || !line.trimEnd().endsWith("}")) {
    return undefined;
  }
  return /\btag\s*=\s*"([^"]+)"/.exec(line.slice(head[0].length))?.[1];
};

/**
 * The `tag` of the `aztec` dependency: from an inline table on the first line
 * of `[dependencies]`, else from `tag = "..."` on the first line of
 * `[dependencies.aztec]`.
 */
export const extractAztecVersionFromNargoToml = (
  contents: string,
): string | undefined => {
  const dependencies = lineAfterHeader(contents, "[dependencies]");
  const inlineTag =
    dependencies === undefined
      ? undefined
      : inlineAztecTag(dependencies)?.trim();
  if (inlineTag) {
    return inlineTag;
  }

  const aztecTable = lineAfterHeader(contents, "[dependencies.aztec]");
  return aztecTable === undefined
    ? undefined
    : /^\s*tag\s*=\s*"([^"]+)"/.exec(aztecTable)?.[1]?.trim();
};
