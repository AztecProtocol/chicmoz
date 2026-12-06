import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
// Not the package root: it loads @chicmoz-pkg/types, which reads NODE_ENV on import, before
// a test that imports the harness can stub it.
import {
  type DownFile,
  type Journal,
  parseDownFile,
  parseJournal,
  splitStatements,
} from "@chicmoz-pkg/postgres-helper/migration-files";
import { REPO_ROOT, git } from "./repo.js";

export { type Journal };

export const MIGRATING_SERVICES = [
  "explorer-api",
  "aztec-listener",
  "ethereum-listener",
] as const;
export type MigratingService = (typeof MIGRATING_SERVICES)[number];

const JOURNAL_PATH = "meta/_journal.json";

/**
 * Entries allowed to break the running maximum of `when`. Drizzle applies an
 * entry only when its `when` exceeds the newest applied `created_at`, so each
 * entry listed here never runs on a database that applied a later-dated one first.
 */
export const OUT_OF_ORDER_ENTRIES: Record<MigratingService, readonly string[]> =
  {
    "explorer-api": [],
    "aztec-listener": [],
    // Data-only rename dated before 0000: databases that ran 0000 before it shipped skip it.
    "ethereum-listener": ["0001_rename_l2_block_proposed"],
  };

/**
 * Each service's newest entry from before every new migration had to ship a
 * down file. Entries up to it need none, and their down files need no seed.
 */
export const LEGACY_HEAD: Record<MigratingService, string> = {
  "explorer-api": "0046_chain_info_slot_timing",
  "aztec-listener": "0005_l2_block_stream",
  "ethereum-listener": "0001_rename_l2_block_proposed",
};

export const migrationsDir = (svc: MigratingService): string =>
  join(REPO_ROOT, "services", svc, "migrations");

export const readJournal = (svc: MigratingService): Journal =>
  parseJournal(readFileSync(join(migrationsDir(svc), JOURNAL_PATH), "utf8"));

export const listSqlFiles = (svc: MigratingService): string[] =>
  readdirSync(migrationsDir(svc)).filter((file) => file.endsWith(".sql"));

// A top-level file without a journal entry is a violation, so down files live a level below.
const downDir = (svc: MigratingService) => join(migrationsDir(svc), "down");

const DOWN_DIR_FILE = /^(\d{4}_[a-z0-9_]+)(\.seed)?\.sql$/;

const listDownDir = (svc: MigratingService): string[] =>
  existsSync(downDir(svc)) ? readdirSync(downDir(svc)) : [];

/** Tags that have a hand-run down file, `migrations/down/<tag>.sql`. */
export const listDownTags = (svc: MigratingService): string[] =>
  listDownDir(svc).flatMap((file) => {
    const match = DOWN_DIR_FILE.exec(file);
    return match && match[2] === undefined ? [match[1]] : [];
  });

export const downFile = (svc: MigratingService, tag: string): string =>
  join(downDir(svc), `${tag}.sql`);

/** The rows a down file's round trip runs on, `migrations/down/<tag>.seed.sql`. */
export const seedFile = (svc: MigratingService, tag: string): string =>
  join(downDir(svc), `${tag}.seed.sql`);

export const readDownFile = (
  svc: MigratingService,
  { tag, when }: { tag: string; when: number },
): DownFile => parseDownFile(readFileSync(downFile(svc, tag), "utf8"), when);

// WITH for data-modifying CTEs: a read-only one does nothing in a migration.
const ROW_WRITES = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "TRUNCATE",
  "WITH",
]);

// Letters only: `UPDATE"t"` needs no space after its keyword.
const firstWord = (statement: string) =>
  (/^[A-Za-z]+/.exec(statement)?.[0] ?? "").toUpperCase();

/** Whether `statement`, from `splitStatements`, is a row write the floor counts. */
export const writesRows = (statement: string): boolean =>
  ROW_WRITES.has(firstWord(statement));

