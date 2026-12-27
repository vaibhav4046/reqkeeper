/**
 * One invoice. N workers. One payment.
 *
 *   npm run race                 50 workers, fixture mode
 *   npm run race -- --workers 10   (weaker; refused unless --force, see below)
 *   npm run race -- --json       artifact only, for scripting
 *
 * N independent Node processes — own process, own SQLite connection, no shared memory — all
 * settle the SAME Request obligation against one database file, released from a barrier onto
 * the same millisecond. Success is exactly one payment.
 *
 * What this proves, precisely, because the distinction is the whole point:
 *
 * The idempotency key is `sha256("reqkeeper.step.v1:" + obligationId:planHash:stepIndex)`. It
 * has no session, clock or random input, so every worker computes the SAME key. If this run
 * only ever demonstrated that KeeperHub refuses a duplicate key, it would prove KeeperHub's
 * cache works and say nothing about ReqKeeper. So the fixture counts EVERY non-simulate POST
 * that arrives, whatever key it carries, and reports the deduplicated ones separately:
 *
 *   posts        calls that reached the provider at all
 *   dedupedByKey calls the provider recognised as a replay and answered from cache
 *   broadcasts   posts - dedupedByKey, the ones that would have moved money
 *
 * `broadcasts: 1` is the claim. `posts: 1` is the stronger result this design is going for:
 * the losing workers never reached the provider, because the reservation and the compare-and-set
 * stopped them locally. A run where `posts` equals the worker count and `dedupedByKey` carries
 * the difference would mean exactly-once was KeeperHub's doing, not ours — and the artifact
 * would show it rather than hide it.
 *
 * The second wave re-runs every worker after the first has fully exited, against the same
 * database. Nothing is retried, nothing is sent, and the obligation is already settled: the
 * expected result is `sends: 0`, which is the 24-hour-window claim in miniature — the defence
 * is durable local state, not a provider cache that eventually forgets.
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_RPC, EVENT_TOPIC, findPaymentByReference, referenceTopic } from "../src/chain.ts";
import { ERC20_FEE_PROXY } from "../src/plan.ts";
import { fetchInvoice } from "../src/request.ts";
import { KeeperHubFixture, type FixtureCounters } from "./fixture-keeperhub.ts";

const argv = process.argv.slice(2);
const flag = (name: string, fallback: number): number => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? Number(argv[i + 1]) : fallback;
};
const SPLIT_LINES = new RegExp(String.fromCharCode(13) + "?" + String.fromCharCode(10));
const LIVE = argv.includes("--live");

// `.env` is read only for a live run, and only for the credential. The fixture path must stay
// runnable on a clean clone with no file and no key — that is what makes it the CI mode.
if (LIVE && existsSync(".env")) {
  for (const line of readFileSync(".env", "utf8").split(SPLIT_LINES)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
}
// Fewer workers live, deliberately. If the invariant ever failed, every extra worker is another
// real payment, so the blast radius of a bug is bounded by the smallest N that still races.
const WORKERS = flag("workers", LIVE ? 3 : 50);
const JSON_ONLY = argv.includes("--json");
// The same race with every worker on one PostgreSQL database instead of one SQLite file.
const PG = argv[argv.indexOf("--store") + 1] === "postgres";
const PG_URL = process.env.REQKEEPER_PG_URL;
if (PG && (LIVE || !PG_URL)) {
  console.error("--store postgres needs REQKEEPER_PG_URL, and is fixture only.");
  process.exit(2);
}
// The recorded artifact describes the SQLite run. Other runs print their numbers and keep no file.
const WRITE = !PG && !argv.includes("--no-write");
const OUT = LIVE ? "docs/evidence/race-live.json" : "docs/evidence/race.json";

const PAYEE = "0xc43d766CB7c48B9B198db87441b97c09e81717A1";
const AMOUNT = "1000000000000000000";
const CHILD = new URL("race-child.ts", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");

interface WorkerLine {
  pid: number;
  startOrder: number;
  state: string;
  refusal: string | null;
  providerWriteIssued: boolean;
  txHash: string | null;
  lateAtBarrier?: boolean;
  planHash?: string | null;
}

/** Every fee-proxy event carrying this reference. One event is one payment. */
async function countPaymentsOnChain(reference: string, fromBlock?: number): Promise<number> {
  const res = await fetch(DEFAULT_RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_getLogs",
      params: [
        {
          address: ERC20_FEE_PROXY,
          topics: [EVENT_TOPIC, referenceTopic(reference)],
          fromBlock: `0x${Math.max(0, fromBlock ?? 0).toString(16)}`,
          toBlock: "latest",
        },
      ],
    }),
  });
  const body = (await res.json()) as { result?: unknown[] };
  return Array.isArray(body.result) ? body.result.length : -1;
}

