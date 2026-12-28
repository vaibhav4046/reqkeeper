/**
 * The retry benchmark: what happens when an agent that retries meets a network that fails.
 *
 *   REQKEEPER_PG_URL=postgres://user:password@127.0.0.1:5534/reqkeeper npm run bench
 *
 * Needs JAVA_HOME (21) and the built service: `cd reserve-once && ./gradlew bootJar`.
 *
 * Three parts, against a SIMULATED device that this script runs and that counts each execution:
 *
 *   1. Scenarios. Named failures, each with the one result that is correct.
 *   2. Long jobs. A scripted agent does jobs of many steps. It retries, it sends a step twice at
 *      the same time, and it loses its memory and does a whole job again. The same seeded faults
 *      hit a client that only retries, and a client that goes through reserve-once.
 *   3. Cost. Latency and rate with no fault, direct and through the service.
 *
 * The agent is a program, not a language model. The device does not remove duplicates. A device
 * that does remove them protects the retry-only client too.
 *
 * Writes docs/evidence/bench.json (not with --no-write). Exits 1 if reserve-once ran a command
 * twice, gave an answer that the device contradicts, or failed a scenario. Speed never fails it.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { cpus, platform, release } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const JAR = join(ROOT, "reserve-once/build/libs/reserve-once.jar");
const PG_URL = process.env.REQKEEPER_PG_URL;
if (!PG_URL || !process.env.JAVA_HOME || !existsSync(JAR)) {
  console.error("Needs REQKEEPER_PG_URL, JAVA_HOME (21) and reserve-once/build/libs/reserve-once.jar.");
  process.exit(2);
}

const SEEDS = [2026, 2027, 2028];
const JOBS = 20;
const STEPS = 10;
const RETRIES = 3;
const PARALLEL_JOBS = 10;
const SEND_TIMEOUT_MS = 1000;
const TTL_SECONDS = 5;
const DEVICE_PORT = 8232;
const APP_PORT = 8231;
const DEVICE = `http://127.0.0.1:${DEVICE_PORT}`;
const APP = `http://127.0.0.1:${APP_PORT}`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A number in [0, 1) that depends only on its parts, so a run can be repeated. */
const draw = (...parts: Array<string | number>) => createHash("sha256").update(parts.join("|")).digest().readUInt32BE(0) / 2 ** 32;

// --- the SIMULATED device --------------------------------------------------

type Fault = "OK" | "LOST_AFTER" | "LOST_BEFORE" | "ERROR_AFTER" | "SLOW_AFTER" | "ODD_AFTER" | "REFUSE";

/** The share of deliveries that get each fault in the long jobs. The rest are OK. */
const FAULTS: Array<[Fault, number]> = [
  ["LOST_AFTER", 0.07],
  ["LOST_BEFORE", 0.05],
  ["ERROR_AFTER", 0.04],
  ["SLOW_AFTER", 0.03],
  ["ODD_AFTER", 0.02],
  ["REFUSE", 0.04],
];

/** key -> the number of times the device did the action. This is the truth that both clients are judged by. */
const runs = new Map<string, number>();
const deliveries = new Map<string, number>();
/** What the device can still tell about. A restart empties it, and `runs` keeps the truth. */
const journal = new Set<string>();
let journalStartedAt = new Date().toISOString();
let plan: (key: string, delivery: number) => Fault = () => "OK";

function reply(res: ServerResponse, status: number, body: object) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function read(req: IncomingMessage): Promise<Record<string, string>> {
  let text = "";
  for await (const chunk of req) text += chunk;
  return JSON.parse(text) as Record<string, string>;
}

const device = createServer(async (req, res) => {
  if (req.method === "GET") {
    const key = req.url!.split("/").pop()!;
    return reply(res, 200, {
      executed: journal.has(key),
      executionId: journal.has(key) ? `dev-${key.slice(0, 12)}` : null,
      deviceTime: new Date().toISOString(),
      journalStartedAt,
    });
  }
  const command = await read(req);
  const key = command.commandKey!;
  const delivery = (deliveries.get(key) ?? 0) + 1;
  deliveries.set(key, delivery);
  if (command.validUntil && new Date() > new Date(command.validUntil)) return reply(res, 422, { executed: false });
  const fault = plan(key, delivery);
  if (fault === "REFUSE") return reply(res, 422, { executed: false });
  if (fault === "LOST_BEFORE") return void req.socket.destroy();
  runs.set(key, (runs.get(key) ?? 0) + 1);
  journal.add(key);
  if (fault === "LOST_AFTER") return void req.socket.destroy();
  if (fault === "ERROR_AFTER") return reply(res, 500, { error: "simulated" });
  if (fault === "ODD_AFTER") return reply(res, 200, { hello: "simulated" });
  if (fault === "SLOW_AFTER") await sleep(SEND_TIMEOUT_MS * 2);
  reply(res, 200, { status: "completed", executionId: `dev-${key.slice(0, 12)}` });
});

