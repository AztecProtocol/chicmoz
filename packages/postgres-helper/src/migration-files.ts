import { z } from "zod";
import { MIGRATION_XACT_LOCK_SQL } from "./migration-lock.js";

const journalSchema = z.object({
  entries: z.array(
    z
      .object({
        idx: z.number().int(),
        when: z.number().int(),
        tag: z.string().min(1),
      })
      .passthrough(),
  ),
});
export type Journal = z.infer<typeof journalSchema>;

export const parseJournal = (json: string): Journal =>
  journalSchema.parse(JSON.parse(json));

// Postgres reads every non-ASCII character as an identifier character.
const DOLLAR_TAG = /^\$(?:[A-Za-z_\u0080-￿][\w\u0080-￿]*)?\$/;
const ENDS_IDENTIFIER = /[\w$\u0080-￿]$/;
const ENDS_E_PREFIX = /(^|[^\w$\u0080-￿])[eE]$/;
/** Whitespace holding a line break, then a quote: the string goes on, as an escape string if it began as one. */
const CONTINUATION =
  /^(?:[ \t\f]|--[^\n\r]*)*[\n\r](?:[ \t\n\r\f\v]|--[^\n\r]*[\n\r])*'/;

/** Index just past the quoted text that opens at `start`; `''` or `""` escapes the quote. */
const quotedEnd = (text: string, start: number, backslashEscapes: boolean) => {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    if (backslashEscapes && text[i] === "\\") {
      i += 2;
    } else if (text[i] === quote && text[i + 1] === quote) {
      i += 2;
    } else if (text[i] === quote) {
      return i + 1;
    } else {
      i += 1;
    }
  }
  return text.length;
};

/** Index just past the block comment that opens at `start`; Postgres nests them. */
const blockCommentEnd = (text: string, start: number) => {
  let depth = 0;
  let i = start;
  do {
    if (text.startsWith("/*", i)) {
      depth += 1;
      i += 2;
    } else if (text.startsWith("*/", i)) {
      depth -= 1;
      i += 2;
    } else {
      i += 1;
    }
  } while (depth > 0 && i < text.length);
  return i;
};

export type Statement = {
  /** As written, comments included, without its `;`: what to run. */
  source: string;
  /** Comments dropped and every run of whitespace one space: what to compare. */
  text: string;
};

/**
 * The statements of SQL, split at its top-level semicolons; quoted text,
 * quoted identifiers and dollar-quoted bodies (a `DO` block's own
 * `BEGIN … END;`) stay whole. It must lex as the server does with
 * standard_conforming_strings on: where the two disagree, a down file can
 * hide a statement from `parseDownFile`.
 */
export const scanStatements = (text: string): Statement[] => {
  const statements: Statement[] = [];
  let current = "";
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    let next = i + 1;
    if (text.startsWith("--", i)) {
      // A carriage return ends the comment too.
      const eol = text.slice(i).search(/[\n\r]/);
      next = eol === -1 ? text.length : i + eol;
      current += " ";
    } else if (text.startsWith("/*", i)) {
      next = blockCommentEnd(text, i);
      current += " ";
    } else if (c === "'" || c === '"') {
      const escapes = c === "'" && ENDS_E_PREFIX.test(current);
      next = quotedEnd(text, i, escapes);
      let more = escapes ? CONTINUATION.exec(text.slice(next)) : null;
      while (more !== null) {
        next = quotedEnd(text, next + more[0].length - 1, true);
        more = CONTINUATION.exec(text.slice(next));
      }
      current += text.slice(i, next);
    } else if (c === "$" && !ENDS_IDENTIFIER.test(current)) {
      const tag = DOLLAR_TAG.exec(text.slice(i))?.[0];
      if (tag !== undefined) {
        const close = text.indexOf(tag, i + tag.length);
        next = close === -1 ? text.length : close + tag.length;
      }
      current += text.slice(i, next);
    } else if (c === ";") {
      statements.push({ source: text.slice(start, i), text: current });
      current = "";
      start = next;
    } else {
      current += c;
    }
    i = next;
  }
  statements.push({ source: text.slice(start), text: current });
  return statements
    .map((s) => ({
      source: s.source,
      text: s.text.replace(/\s+/g, " ").trim(),
    }))
    .filter((s) => s.text.length > 0);
};