function runWorker(db: string, fx: KeeperHubFixture, requestId: string, reference: string, startAt: number, order: number): Promise<WorkerLine> {
  return new Promise((resolve) => {
    const kid = spawn(
      process.execPath,
      ["--experimental-strip-types", CHILD, db, LIVE ? "LIVE" : fx.baseUrl, LIVE ? DEFAULT_RPC : fx.rpcUrl, requestId, reference, payee, AMOUNT, String(startAt), String(order)],
      { env: { ...process.env, NODE_NO_WARNINGS: "1" } },
    );
    let out = "";
    let err = "";
    kid.stdout.on("data", (c) => (out += c));
    kid.stderr.on("data", (c) => (err += c));
    kid.on("close", (code, signal) => {
      const line = out.trim().split("\n").filter(Boolean).pop() ?? "";
      try {
        resolve(JSON.parse(line) as WorkerLine);
      } catch {
        // A worker that produced no parseable line still has to appear in the artifact. A run
        // that silently drops workers can report "one payment" by losing the evidence.
        // Record how it died. A worker SIGKILLed by the kernel (out of memory on a small box) leaves
        // no stdout and no stderr; a worker that threw leaves a stack. The artifact says which.
        const exit = `exit code=${code} signal=${signal}`;
        const detail = (out || err).trim().slice(0, 120);
        resolve({ pid: -1, startOrder: order, state: "NO_OUTPUT", refusal: detail ? `${exit}: ${detail}` : exit, providerWriteIssued: false, txHash: null });
      }
    });
  });
}

async function wave(db: string, fx: KeeperHubFixture, requestId: string, reference: string, label: string): Promise<{ label: string; workers: WorkerLine[]; counters: FixtureCounters }> {
  const before = fx.counters();
  // Every worker is spawned first and only then released, so "concurrent" is a fact about the
  // run rather than a hope. Spawning them one at a time measures nothing.
  // A PostgreSQL worker takes longer to open than a SQLite one, so its barrier is further away.
  const startAt = Date.now() + 400 + WORKERS * (PG ? 250 : 12);
  const workers = await Promise.all(
    Array.from({ length: WORKERS }, (_, i) => runWorker(db, fx, requestId, reference, startAt, i)),
  );
  const after = fx.counters();
  return {
    label,
    workers: workers.sort((a, b) => a.startOrder - b.startOrder),
    counters: {
      posts: after.posts - before.posts,
      dedupedByKey: after.dedupedByKey - before.dedupedByKey,
      broadcasts: after.broadcasts - before.broadcasts,
      simulates: after.simulates - before.simulates,
      distinctKeys: after.distinctKeys,
    },
  };
}

