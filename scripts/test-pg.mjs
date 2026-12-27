// The whole existing suite, unchanged, with PostgreSQL behind the store.
//   REQKEEPER_PG_URL=postgres://user:password@127.0.0.1:5534/reqkeeper npm run test:pg
import { spawnSync } from "node:child_process";

if (!process.env.REQKEEPER_PG_URL) {
  console.error("Set REQKEEPER_PG_URL to a disposable PostgreSQL database. Tests create schemas in it.");
  process.exit(2);
}
const preload = new URL("../test/pg/register.mjs", import.meta.url).href;
const run = spawnSync(
  process.execPath,
  ["--experimental-strip-types", "--test", "--test-concurrency=4", ...process.argv.slice(2), "test/*.test.ts", "test/pg/*.test.ts"],
  { stdio: "inherit", env: { ...process.env, NODE_NO_WARNINGS: "1", NODE_OPTIONS: `--import ${preload}` } },
);
process.exit(run.status ?? 1);