export const splitStatements = (text: string): string[] =>
  scanStatements(text).map((statement) => statement.text);

export type DownFile =
  | { kind: "reversible" }
  | { kind: "irreversible"; reason: string };

const IRREVERSIBLE = /^--\s*irreversible:(.*)$/;

/**
 * A reversible down file, as `parseDownFile` expects it, around `reverse`:
 * the statements that undo the migration whose journal time is `when`. The
 * pinned isolation level makes the guard read after the lock wait.
 */
export const reversibleDownFile = (
  when: number,
  reverse: string,
): string => `BEGIN ISOLATION LEVEL READ COMMITTED;
${MIGRATION_XACT_LOCK_SQL};
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "drizzle"."__drizzle_migrations" WHERE "created_at" > ${when}) THEN
    RAISE EXCEPTION 'a newer migration is applied; reverse it first';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = ${when}) THEN
    RAISE EXCEPTION 'this migration is not applied';
  END IF;
END
$$;
${reverse}
DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = ${when};
COMMIT;
`;

const OPENING_STATEMENTS = 3;

/** First words that would end the file's one transaction early or open another. */
const TRANSACTION_CONTROL = new Set([
  "ABORT",
  "BEGIN",
  "COMMIT",
  "END",
  "PREPARE",
  "ROLLBACK",
  "START",
]);

const checkStatements = (text: string, when: number) => {
  const statements = splitStatements(text);
  const template = splitStatements(reversibleDownFile(when, ""));
  const opening = template.slice(0, OPENING_STATEMENTS);
  const closing = template.slice(OPENING_STATEMENTS);
  if (statements.length < opening.length + closing.length) {
    throw new Error(
      `expected the statements ${[...opening, "<reverse statements>", ...closing].join("; ")}`,
    );
  }
  const expectAt = (at: number, expected: string) => {
    if (statements[at] !== expected) {
      throw new Error(`statement ${at + 1} must be: ${expected}`);
    }
  };
  opening.forEach((expected, i) => expectAt(i, expected));
  // From the end, so a statement after COMMIT is reported as such.
  for (let i = closing.length - 1; i >= 0; i--) {
    expectAt(statements.length - closing.length + i, closing[i]);
  }
  statements.slice(opening.length, -closing.length).forEach((statement, i) => {
    const word = statement.split(" ")[0].toUpperCase();
    if (TRANSACTION_CONTROL.has(word)) {
      throw new Error(
        `statement ${opening.length + i + 1}: ${word} would split the file's one transaction`,
      );
    }
  });
};

/**
 * The kind of the down file of the migration whose journal time is `when`;
 * throws naming the first rule the file breaks. A reversible file is one
 * `BEGIN ISOLATION LEVEL READ COMMITTED … COMMIT` with only comments outside:
 * the migration lock, the guard (refuse unless this migration is the newest
 * applied), the reverse statements, then the deletion of the journal row. An
 * irreversible file is a first line `-- irreversible: <reason>` and comments.
 */
export const parseDownFile = (text: string, when: number): DownFile => {
  const [first, ...rest] = text.split(/\r\n|\n|\r/);
  const misplaced = rest.findIndex((line) => IRREVERSIBLE.test(line.trim()));
  if (misplaced !== -1) {
    throw new Error(
      `line ${misplaced + 2}: the irreversible marker must be the first line`,
    );
  }
  const marker = IRREVERSIBLE.exec(first.trim());
  if (marker === null) {
    checkStatements(text, when);
    return { kind: "reversible" };
  }
  const reason = marker[1].trim();
  if (reason.length === 0) {
    throw new Error("the irreversible marker needs a reason");
  }
  if (splitStatements(text).length > 0) {
    throw new Error("an irreversible file holds comments only");
  }
  return { kind: "irreversible", reason };
};
