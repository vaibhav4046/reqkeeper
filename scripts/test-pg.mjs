// The whole existing suite, test files unchanged, with PostgreSQL behind the store.
//   REQKEEPER_PG_URL=postgres://user:password@127.0.0.1:5534/reqkeeper npm run test:pg
// `npm test` still runs every test on SQLite. The list below is what does not transfer, and why.
import { spawnSync } from "node:child_process";

const SQLITE_ONLY = {
  "these run a CLI that first checks a database FILE exists": [
    "after a human reads it and says so, the same proposal goes through",
    "a DIFFERENT conflicting log still refuses, so the review clears one transaction and not a state",
    "a conflict the scan could not name by hash cannot be cleared at all",
    "the CLI refuses anything that is not a transaction hash",
    "--release-preflight <id> --operator <who> is parsed, not ignored",
    "it refuses while the dry run may still be running, whatever the operator accepts",
    "it demands a human's name, because the release goes in the audit trail",
    "an ordinary run still drains, and says so",
    "--status names the state and what to do about it",
    "it answers without a chain, because a stuck operator may not have one",
    "a prefix of the request id finds it too",
    "an absent or empty database says so rather than printing nothing",
  ],
  "these exercise SQLite's own migration of old files": [
    "a database whose rows predate the tip table is backfilled, not accused",
    "a column added by another connection is adopted, not fought over",
  ],
  "injects its fault with a SQLite trigger; test/pg/pg-store.test.ts covers the property": [
    "a crash at the send claim leaves no attempt and keeps the preflight watched",
  ],
  "gives a whole watcher pass 500 ms, less than it takes over a network connection": [
    "a watcher does not send an approval that expired while the pass was running",
  ],
};

if (!process.env.REQKEEPER_PG_URL) {
  console.error("Set REQKEEPER_PG_URL to a disposable PostgreSQL database. Tests create schemas in it.");
  process.exit(2);
}
const skipped = Object.values(SQLITE_ONLY).flat();
for (const [why, names] of Object.entries(SQLITE_ONLY)) console.log(`not run on PostgreSQL (${names.length}): ${why}`);

const preload = new URL("../test/pg/register.mjs", import.meta.url).href;
const run = spawnSync(
  process.execPath,
  [
    "--experimental-strip-types",
    "--test",
    "--test-concurrency=4",
    ...skipped.map((name) => `--test-skip-pattern=/^${name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}$/`),
    ...process.argv.slice(2),
    "test/*.test.ts",
    "test/pg/*.test.ts",
  ],
  { stdio: "inherit", env: { ...process.env, NODE_NO_WARNINGS: "1", NODE_OPTIONS: `--import ${preload}` } },
);
process.exit(run.status ?? 1);