/**
 * Recompute a live artifact's totals from the chain, without re-racing.
 *
 *   npm run race -- --recount
 *
 * The first live run shipped with the FIXTURE's counters, which are all zero live because
 * nothing reaches the fixture — so a correct run was described by numbers that meant nothing,
 * and the gate failed on its own bookkeeping. The obvious repair is to run it again, and that
 * is not available: the invoice is now paid, and paying a second one to fix a reporting bug
 * would be this project doing the exact thing it exists to prevent.
 *
 * So the totals are recomputed from the chain and the worker lines are preserved verbatim. The
 * artifact records that this happened and why. Hand-editing the file would have produced the
 * same bytes and none of the accountability.
 */
if (argv.includes("--recount")) {
  const prior = JSON.parse(readFileSync(OUT, "utf8")) as {
    generatedAt: string;
    workers: number;
    reference?: string;
    invoice?: { reference?: string; anchorBlock?: number };
    totals: Record<string, number>;
    waves: Array<{ label: string; workers: WorkerLine[] }>;
  };
  const ref = prior.invoice?.reference ?? prior.reference;
  if (!ref) {
    console.error("--recount needs a reference in the artifact.");
    process.exit(2);
  }
  const from = prior.invoice?.anchorBlock ? prior.invoice.anchorBlock - 10 : undefined;
  const payments = await countPaymentsOnChain(ref, from);
  const hashesSeen = new Set(prior.waves.flatMap((w) => w.workers.map((x) => x.txHash).filter(Boolean) as string[]));
  const recounted = {
    ...prior,
    // The run predates the LIVE mode tag as well; it raced against the real platform.
    mode: "LIVE" as const,
    chainId: 11155111,
    recountedAt: new Date().toISOString(),
    recountNote:
      "Totals recomputed from the chain. The original run recorded the fixture's counters, " +
      "which are zero in live mode because no call reaches the fixture. The worker lines below " +
      "are exactly as the processes reported them and have not been touched.",
    totals: {
      ...prior.totals,
      broadcasts: payments,
      duplicates: Math.max(0, payments - 1),
      distinctTransactions: hashesSeen.size,
      postsReachingTheProvider: -1,
      dedupedByKey: -1,
    },
  };
  writeFileSync(OUT, `${JSON.stringify(recounted, null, 2)}
`);
  console.log(`
  recounted from the chain: ${payments} payment(s) carrying ${ref}
  written to ${OUT}
`);
  // Let libuv finish closing the fetch handles before exiting. Calling process.exit while one
  // is mid-close trips an assertion in src/win/async.c on Windows — after the work is done and
  // the file is written, so it is noise, but noise on a verification tool reads as a failure.
  process.exitCode = payments === 1 ? 0 : 1;
  await new Promise((r) => setTimeout(r, 50));
  process.exit(process.exitCode);
}

const fx = new KeeperHubFixture();
await fx.start();

const dir = mkdtempSync(join(tmpdir(), "rk-race-"));
const db = PG ? `${PG_URL}?schema=race_${Date.now().toString(16)}` : join(dir, "race.sqlite");

let requestId: string;
let reference: string;
let payee = PAYEE;
let liveAnchorBlock = 0;