// --- the service ------------------------------------------------------------

// A database of its own, made again for each run, so that no row from before changes a count.
const admin = new pg.Client({ connectionString: PG_URL });
await admin.connect();
await admin.query("DROP DATABASE IF EXISTS reserve_bench WITH (FORCE)");
await admin.query("CREATE DATABASE reserve_bench");
await admin.end();
const url = new URL(PG_URL);
const benchUrl = new URL(PG_URL);
benchUrl.pathname = "/reserve_bench";

let app: ChildProcess | undefined;
process.on("exit", () => app?.kill("SIGKILL"));

async function startApp(): Promise<void> {
  app = spawn(join(process.env.JAVA_HOME!, "bin/java"), ["-Xmx256m", "-jar", JAR], {
    env: {
      ...process.env,
      PORT: String(APP_PORT),
      RK_DB_URL: `jdbc:postgresql://${url.host}/reserve_bench`,
      RK_DB_USER: decodeURIComponent(url.username),
      RK_DB_PASSWORD: decodeURIComponent(url.password),
      RK_RATE_LIMIT: "0",
      RK_API_TOKEN: "",
      RK_DB_POOL: "10",
      RK_COMMAND_URL: `${DEVICE}/commands`,
      RK_JOURNAL_URL: `${DEVICE}/journal`,
      RK_SEND_TIMEOUT: `${SEND_TIMEOUT_MS}ms`,
      RK_CLOCK_SKEW: "0s",
      RK_RESOLVE_INTERVAL: "500ms",
    },
    stdio: "ignore",
  });
  for (const deadline = Date.now() + 60_000; Date.now() < deadline; await sleep(200)) {
    if ((await fetch(`${APP}/api/commands`).catch(() => undefined))?.ok) return;
  }
  throw new Error("the service did not start");
}

async function killApp(): Promise<void> {
  const child = app!;
  app = undefined;
  await new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.kill("SIGKILL");
  });
}

const db = new pg.Client({ connectionString: benchUrl.href });

/** The same framing the service uses (CommandService.framedHash). */
const commandKey = (id: string) => createHash("sha256").update(`reqkeeper.command.v1:7:battery:${id.length}:${id}`).digest("hex");

interface Answer {
  status: number;
  state: string;
}

/** One call to reserve-once. A failed call gives status 0, as a client would see it. */
async function submit(id: string, powerKw = 5): Promise<Answer> {
  try {
    const res = await fetch(`${APP}/api/commands`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ commandId: id, batteryId: "sim-battery-1", action: "CHARGE", powerKw, ttlSeconds: TTL_SECONDS }),
    });
    const body = (await res.json()) as { state?: string };
    return { status: res.status, state: body.state ?? "" };
  } catch {
    return { status: 0, state: "" };
  }
}

/** One direct call to the device, as a client with no reservation makes it. True means "it said yes". */
async function direct(id: string): Promise<boolean> {
  try {
    const res = await fetch(`${DEVICE}/commands`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ commandKey: commandKey(id) }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    return res.ok && ((await res.json()) as { status?: string }).status === "completed";
  } catch {
    return false;
  }
}

const state = async (id: string): Promise<string> =>
  (await db.query("SELECT state FROM commands WHERE command_id = $1", [id])).rows[0]?.state ?? "NONE";

/** Waits until no command can change by itself: the resolver has finished with what it can prove. */
async function settle(ms = (TTL_SECONDS + 15) * 1000): Promise<void> {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(250)) {
    const open = await db.query("SELECT count(*)::int AS n FROM commands WHERE state IN ('RESERVED', 'SENDING', 'UNKNOWN')");
    if (open.rows[0].n === 0) return;
  }
}

