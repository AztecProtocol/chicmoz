import { runMigrationDown } from "@chicmoz-pkg/postgres-helper";

await runMigrationDown(process.argv.slice(2));
