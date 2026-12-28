/** What only PostgreSQL can get wrong. Needs REQKEEPER_PG_URL; run with `npm run test:pg`. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { Worker } from "node:worker_threads";

import { openPostgres, openStore, toPostgres, waitForAnswer } from "../../src/pg-store.ts";
import { Store } from "../../src/store.ts";

const URL_ = process.env.REQKEEPER_PG_URL;
const skip = URL_ ? false : "REQKEEPER_PG_URL is not set";
const fresh = () => `${URL_}?schema=only_${Math.random().toString(16).slice(2, 14)}`;

test("the SQLite spellings the store uses are translated", () => {
  assert.equal(
    toPostgres("SELECT row_version AS rowVersion FROM t WHERE a = ? AND b = ?"),
    'SELECT row_version AS "rowVersion" FROM t WHERE a = $1 AND b = $2',
  );
  assert.equal(toPostgres("INSERT OR IGNORE INTO t VALUES (?)"), "INSERT INTO t VALUES ($1) ON CONFLICT DO NOTHING");
});

test("a late wake from the call before is not taken for the answer", () => {
  // The worker thread sets the flag and then wakes the caller. The caller can see the flag, go on,
  // and start to wait for its NEXT answer before that wake arrives. The connection was then
  // abandoned at once, as if PostgreSQL had not answered. Here the late wake is sent on purpose.
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(
    `const { workerData: signal } = require("node:worker_threads");
     setTimeout(() => Atomics.notify(signal, 0), 300);
     setTimeout(() => { Atomics.store(signal, 0, 1); Atomics.notify(signal, 0); }, 600);`,
    { eval: true, workerData: signal },
  );
  worker.unref();
  assert.equal(waitForAnswer(signal, 10_000), true, "it returned before the answer was there");
});

test("the operator commands read PostgreSQL from REQKEEPER_DB, and refuse the address on the command line", { skip }, () => {
  const url = fresh();
  const store = openStore(url);
  store.importObligation({
    obligationId: "o-cli", namespace: "n", requestId: "r-cli", sourceFactsJson: "{}", sourceFactsHash: "h",
    paymentReference: "0x00000000000000bb",
  });
  store.close();
  const resolve = (args: string[], env: Record<string, string>) =>
    spawnSync(process.execPath, ["--experimental-strip-types", "scripts/resolve.ts", ...args], { encoding: "utf8", env: { ...process.env, ...env } });

  const status = resolve(["--status"], { REQKEEPER_DB: url });
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /r-cli/);

  const onTheLine = resolve([`--db=${url}`, "--status"], {});
  assert.equal(onTheLine.status, 1);
  assert.match(onTheLine.stderr, /REQKEEPER_DB variable/);
});

const obligation = (obligationId: string, requestId: string) => ({
  obligationId,
  namespace: "n",
  requestId,
  sourceFactsJson: "{}",
  sourceFactsHash: "h",
  paymentReference: "0x00000000000000aa",
});

test("a second obligation for one reference fails with the sentence settle.ts looks for", { skip }, () => {
  const store = openStore(fresh());
  store.importObligation(obligation("o1", "r1"));
  assert.throws(() => store.importObligation(obligation("o2", "r2")), /UNIQUE constraint failed: obligations.payment_reference/);
  store.close();
});

test("an audit row written inside a transaction rolls back with it", { skip }, () => {
  // PostgreSQL only warns on a nested BEGIN. Without the adapter's refusal, audit() would COMMIT
  // the outer transaction and this row would survive.
  const store = openStore(fresh());
  assert.throws(() =>
    store.tx(() => {
      store.audit("o", "a", "INSIDE", {});
      throw new Error("abort the outer transaction");
    }),
  );
  assert.equal(store.auditTrail("o").length, 0);
  store.close();
});

test("a failure at the send claim leaves no attempt and no first_send_at", { skip }, () => {
  const db = openPostgres(fresh());
  const store = new Store(db);
  store.importObligation(obligation("o1", "r1"));
  store.savePlan({
    planHash: "p", obligationId: "o1", version: 1, policyHash: "h", sourceFactsHash: "h",
    planJson: "{}", totalDebitBaseUnits: "1", expiresAt: 10_000,
  });
  store.recordApproval({ planHash: "p", obligationId: "o1", approver: "a", decision: "APPROVED", restatement: "t", now: 1 });
  store.reserveObligation("o1", "p");
  for (const state of ["VALIDATING", "AWAITING_APPROVAL", "APPROVED"] as const) store.setState("o1", state);
  const preflight = store.beginPreflight("o1", "p", 2)!;
  db.exec("CREATE FUNCTION crash() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'crash at the claim'; END $$");
  db.exec("CREATE TRIGGER crash BEFORE UPDATE OF first_send_at ON attempts FOR EACH ROW EXECUTE FUNCTION crash()");

  const attempt = { obligationId: "o1", planHash: "p", stepIndex: 0, idempotencyKey: "k", endpoint: "e", bodyJson: "{}", now: 3 };
  assert.throws(() => store.openAndClaim(attempt, preflight, 1_000, 1), /crash at the claim/);
  assert.equal(store.getAttempt(1), undefined, "the attempt must roll back with the claim");
  assert.ok(store.pendingJobKinds().includes("OBSERVE_PREFLIGHT"), "nothing would ever look at this debt again");
  assert.equal(store.getObligation("o1")?.state, "PAYMENT_PREFLIGHT");
  store.close();
});