// --- part 1: scenarios ------------------------------------------------------

interface Scenario {
  name: string;
  expected: string;
  got: string;
  runs: number;
  passed: boolean;
}

const scenarios: Scenario[] = [];
let serial = 0;

async function scenario(name: string, fault: Fault, expected: { state: string; runs: number }, act: (id: string) => Promise<string | void>) {
  const id = `scenario-${++serial}`;
  plan = () => fault;
  const said = await act(id);
  const got = said ?? (await state(id));
  const ran = runs.get(commandKey(id)) ?? 0;
  scenarios.push({ name, expected: `${expected.state}, ran ${expected.runs}`, got: `${got}, ran ${ran}`, runs: ran, passed: got === expected.state && ran === expected.runs });
}

async function once(id: string): Promise<void> {
  await submit(id);
  await settle();
}

async function runScenarios(): Promise<void> {
  await scenario("the same command sent twice at the same time", "OK", { state: "SUCCEEDED", runs: 1 }, async (id) => {
    await Promise.all([submit(id), submit(id)]);
  });
  await scenario("50 agents send one command at the same time", "OK", { state: "SUCCEEDED", runs: 1 }, async (id) => {
    await Promise.all(Array.from({ length: 50 }, () => submit(id)));
  });
  await scenario("the reply is lost after the device acted; 3 retries", "LOST_AFTER", { state: "SUCCEEDED", runs: 1 }, async (id) => {
    for (let i = 0; i <= RETRIES; i++) await submit(id);
    await settle();
  });
  await scenario("the request is lost before the device", "LOST_BEFORE", { state: "NOT_EXECUTED", runs: 0 }, once);
  await scenario("the device answers HTTP 500 after it acted", "ERROR_AFTER", { state: "SUCCEEDED", runs: 1 }, once);
  await scenario("the device answers later than the send limit", "SLOW_AFTER", { state: "SUCCEEDED", runs: 1 }, once);
  await scenario("the device answers 200 with a body that says nothing", "ODD_AFTER", { state: "SUCCEEDED", runs: 1 }, once);
  await scenario("the device refuses", "REFUSE", { state: "REFUSED", runs: 0 }, once);
  await scenario("one id, then the same id with another power", "OK", { state: "HTTP 409", runs: 1 }, async (id) => {
    await submit(id, 5);
    return `HTTP ${(await submit(id, 9)).status}`;
  });
  await scenario("the service is killed during the send, then started", "SLOW_AFTER", { state: "SUCCEEDED", runs: 1 }, async (id) => {
    const lost = submit(id);
    while ((runs.get(commandKey(id)) ?? 0) === 0) await sleep(20);
    await killApp();
    await lost;
    await startApp();
    await submit(id);
    await settle();
  });
  await scenario("an agent loses its memory and sends an old command again, 3 times", "OK", { state: "SUCCEEDED", runs: 1 }, async (id) => {
    for (let i = 0; i < 4; i++) await submit(id);
  });
  // The correct answer here is "I do not know". The device has forgotten, so nothing can prove either result.
  await scenario("the device acts, the reply is lost, then the device forgets", "LOST_AFTER", { state: "UNKNOWN", runs: 1 }, async (id) => {
    await submit(id);
    journal.clear();
    journalStartedAt = new Date().toISOString();
    await sleep((TTL_SECONDS + 2) * 1000);
  });
  // Close that row by hand, or each later wait for "nothing open" waits for it until its limit.
  await db.query("DELETE FROM commands WHERE state = 'UNKNOWN'");
  journalStartedAt = new Date().toISOString();
}

// --- part 2: long jobs --------------------------------------------------------

interface Outcome {
  commands: number;
  ranOnce: number;
  ranMoreThanOnce: number;
  extraRuns: number;
  neverRan: number;
  leftForAPerson: number;
  wrongAnswers: number;
}

function faultPlan(seed: number, ids: Map<string, string>) {
  return (key: string, delivery: number): Fault => {
    let at = draw(seed, "fault", ids.get(key) ?? key, delivery);
    for (const [fault, share] of FAULTS) {
      if (at < share) return fault;
      at -= share;
    }
    return "OK";
  };
}

/**
 * The agent. It does the steps of a job in order. It sends some steps twice at the same time
 * (two helpers got the same task), and after some jobs it forgets them and does them again.
 * `call` sends one step until it has an answer or has no retry left.
 */