if (LIVE) {
  // --- the live run, and the four things it refuses to do without --------------
  //
  // This spends. Every precondition below is checked against Request and against the chain
  // rather than against a file, because the file being wrong is precisely the failure this
  // project exists to catch, and "the artifact said it was unpaid" is not a reason to pay.
  if (!process.env.KEEPERHUB_API_KEY) {
    console.error("--live needs KEEPERHUB_API_KEY.");
    process.exit(2);
  }
  const wanted = argv[argv.indexOf("--request-id") + 1];
  if (!wanted || wanted.startsWith("--")) {
    console.error("--live needs --request-id <id>.");
    console.error("It will not pick an invoice for you.");
    process.exit(2);
  }

  // 1. the invoice is real, and its reference is DERIVED, not taken from anywhere
  const invoice = await fetchInvoice(wanted);
  requestId = invoice.requestId;
  reference = invoice.paymentReference;
  payee = invoice.payee;
  if (invoice.invoiceBaseUnits !== AMOUNT) {
    console.error(`refusing: invoice is ${invoice.invoiceBaseUnits}, not ${AMOUNT}.`);
    process.exit(2);
  }

  // 2. it is UNPAID, scanned from its own anchor block — an invoice cannot have been paid
  //    before it existed, so that window is complete for this question.
  liveAnchorBlock = invoice.anchor?.blockNumber ?? 0;
  const from = liveAnchorBlock - 10;
  const seen = await findPaymentByReference(reference, { fromBlock: from > 0 ? from : undefined });
  if (seen.found) {
    console.error(`refusing: ${reference} already paid by ${seen.txHash}.`);
    process.exit(2);
  }

  console.log(`
  LIVE — real KeeperHub, real Sepolia, real money.`);
  console.log(`  invoice   ${requestId.slice(0, 30)}…`);
  console.log(`  reference ${reference}  (derived from the invoice, not read from a file)`);
  console.log(`  payee     ${payee}`);
  console.log(`  unpaid    scanned ${seen.scannedBlocks} blocks from its anchor, no payment found`);
  console.log(`  workers   ${WORKERS} — if the invariant fails, that is ${WORKERS} FAU, not ${WORKERS * 10}
`);
} else {
  const stamp = Date.now().toString(16);
  requestId = `01race${stamp}`;
  reference = `0x${stamp.padStart(16, "0").slice(-16)}`;
}

const first = await wave(db, fx, requestId, reference, "first wave");
// Live, the chain is the counter, so it is read between the waves as well — otherwise the
// second-wave claim ("same plan, same key, after every process exited, sends nothing") would be
// carried by a fixture counter that saw no traffic at all.
const paymentsAfterFirstWave = LIVE ? await countPaymentsOnChain(reference, liveAnchorBlock - 10) : -1;
const second = await wave(db, fx, requestId, reference, "second wave");

const settled = first.workers.filter((w) => w.state === "SETTLED" && w.refusal === null).length;
const hashes = new Set(first.workers.map((w) => w.txHash).filter(Boolean) as string[]);

/**
 * How many payments actually happened.
 *
 * In fixture mode the server counted every call that reached it, which is the strongest
 * available answer. Live, there is no such counter — the calls go to KeeperHub — and the first
 * live run shipped with the fixture's counters, which were all zero because nothing reached the
 * fixture. The run itself was correct; the number describing it was meaningless.
 *
 * The chain is the counter. One fee-proxy event carrying this reference is one payment, and it
 * is the same query Request's own detection runs. A worker claiming `providerWriteIssued` is
 * corroborating evidence, never the count: a process that died mid-send would not be there to
 * claim anything, and the payment would still have happened.
 */
let onChainPayments = -1;
if (LIVE) {
  const anchorFrom = liveAnchorBlock > 0 ? liveAnchorBlock - 10 : undefined;
  const events = await countPaymentsOnChain(reference, anchorFrom);
  onChainPayments = events;
}
const totalBroadcasts = LIVE ? onChainPayments : first.counters.broadcasts + second.counters.broadcasts;