// A data-modifying WITH can stand only at the top of the query, right after
// AS and any parentheses the grammar strips; WITH NO DATA runs no query.
const CREATE_TABLE_AS_WITH =
  /^CREATE\s+(?:(?:GLOBAL|LOCAL)\s+)?(?:(?:TEMP|TEMPORARY|UNLOGGED)\s+)?TABLE\s[\s\S]*?\bAS\s*(?:\(\s*)*WITH\b/i;
const NO_DATA = /\bWITH\s+NO\s+DATA$/i;

/**
 * Whether `statement`, from `splitStatements`, is a CREATE TABLE ... AS whose
 * query starts with WITH, so its parts may write rows.
 */
export const createsTableAsWith = (statement: string): boolean =>
  CREATE_TABLE_AS_WITH.test(statement) && !NO_DATA.test(statement);

/** Whether the observer reads the rows around `statement`'s chunk. */
export const observedWrite = (statement: string): boolean =>
  writesRows(statement) || createsTableAsWith(statement);

/**
 * Whether EXPLAIN accepts `statement`, a row write: every one but TRUNCATE,
 * whose tables each get a new file node and so count as touched anyway.
 */
export const plannable = (statement: string): boolean =>
  firstWord(statement) !== "TRUNCATE";

/** What Drizzle splits a migration at; it sends each chunk as one command. */
export const BREAKPOINT = "--> statement-breakpoint";

/**
 * The observed writes of `up` that share their breakpoint chunk with another
 * statement: rows are read only between chunks, so such a write cannot be
 * checked on its own.
 */
export const writesSharingAChunk = (up: string): string[] =>
  up.split(BREAKPOINT).flatMap((chunk) => {
    const statements = splitStatements(chunk);
    return statements.length > 1 ? statements.filter(observedWrite) : [];
  });

const TRANSACTION_CONTROL = new Set([
  "ABORT",
  "BEGIN",
  "COMMIT",
  "END",
  "ROLLBACK",
  "START",
]);

/**
 * The top-level statements of `up` that would end the transaction Drizzle
 * runs it in, or open another. A `BEGIN ATOMIC` function body is among them:
 * its statements read as top-level ones, so its `END` closes a transaction.
 */
export const transactionControl = (up: string): string[] =>
  up
    .split(BREAKPOINT)
    .flatMap(splitStatements)
    .filter((statement) => TRANSACTION_CONTROL.has(firstWord(statement)));

/** Journal entries after `legacyHead`: each must ship a down file. */
export const entriesAfter = (
  journal: Journal,
  legacyHead: string,
): Journal["entries"] => {
  const legacy = journal.entries.findIndex(({ tag }) => tag === legacyHead);
  if (legacy === -1) {
    throw new Error(`legacy head ${legacyHead} is not in the journal`);
  }
  return journal.entries.slice(legacy + 1);
};

/**
 * Every way the `down/` folder can leave a migration without a checked undo
 * path: an entry after `legacyHead` with no down file, a file that names no
 * journal entry or does not parse, and a seed with no reversible down file.
 */
export const downFileViolations = (
  svc: string,
  journal: Journal,
  legacyHead: string,
  downDirFiles: readonly string[],
  read: (file: string) => string,
): string[] => {
  const violations: string[] = [];
  const dir = `services/${svc}/migrations/down`;
  const entries = new Map(journal.entries.map((entry) => [entry.tag, entry]));
  const kinds = new Map<string, DownFile["kind"] | "unparsed">();
  const seeds: string[] = [];
  for (const file of downDirFiles) {
    const match = DOWN_DIR_FILE.exec(file);
    const entry = match ? entries.get(match[1]) : undefined;
    if (match === null || entry === undefined) {
      violations.push(
        `${dir}/${file} is not <tag>.sql or <tag>.seed.sql for a journal entry`,
      );
    } else if (match[2] !== undefined) {
      seeds.push(entry.tag);
    } else {
      try {
        kinds.set(entry.tag, parseDownFile(read(file), entry.when).kind);
      } catch (e) {
        kinds.set(entry.tag, "unparsed");
        violations.push(`${dir}/${file}: ${(e as Error).message}`);
      }
    }
  }
  for (const tag of seeds) {
    const kind = kinds.get(tag);
    if (kind === undefined || kind === "irreversible") {
      violations.push(
        `${dir}/${tag}.seed.sql has no reversible ${tag}.sql to run on it`,
      );
    }
  }
  for (const { tag } of entriesAfter(journal, legacyHead)) {
    if (!kinds.has(tag)) {
      violations.push(
        `${dir}/${tag}.sql is missing: add one with the statements that reverse ${tag} (and a ${tag}.seed.sql when it changes columns or rows), or one whose first line is "-- irreversible: <what is lost>" (docs/migrations.md)`,
      );
    }
  }
  return violations;
};

export const readDownFileViolations = (svc: MigratingService): string[] =>
  downFileViolations(
    svc,
    readJournal(svc),
    LEGACY_HEAD[svc],
    listDownDir(svc),
    (file) => readFileSync(join(downDir(svc), file), "utf8"),
  );

/**
 * Writes a migrations folder under `parent` that holds only the first `count`
 * journal entries and their SQL files, so Drizzle stops after them. Returns
 * its path.
 */
export const writeMigrationsUpTo = (
  svc: MigratingService,
  count: number,
  parent: string,
): string => {
  const journal = readJournal(svc);
  const folder = join(parent, `${svc}-up-to-${count}`);
  mkdirSync(join(folder, "meta"), { recursive: true });
  const entries = journal.entries.slice(0, count);
  writeFileSync(
    join(folder, JOURNAL_PATH),
    JSON.stringify({ ...journal, entries }, null, 2),
  );
  for (const { tag } of entries) {
    copyFileSync(
      join(migrationsDir(svc), `${tag}.sql`),
      join(folder, `${tag}.sql`),
    );
  }
  return folder;
};

/** Every way the journal can make Drizzle skip, or fail to find, a migration. */
export const journalViolations = (
  svc: string,
  journal: Journal,
  sqlFiles: readonly string[],
  outOfOrder: readonly string[],
): string[] => {
  const violations: string[] = [];
  const tags = journal.entries.map((entry) => entry.tag);
  const tagSet = new Set(tags);
  const files = new Set(sqlFiles);

  for (const tag of new Set(tags.filter((t, i) => tags.indexOf(t) !== i))) {
    violations.push(`${svc}: tag ${tag} appears more than once in the journal`);
  }
  for (const tag of tagSet) {
    if (!files.has(`${tag}.sql`)) {
      violations.push(`${svc}: journal entry ${tag} has no ${tag}.sql`);
    }
  }
  for (const file of files) {
    if (!tagSet.has(file.slice(0, -".sql".length))) {
      violations.push(
        `${svc}: ${file} has no journal entry, so Drizzle never runs it`,
      );
    }
  }

  let max: { when: number; tag: string } | undefined;
  for (const { when, tag } of journal.entries) {
    const inOrder = max === undefined || when > max.when;
    if (outOfOrder.includes(tag)) {
      if (inOrder) {
        violations.push(
          `${svc}: ${tag} is listed as out of order but is not; remove the exception`,
        );
      }
    } else if (max !== undefined && !inOrder) {
      violations.push(
        `${svc}: ${tag} has when ${when}, not above ${max.when} (${max.tag}); Drizzle skips it on any database that already ran ${max.tag}`,
      );
    }
    if (max === undefined || when > max.when) {
      max = { when, tag };
    }
  }
  for (const tag of outOfOrder) {
    if (!tagSet.has(tag)) {
      violations.push(
        `${svc}: exception ${tag} is not in the journal; remove it`,
      );
    }
  }
  return violations;
};

export type MigrationsBase =
  | { ok: true; sha: string; source: string }
  | { ok: false; reason: string };

/**
 * The commit whose migrations count as applied: `MIGRATIONS_BASE_REF` when set
 * (it must then resolve), else the merge base with `origin/main`. A shallow
 * clone has neither, which callers report as a skip rather than a pass.
 */
export const resolveMigrationsBase = (
  explicit = process.env.MIGRATIONS_BASE_REF,
): MigrationsBase => {
  if (explicit) {
    try {
      const sha = git([
        "rev-parse",
        "--verify",
        "--quiet",
        `${explicit}^{commit}`,
      ]);
      return { ok: true, sha: sha.trim(), source: "MIGRATIONS_BASE_REF" };
    } catch {
      throw new Error(
        `MIGRATIONS_BASE_REF=${explicit} is not a commit in this clone; fetch full history (fetch-depth: 0)`,
      );
    }
  }
  try {
    const sha = git(["merge-base", "HEAD", "origin/main"]);
    return { ok: true, sha: sha.trim(), source: "merge base with origin/main" };
  } catch {
    return {
      ok: false,
      reason: "no merge base with origin/main (shallow or partial clone)",
    };
  }
};

/**
 * Applied migrations that differ between `baseSha` and the working tree: any
 * file under `migrations/` modified or deleted, and any base journal entry not
 * kept verbatim at the same position. Added files and appended entries pass,
 * and so does an edit under `down/`, which Drizzle never applies; a deleted or
 * renamed one does not, so an undo path cannot vanish quietly.
 */
export const appliedMigrationChanges = (
  baseSha: string,
  svc: MigratingService,
): string[] => {
  const dir = `services/${svc}/migrations`;
  const journalFile = `${dir}/${JOURNAL_PATH}`;
  const base = baseSha.slice(0, 12);
  const violations: string[] = [];

  const fields = git([
    "diff",
    "--no-ext-diff",
    "--no-renames",
    "--name-status",
    "-z",
    baseSha,
    "--",
    dir,
  ])
    .split("\0")
    .filter(Boolean);
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [status, file] = [fields[i], fields[i + 1]];
    const inDown = file.startsWith(`${dir}/down/`);
    if (
      status === "A" ||
      (status === "M" && (file === journalFile || inDown))
    ) {
      continue;
    }
    violations.push(
      inDown
        ? `${svc}: ${file} was deleted since ${base}; a down file or seed may change, never go`
        : `${svc}: ${file} ${
            status === "D" ? "was deleted" : "changed"
          } since ${base}; an applied migration must stay byte-identical`,
    );
  }

  let baseJson: string;
  try {
    baseJson = git(["show", `${baseSha}:${journalFile}`]);
  } catch {
    // The service had no migrations at base.
    return violations;
  }
  const baseJournal = parseJournal(baseJson);
  const head = readJournal(svc);
  baseJournal.entries.forEach((entry, i) => {
    if (!isDeepStrictEqual(entry, head.entries[i])) {
      violations.push(
        `${svc}: journal entry ${i} (${entry.tag}) changed since ${base}; append new entries, never edit or reorder applied ones`,
      );
    }
  });
  return violations;
};