async function agent(seed: number, client: string, call: (id: string) => Promise<void>): Promise<string[]> {
  const ids: string[] = [];
  let next = 0;
  const worker = async () => {
    for (let job = next++; job < JOBS; job = next++) {
      const passes = draw(seed, "forget", job) < 0.3 ? 2 : 1;
      for (let pass = 0; pass < passes; pass++) {
        for (let step = 0; step < STEPS; step++) {
          const id = `${client}-${seed}-job${job}-step${step}`;
          if (pass === 0) ids.push(id);
          await Promise.all(draw(seed, "twice", job, step) < 0.15 ? [call(id), call(id)] : [call(id)]);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_JOBS }, worker));
  return ids;
}

/** Both clients see the fault list of one step under one name, so neither has better luck. */
function names(seed: number, client: string): Map<string, string> {
  const map = new Map<string, string>();
  for (let job = 0; job < JOBS; job++) {
    for (let step = 0; step < STEPS; step++) map.set(commandKey(`${client}-${seed}-job${job}-step${step}`), `job${job}-step${step}`);
  }
  return map;
}

const empty = (): Outcome => ({ commands: 0, ranOnce: 0, ranMoreThanOnce: 0, extraRuns: 0, neverRan: 0, leftForAPerson: 0, wrongAnswers: 0 });

function count(total: Outcome, id: string): number {
  const ran = runs.get(commandKey(id)) ?? 0;
  total.commands++;
  if (ran === 0) total.neverRan++;
  if (ran === 1) total.ranOnce++;
  if (ran > 1) total.ranMoreThanOnce++;
  total.extraRuns += Math.max(0, ran - 1);
  return ran;
}

async function retryOnly(total: Outcome, seed: number): Promise<void> {
  plan = faultPlan(seed, names(seed, "retry"));
  const believed = new Map<string, boolean>();
  const ids = await agent(seed, "retry", async (id) => {
    let yes = false;
    for (let i = 0; i <= RETRIES && !yes; i++) yes = await direct(id);
    believed.set(id, yes || (believed.get(id) ?? false));
  });
  await sleep(SEND_TIMEOUT_MS * 2); // the slow replies finish
  for (const id of ids) {
    const ran = count(total, id);
    // It told its owner "done" for nothing, or "failed" for something that happened.
    if (believed.get(id) !== ran > 0) total.wrongAnswers++;
  }
}

async function reserveOnce(total: Outcome, seed: number): Promise<void> {
  plan = faultPlan(seed, names(seed, "once"));
  journalStartedAt = new Date().toISOString();
  await sleep(10);
  const ids = await agent(seed, "once", async (id) => {
    for (let i = 0; i <= RETRIES; i++) {
      const answer = await submit(id);
      if (["SUCCEEDED", "REFUSED", "NOT_EXECUTED"].includes(answer.state)) return;
    }
  });
  await settle();
  for (const id of ids) {
    const ran = count(total, id);
    const said = await state(id);
    if (said === "SUCCEEDED" && ran === 0) total.wrongAnswers++;
    else if ((said === "REFUSED" || said === "NOT_EXECUTED") && ran > 0) total.wrongAnswers++;
    else if (!["SUCCEEDED", "REFUSED", "NOT_EXECUTED"].includes(said)) total.leftForAPerson++;
  }
}

// --- part 3: cost -------------------------------------------------------------

interface Speed {
  requests: number;
  atOnce: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  perSecond: number;
}

async function speed(label: string, requests: number, atOnce: number, call: (id: string) => Promise<boolean>): Promise<Speed> {
  const times: number[] = [];
  let next = 0;
  const start = performance.now();
  await Promise.all(
    Array.from({ length: atOnce }, async () => {
      for (let i = next++; i < requests; i = next++) {
        const from = performance.now();
        if (!(await call(`${label}-${i}`))) throw new Error(`${label}: a request failed with no fault injected`);
        times.push(performance.now() - from);
      }
    }),
  );
  const seconds = (performance.now() - start) / 1000;
  times.sort((a, b) => a - b);
  const at = (share: number) => Number(times[Math.min(times.length - 1, Math.floor(share * times.length))]!.toFixed(2));
  return { requests, atOnce, p50Ms: at(0.5), p95Ms: at(0.95), p99Ms: at(0.99), perSecond: Math.round(requests / seconds) };
}

const succeeds = async (id: string) => (await submit(id)).state === "SUCCEEDED";

async function measure() {
  plan = () => "OK";
  await speed("warm-direct", 500, 8, direct);
  await speed("warm-service", 1500, 8, succeeds); // the Java code is compiled while it runs
  return {
    direct1: await speed("direct-one", 500, 1, direct),
    service1: await speed("service-one", 500, 1, succeeds),
    direct32: await speed("direct-many", 3000, 32, direct),
    service32: await speed("service-many", 3000, 32, succeeds),
  };
}

// --- run ------------------------------------------------------------------------

await new Promise<void>((resolve) => device.listen(DEVICE_PORT, "127.0.0.1", resolve));
await startApp();
await db.connect();

console.log(`\n  retry benchmark (SIMULATED device). seeds ${SEEDS.join(", ")}.`);
await runScenarios();
console.log(`\n  1. scenarios\n`);
for (const s of scenarios) console.log(`  ${s.passed ? "pass" : "FAIL"}  ${s.name.padEnd(68)}${s.got}`);
const passed = scenarios.filter((s) => s.passed).length;

const retry = empty();
const reserved = empty();
for (const seed of SEEDS) {
  await retryOnly(retry, seed);
  await reserveOnce(reserved, seed);
}
console.log(`\n  2. long jobs: ${SEEDS.length} seeds x ${JOBS} jobs x ${STEPS} steps, up to ${RETRIES} retries each\n`);
console.log(`  ${"".padEnd(32)}${"retry only".padStart(12)}${"reserve once".padStart(16)}`);
const rows: Array<[string, keyof Outcome]> = [
  ["commands", "commands"],
  ["ran exactly once", "ranOnce"],
  ["ran more than once", "ranMoreThanOnce"],
  ["extra runs", "extraRuns"],
  ["never ran", "neverRan"],
  ["left open for a person", "leftForAPerson"],
  ["answers the device contradicts", "wrongAnswers"],
];
for (const [label, key] of rows) console.log(`  ${label.padEnd(32)}${String(retry[key]).padStart(12)}${String(reserved[key]).padStart(16)}`);

const cost = await measure();
console.log(`\n  3. cost with no fault (this machine only)\n`);
console.log(`  ${"".padEnd(34)}${"p50 ms".padStart(9)}${"p95 ms".padStart(9)}${"p99 ms".padStart(9)}${"per second".padStart(12)}`);
for (const [label, s] of [
  ["direct, 1 at a time", cost.direct1],
  ["reserve once, 1 at a time", cost.service1],
  ["direct, 32 at a time", cost.direct32],
  ["reserve once, 32 at a time", cost.service32],
] as const) {
  console.log(`  ${label.padEnd(34)}${String(s.p50Ms).padStart(9)}${String(s.p95Ms).padStart(9)}${String(s.p99Ms).padStart(9)}${String(s.perSecond).padStart(12)}`);
}

const ok = passed === scenarios.length && reserved.ranMoreThanOnce === 0 && reserved.wrongAnswers === 0;
console.log(`\n  score: ${passed} of ${scenarios.length} scenarios; ${reserved.ranMoreThanOnce} of ${reserved.commands} commands ran twice with reserve once.`);
console.log(ok ? "  PASS\n" : "  FAIL\n");

if (!process.argv.includes("--no-write")) {
  const version = (await db.query("SHOW server_version")).rows[0].server_version as string;
  writeFileSync(
    join(ROOT, "docs/evidence/bench.json"),
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        mode: "SIMULATED",
        machine: { os: `${platform()} ${release()}`, cpus: cpus().length, cpu: cpus()[0]?.model, node: process.version, postgres: version },
        settings: { seeds: SEEDS, jobs: JOBS, steps: STEPS, retries: RETRIES, sendTimeoutMs: SEND_TIMEOUT_MS, faults: Object.fromEntries(FAULTS) },
        scenarios,
        longJobs: { retryOnly: retry, reserveOnce: reserved },
        cost,
      },
      null,
      2,
    ) + "\n",
  );
  console.log("  written to docs/evidence/bench.json\n");
}

await db.end();
await killApp();
device.close();
process.exit(ok ? 0 : 1);