const artifact = {
  generatedAt: new Date().toISOString(),
  mode: LIVE ? ("LIVE" as const) : ("FIXTURE" as const),
  chainId: 11155111,
  // Written per mode, like every other mode-dependent field here. It was not, and a LIVE artifact
  // carried the fixture's sentence -- describing counters that are the -1 sentinel three lines
  // above it, in a run where no fixture existed to count anything. A reviewer found it.
  note: LIVE
    ? "N independent processes, one SQLite file, one Request obligation, released from a barrier, " +
      "against the real KeeperHub API and real Sepolia. No fixture ran, so the provider-side " +
      "counters are the -1 sentinel rather than 0: nothing counted them. The chain is the counter " +
      "here -- one fee-proxy event carrying this reference is one payment."
    : "N independent processes, one SQLite file, one Request obligation, released from a barrier. " +
      "The fixture counts every non-simulate POST regardless of idempotency key, and reports the " +
      "deduplicated ones separately, so the result cannot be KeeperHub's cache taking the credit. " +
      "No chain saw this run and the transaction hashes in it are synthetic.",
  workers: WORKERS,
  invoice: { requestId, reference, payee, anchorBlock: liveAnchorBlock },
  // Derivations for the totals whose names do not point at a row field. The nested shape is the
  // reason: a race counts inside `waves[].counters` and `waves[].workers`, so a checker matching
  // summary keys against row fields can see none of it. Only the numbers that ARE a function of
  // the rows are declared -- `duplicates` is arithmetic over a total, and in live mode
  // `postsReachingTheProvider` and `dedupedByKey` are the -1 sentinel, so neither is claimed here.
  // Why the five above cannot be derived in LIVE mode, stated in the artifact rather than left
  // to a reader. `verify:all` FAILS on a summary number that is neither recomputable from rows nor
  // explained here -- it used to list them inside a passing check, which is how twelve of them sat
  // unexamined.
  ...(LIVE
    ? {
        underivableTotals: {
          broadcasts:
            "Recounted from the chain by `npm run race -- --recount`, not from the worker rows: a " +
            "worker reports what it was told, and what this number must count is fee-proxy events " +
            "carrying this reference.",
          postsReachingTheProvider:
            "The -1 sentinel. No fixture ran in this mode, so nothing counted calls reaching the " +
            "provider. 0 would read as \"nothing reached it\", which is a claim this run cannot make.",
          dedupedByKey:
            "The -1 sentinel, same reason: with no fixture there is nothing to observe KeeperHub's " +
            "own idempotency cache absorbing, and 0 would assert that it absorbed nothing.",
          duplicates:
            "Derived from the chain recount (max(0, payments - 1)), not from the rows, for the same " +
            "reason as `broadcasts`.",
          secondWaveBroadcasts:
            "The second wave's worker rows record refusals, not sends; this is the chain recount of " +
            "that window. Zero means the chain showed nothing new, which the rows cannot establish.",
        },
      }
    : {}),
  totalsFrom: {
    // First wave only, and that is the point of the metric: the second wave exists to show that
    // nothing happens in it, so folding it in would count the proof as part of the claim.
    settled: {
      from: "waves[0].workers",
      count: true,
      where: [{ field: "state", equals: "SETTLED" }, { field: "refusal", equals: null }],
    },
    distinctTransactions: { from: "waves[0].workers", distinct: "txHash" },
    ...(LIVE
      ? {}
      : {
          broadcasts: { from: "waves", sum: "counters.broadcasts" },
          postsReachingTheProvider: { from: "waves", sum: "counters.posts" },
          dedupedByKey: { from: "waves", sum: "counters.dedupedByKey" },
          secondWaveBroadcasts: { from: "waves", sum: "counters.broadcasts", where: { field: "label", equals: "second wave" } },
          // `max(0, broadcasts - 1)`: a function of an aggregate rather than an aggregate. A
          // reviewer set this exact field from 0 to 5 and watched verify:all exit 0, on the field
          // README cites as its example of a tampered summary being caught.
          duplicates: { from: "waves", sum: "counters.broadcasts", minus: 1, floorAt: 0 },
        }),
  },
  totals: {
    broadcasts: totalBroadcasts,
    // Live, these are not measurable from here: the calls go to KeeperHub, not to a counter we
    // own. Reported as -1 rather than 0, because 0 would read as "nothing reached the provider"
    // — a claim this run cannot make and which would be the strongest claim on the page.
    postsReachingTheProvider: LIVE ? -1 : first.counters.posts + second.counters.posts,
    dedupedByKey: LIVE ? -1 : first.counters.dedupedByKey + second.counters.dedupedByKey,
    settled,
    distinctTransactions: hashes.size,
    duplicates: Math.max(0, totalBroadcasts - 1),
    secondWaveBroadcasts: LIVE ? Math.max(0, onChainPayments - paymentsAfterFirstWave) : second.counters.broadcasts,
  },
  waves: [first, second],
  executions: fx.executions,
};

