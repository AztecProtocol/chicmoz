import { TransactionRollbackError, sql } from "drizzle-orm";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  seedCheckpointChain,
  seededPlacement,
} from "./support/checkpoint-chain.js";
import {
  type ExplorerApiForTest,
  startExplorerApiForTest,
} from "./support/explorer-api.js";
import { chainInfoEvent } from "./support/fixtures.js";

const BLOCKS = 80_000;
const BOUND_MS = 5_000;
const TABLES = [
  "l2Block",
  "header",
  "global_variables",
  "archive",
  "last_archive",
  "l1_l2_block_proposed",
];
// Where the plans and timings are written, when set.
const OUT = process.env.CHECKPOINT_FILL_80K_OUT;

// On demand: CHECKPOINT_FILL_80K=1 yarn test:integration checkpoint-fill-80k
describe.skipIf(!process.env.CHECKPOINT_FILL_80K)(
  `the checkpoint history fill on ${BLOCKS} stored blocks`,
  () => {
    let api: ExplorerApiForTest;

    beforeAll(async () => {
      api = await startExplorerApiForTest();
    }, 300_000);

    afterAll(async () => {
      await api?.close();
    });

    it(`places every block in under ${BOUND_MS} ms, and its query plan probes the proposal key once per block before and after ANALYZE`, async () => {
      const { getDb } = await import("@chicmoz-pkg/postgres-helper");
      const db = getDb();
      const { chainInfo } = chainInfoEvent;
      const { storeChainInfo } = await import(
        "../../src/svcs/database/controllers/l2/chain-info/store.js"
      );
      await storeChainInfo(chainInfo);
      for (const table of TABLES) {
        await db.execute(
          sql`ALTER TABLE ${sql.identifier(table)} SET (autovacuum_enabled = false)`,
        );
      }
      const version = Number(chainInfo.rollupVersion);
      await seedCheckpointChain({
        version,
        blocks: BLOCKS,
        rollupAddress: chainInfo.l1ContractAddresses.rollupAddress,
      });
      const { applyFillSettings, fillCheckpoints, fillStatement } =
        await import(
          "../../src/svcs/database/controllers/l2-checkpoint/place.js"
        );
      const { withChainLock } = await import(
        "../../src/svcs/database/controllers/chain-lock.js"
      );

      const statistics = async () =>
        (
          await db.execute<{ rows: number }>(
            sql`SELECT count(*)::int AS rows FROM pg_stats WHERE schemaname = 'public' AND tablename IN (${sql.join(
              TABLES.map((t) => sql`${t}`),
              sql`, `,
            )})`,
          )
        ).rows[0].rows;
      // EXPLAIN ANALYZE runs the UPDATE: the transaction rolls it back.
      const explained = async () => {
        let plan = "";
        await db
          .transaction(async (tx) => {
            await applyFillSettings(tx);
            const { rows } = await tx.execute(
              sql`EXPLAIN (ANALYZE, BUFFERS) ${fillStatement()}`,
            );
            plan = rows.map((r) => String(r["QUERY PLAN"])).join("\n");
            tx.rollback();
          })
          .catch((e: unknown) => {
            if (!(e instanceof TransactionRollbackError)) {
              throw e;
            }
          });
        return plan;
      };
      const executionMs = (plan: string) =>
        Number(/Execution Time: ([\d.]+) ms/.exec(plan)?.[1]);
      // Every access to the proposal table is a probe of its primary key.
      const proposalAccess = (plan: string) =>
        plan
          .split("\n")
          .filter((line) => line.includes("l1_l2_block_proposed"))
          .map((line) =>
            line
              .trim()
              .replace(/\(cost=.*$/, "")
              .trim(),
          );

      // The UPDATE's own time, the write: the rest of a plan's time derives
      // the labels.
      const writeMs = (plan: string) =>
        Number(
          /Update on "l2Block" b\s+\(cost=[^)]*\) \(actual time=[\d.]+\.\.([\d.]+)/.exec(
            plan,
          )?.[1],
        );

      expect(await statistics()).toBe(0);
      const before = await explained();
      // A rolled-back UPDATE leaves a dead row version per block behind.
      await db.execute(sql`VACUUM`);
      await db.execute(sql`ANALYZE`);
      expect(await statistics()).toBeGreaterThan(0);
      const after = await explained();
      await db.execute(sql`VACUUM`);

      const started = performance.now();
      const summary = await withChainLock((dbTx) => fillCheckpoints(dbTx));
      const elapsed = performance.now() - started;

      const {
        rows: [{ differing }],
      } = await db.execute<{ differing: number }>(
        sql`SELECT count(*)::int AS differing FROM "l2Block" b JOIN ${seededPlacement(BLOCKS)} t ON t.height = b.height WHERE b.version = ${version} AND (b.checkpoint_number IS DISTINCT FROM t.checkpoint_number OR b.index_within_checkpoint IS DISTINCT FROM t.index_within_checkpoint)`,
      );
      if (OUT) {
        writeFileSync(join(OUT, "fill-80k-plan-before-analyze.txt"), before);
        writeFileSync(join(OUT, "fill-80k-plan-after-analyze.txt"), after);
        writeFileSync(
          join(OUT, "fill-80k-timing.txt"),
          `${JSON.stringify(
            {
              blocks: BLOCKS,
              explainBeforeAnalyzeMs: executionMs(before),
              writeBeforeAnalyzeMs: writeMs(before),
              explainAfterAnalyzeMs: executionMs(after),
              writeAfterAnalyzeMs: writeMs(after),
              fillMs: Math.round(elapsed),
              summary,
              differing,
            },
            null,
            2,
          )}\n`,
        );
      }

      expect(summary).toMatchObject({ written: BLOCKS, canonical: BLOCKS });
      expect(differing).toBe(0);
      // The time bound is the real fill's: EXPLAIN ANALYZE adds its own
      // instrumentation, so its times are only written out.
      expect(elapsed).toBeLessThan(BOUND_MS);
      for (const plan of [before, after]) {
        expect(new Set(proposalAccess(plan))).toEqual(
          new Set([
            "->  Index Scan using block_proposal on l1_l2_block_proposed p",
          ]),
        );
        expect(plan).toMatch(
          new RegExp(
            `Index Scan using block_proposal on l1_l2_block_proposed p\\s+\\(cost=[^)]*\\) \\(actual time=[^)]* rows=\\d+ loops=${BLOCKS}\\)`,
          ),
        );
      }
    }, 300_000);
  },
);
