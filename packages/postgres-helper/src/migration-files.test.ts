import { describe, expect, it } from "vitest";
import {
  parseDownFile,
  reversibleDownFile,
  splitStatements,
} from "./migration-files.js";

const WHEN = 1_779_960_000_026;

const reversible = (
  when = WHEN,
  reverse = `ALTER TABLE "t" DROP COLUMN IF EXISTS "c";`,
) =>
  `-- Header comment; with a semicolon.\n${reversibleDownFile(when, reverse)}`;

describe("splitStatements", () => {
  it("splits only at top-level semicolons", () => {
    expect(
      splitStatements(`-- a; comment
UPDATE "x;y" SET v = 'a;''b' /* c; /* nested; */ d; */ WHERE e = E'\\';';
DO $body$ BEGIN PERFORM 1; END $body$;
SELECT $1, f$g FROM h`),
    ).toEqual([
      `UPDATE "x;y" SET v = 'a;''b' WHERE e = E'\\';'`,
      "DO $body$ BEGIN PERFORM 1; END $body$",
      "SELECT $1, f$g FROM h",
    ]);
  });

  it("reads a comment of dashes after an escape string in linear time", () => {
    const comment = `-- ${"-".repeat(40)}`;
    for (const [text, statement] of [
      [`SELECT E'x' ${comment}`, "SELECT E'x'"],
      [`SELECT E'x' ${comment}\nSELECT 1`, "SELECT E'x' SELECT 1"],
    ]) {
      const start = performance.now();
      expect(splitStatements(text)).toEqual([statement]);
      expect(performance.now() - start).toBeLessThan(500);
    }
  });
});

describe("parseDownFile", () => {
  it("reads a reversible file, with or without reverse statements, and an irreversible marker", () => {
    expect(parseDownFile(reversible(), WHEN)).toEqual({ kind: "reversible" });
    expect(parseDownFile(reversible(WHEN, ""), WHEN)).toEqual({
      kind: "reversible",
    });
    expect(
      parseDownFile(
        "-- irreversible: drops every reset request count\n-- More words.\n",
        WHEN,
      ),
    ).toEqual({
      kind: "irreversible",
      reason: "drops every reset request count",
    });
  });

  it.each([
    ["another migration's time", reversible(WHEN + 1), /statement 3 must be/],
    [
      "no lock",
      reversible().replace(/SELECT pg_advisory_xact_lock.*\n/, ""),
      /statement 2 must be: SELECT pg_advisory_xact_lock/,
    ],
    [
      "a second COMMIT",
      reversible(WHEN, `UPDATE "t" SET "c" = 1;\nCOMMIT;`),
      /statement 5: COMMIT would split/,
    ],
    [
      "a statement after COMMIT",
      `${reversible()}SELECT 1;\n`,
      /statement 7 must be: COMMIT/,
    ],
    // Each COMMIT below is one the server runs.
    [
      "a COMMIT after a carriage return, which ends a comment",
      reversible(WHEN, "-- note\rCOMMIT;"),
      /statement 4: COMMIT would split/,
    ],
    [
      "a COMMIT after an escape string continued on the next line",
      reversible(WHEN, "SELECT E'a'\n'\\''; COMMIT; -- '"),
      /statement 5: COMMIT would split/,
    ],
    [
      "a COMMIT after an escape string continued past a vertical tab (whitespace from Postgres 16)",
      reversible(WHEN, "SELECT E'a'\v\n'\\''; COMMIT; -- '"),
      /statement 5: COMMIT would split/,
    ],
    [
      "a COMMIT after a non-ASCII identifier ending in $$",
      reversible(WHEN, "SELECT 1 AS é$$; COMMIT; SELECT $$x$$;"),
      /statement 5: COMMIT would split/,
    ],
    [
      "a COMMIT between non-ASCII dollar tags",
      reversible(WHEN, "SELECT $é$ ' $é$; COMMIT; SELECT $é$ ' $é$;"),
      /statement 5: COMMIT would split/,
    ],
    ["a blank reason", "-- irreversible:   \n", /needs a reason/],
    [
      "a statement under the marker",
      "-- irreversible: drops every reset request count\nSELECT 1;\n",
      /comments only/,
    ],
    [
      "a marker below the first line",
      `-- Header.\n-- irreversible: drops every reset request count\n`,
      /line 2: the irreversible marker must be the first line/,
    ],
  ])("refuses %s", (_, text, error) => {
    expect(() => parseDownFile(text, WHEN)).toThrow(error);
  });
});