// A run with fewer workers proves strictly less than the recorded one, and this file is what
// README.md, docs/TRUTH.md and the console all cite. CI ran `npm run race` at the old default of
// 10 and overwrote the 50-worker artifact on every push, quietly demoting the headline claim
// while every check still reported green. Evidence may be replaced by evidence at least as
// strong, or by someone who passes --force and has therefore said out loud that they mean it.
if (WRITE && existsSync(OUT) && !argv.includes("--force")) {
  const prior = JSON.parse(readFileSync(OUT, "utf8")) as { workers?: number };
  if (typeof prior.workers === "number" && prior.workers > WORKERS) {
    console.error("");
    console.error(`  refusing to overwrite ${OUT}: it records ${prior.workers} workers, this run had ${WORKERS}.`);
    console.error(`  Re-run with --workers ${prior.workers}, or pass --force to record the weaker run anyway.`);
    console.error("");
    await fx.stop();
    rmSync(dir, { recursive: true, force: true });
    process.exit(2);
  }
}

if (WRITE) {
  mkdirSync("docs/evidence", { recursive: true });
  writeFileSync(OUT, `${JSON.stringify(artifact, null, 2)}\n`);
}
await fx.stop();
rmSync(dir, { recursive: true, force: true });

if (JSON_ONLY) {
  console.log(JSON.stringify(artifact.totals));
} else {
  const t = artifact.totals;
  console.log(`\n  1 invoice. ${WORKERS} workers. ${t.broadcasts} payment${t.broadcasts === 1 ? "" : "s"}.\n`);
  const row = (k: string, v: string | number, why: string) =>
    console.log(`  ${k.padEnd(30)} ${String(v).padStart(4)}   ${why}`);
  row("payments broadcast", t.broadcasts, "calls that would have moved money");
  row("posts reaching the provider", t.postsReachingTheProvider, "the losers never got this far");
  row("deduped by idempotency key", t.dedupedByKey, "KeeperHub's cache was not what stopped them");
  row("workers reporting SETTLED", t.settled, `of ${WORKERS}`);
  row("distinct transactions", t.distinctTransactions, "one debt, one transaction");
  row("duplicate payments", t.duplicates, "the number this project exists to keep at zero");
  row("second wave broadcasts", t.secondWaveBroadcasts, "same plan, same key, after every process exited");

  const tally = new Map<string, number>();
  for (const w of [...first.workers, ...second.workers]) {
    const k = `${w.state}${w.refusal ? ` / ${w.refusal.split(":")[0]}` : ""}`;
    tally.set(k, (tally.get(k) ?? 0) + 1);
  }
  console.log("\n  how each worker finished");
  for (const [k, n] of [...tally.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`    x${String(n).padStart(3)}  ${k}`);
  }
  const late = [...first.workers, ...second.workers].filter((w) => w.lateAtBarrier).length;
  console.log(`\n  store: ${PG ? "PostgreSQL" : "SQLite"}; workers that opened after the barrier: ${late}`);
  console.log(WRITE ? `  written to ${OUT}\n` : "  no artifact written\n");
}

// The exit code is the gate. A run that cannot say "one payment" must not be green.
const ok = artifact.totals.broadcasts === 1 && artifact.totals.duplicates === 0 && artifact.totals.secondWaveBroadcasts === 0;
if (!ok) {
  console.error(
    `RACE FAILED: broadcasts=${artifact.totals.broadcasts} duplicates=${artifact.totals.duplicates} ` +
      `secondWave=${artifact.totals.secondWaveBroadcasts}\n`,
  );
}
process.exit(ok ? 0 : 1);
