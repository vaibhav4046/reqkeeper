/**
 * The same race against both implementations, refereed by the same counting fixture.
 *
 *   REQKEEPER_PG_URL=postgres://user:password@127.0.0.1:5534/reqkeeper npm run race:compare
 *
 * Needs JAVA_HOME (21) and the built service: `cd reserve-once && ./gradlew bootJar`.
 *
 * The two races are not identical and the table says how. TypeScript is a library, so fifty
 * operating-system processes call it. Java is a service, so two JVMs share one database and fifty
 * concurrent requests are split between them. What is identical is the count: every call that
 * reaches the provider is counted by the fixture, whatever its idempotency key.
 *
 * Then the Java service is killed (no shutdown hook) with a command in flight, twice, against the
 * SIMULATED battery. The TypeScript counterpart is `npm run crash`, nine kill points.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

import { KeeperHubFixture } from "./fixture-keeperhub.ts";

const WORKERS = 50;
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const JAR = join(ROOT, "reserve-once/build/libs/reserve-once.jar");
const PG_URL = process.env.REQKEEPER_PG_URL;
if (!PG_URL || !process.env.JAVA_HOME || !existsSync(JAR)) {
  console.error("Needs REQKEEPER_PG_URL, JAVA_HOME (21) and reserve-once/build/libs/reserve-once.jar.");
  process.exit(2);
}
const JAVA = join(process.env.JAVA_HOME, "bin/java");

interface Totals {
  callers: string;
  posts: number;
  deduped: number;
  broadcasts: number;
  secondWave: number;
}

/** The TypeScript race, as its own command runs it. It writes no artifact here. */
function typescriptRace(extra: string[]): Totals {
  const run = spawnSync(process.execPath, ["--experimental-strip-types", "scripts/race.ts", "--json", "--no-write", ...extra], {
    cwd: ROOT,
    encoding: "utf8",
  });
  if (run.status !== 0) throw new Error(`TypeScript race failed:\n${run.stdout}\n${run.stderr}`);
  const t = JSON.parse(run.stdout.trim().split("\n").pop()!) as Record<string, number>;
  return {
    callers: `${WORKERS} processes`,
    posts: t.postsReachingTheProvider,
    deduped: t.dedupedByKey,
    broadcasts: t.broadcasts,
    secondWave: t.secondWaveBroadcasts,
  };
}

// The Java service gets its own database, so Flyway starts from an empty one.
const admin = new pg.Client({ connectionString: PG_URL });
await admin.connect();
if ((await admin.query("SELECT 1 FROM pg_database WHERE datname = 'reserve_once'")).rowCount === 0) {
  await admin.query("CREATE DATABASE reserve_once");
}
await admin.end();
const db = new URL(PG_URL);
const DB_ENV = {
  RK_DB_URL: `jdbc:postgresql://${db.host}/reserve_once`,
  RK_DB_USER: decodeURIComponent(db.username),
  RK_DB_PASSWORD: decodeURIComponent(db.password),
};

const running = new Set<ChildProcess>();
process.on("exit", () => running.forEach((child) => child.kill("SIGKILL")));

async function until<T>(what: string, probe: () => Promise<T | undefined>, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch {
      // Not up yet.
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function service(port: number, env: Record<string, string>): Promise<ChildProcess> {
  const child = spawn(JAVA, ["-Xmx192m", "-jar", JAR], {
    env: { ...process.env, ...DB_ENV, PORT: String(port), RK_RATE_LIMIT: "0",
      RK_API_TOKEN: "",
      RK_DB_POOL: "5", ...env },
    stdio: "ignore",
  });
  running.add(child);
  await until(`the Java service on ${port}`, async () => ((await fetch(`http://127.0.0.1:${port}/api/commands`)).ok ? true : undefined));
  return child;
}

function kill(child: ChildProcess): Promise<void> {
  running.delete(child);
  return new Promise((resolve) => {
    child.once("exit", () => resolve());
    child.kill("SIGKILL");
  });
}

interface Command {
  commandId: string;
  state: string;
}

async function submit(port: number, commandId: string, ttlSeconds = 60): Promise<Command> {
  const res = await fetch(`http://127.0.0.1:${port}/api/commands`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ commandId, batteryId: "sim-battery-1", action: "CHARGE", powerKw: 5, ttlSeconds }),
  });
  if (!res.ok) throw new Error(`submit answered ${res.status}: ${await res.text()}`);
  return (await res.json()) as Command;
}

async function javaRace(): Promise<Totals> {
  const fixture = new KeeperHubFixture();
  await fixture.start();
  const env = { RK_COMMAND_URL: `${fixture.baseUrl}/execute/contract-call`, RK_JOURNAL_URL: "" };
  const id = `race-${Date.now().toString(16)}`;
  const wave = async (ports: number[]) => {
    const before = fixture.counters();
    await Promise.all(Array.from({ length: WORKERS }, (_, i) => submit(ports[i % ports.length]!, id)));
    const after = fixture.counters();
    return {
      posts: after.posts - before.posts,
      deduped: after.dedupedByKey - before.dedupedByKey,
      broadcasts: after.broadcasts - before.broadcasts,
    };
  };

  let services = [await service(8201, env), await service(8202, env)];
  const first = await wave([8201, 8202]);
  // Second wave: every process gone, a new one, the same command.
  await Promise.all(services.map(kill));
  services = [await service(8201, env)];
  const second = await wave([8201]);
  await Promise.all(services.map(kill));
  await fixture.stop();
  return {
    callers: `${WORKERS} requests, 2 JVMs`,
    posts: first.posts + second.posts,
    deduped: first.deduped + second.deduped,
    broadcasts: first.broadcasts + second.broadcasts,
    secondWave: second.broadcasts,
  };
}

interface Killed {
  when: string;
  stateAfterRestart: string;
  finalState: string;
  executions: number;
}

/** Kill the service while the SIMULATED battery is holding the reply, then recover. */
async function killInFlight(fault: "HANG" | "HANG_BEFORE", when: string): Promise<Killed> {
  const battery = "http://127.0.0.1:8210";
  const env = {
    RK_COMMAND_URL: `${battery}/commands`,
    RK_JOURNAL_URL: `${battery}/journal`,
    RK_SEND_TIMEOUT: "5s",
    RK_CLOCK_SKEW: "0s",
    RK_RESOLVE_INTERVAL: "1s",
  };
  const simulator = spawn(
    JAVA,
    ["-Xmx64m", "-cp", JAR, "-Dloader.main=dev.reqkeeper.once.SimulatedBattery", "org.springframework.boot.loader.launch.PropertiesLauncher"],
    { env: { ...process.env, RK_BATTERY_PORT: "8210", RK_SERVICE_URL: "http://127.0.0.1:8201" }, stdio: "ignore" },
  );
  running.add(simulator);
  await until("the simulated battery", async () => ((await fetch(`${battery}/faults/${fault}`)).ok ? true : undefined));

  const id = `kill-${fault.toLowerCase()}-${Date.now().toString(16)}`;
  let app = await service(8201, env);
  // The reply never comes, because the process that waits for it dies.
  const lost = submit(8201, id, 20).catch(() => undefined);
  const row = async () => {
    const all = (await (await fetch("http://127.0.0.1:8201/api/commands")).json()) as Command[];
    return all.find((c) => c.commandId === id);
  };
  await until("the send to be claimed", async () => ((await row())?.state === "SENDING" ? true : undefined));
  await new Promise((r) => setTimeout(r, 500)); // let the request reach the device
  await kill(app);
  await lost;
  await fetch(`${battery}/faults/NONE`);

  app = await service(8201, env);
  const restarted = (await row())!.state;
  await submit(8201, id, 20); // a retrying caller. It must not send.
  const final = await until(
    "a conclusion",
    async () => {
      const state = (await row())!.state;
      return state === "SUCCEEDED" || state === "NOT_EXECUTED" ? state : undefined;
    },
    60_000,
  );
  const key = await commandKey(id);
  const journal = (await (await fetch(`${battery}/journal/${key}`)).json()) as { executions: number };
  await kill(app);
  await kill(simulator);
  return { when, stateAfterRestart: restarted, finalState: final, executions: journal.executions };
}

/** The same framing the service uses (CommandService.framedHash). */
async function commandKey(id: string): Promise<string> {
  const framed = `reqkeeper.command.v1:7:battery:${id.length}:${id}`;
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(framed));
  return Buffer.from(digest).toString("hex");
}

console.log("\n  running the TypeScript race on SQLite, then on PostgreSQL, then the Java race ...");
const results: Array<[string, Totals]> = [
  ["TypeScript + SQLite", typescriptRace([])],
  ["TypeScript + PostgreSQL", typescriptRace(["--store", "postgres"])],
  ["Java + PostgreSQL", await javaRace()],
];

console.log(`\n  one command, ${WORKERS} concurrent callers, then all of them again after a restart\n`);
console.log(`  ${"implementation".padEnd(25)}${"callers".padEnd(22)}posts  deduped  executed  duplicates  2nd wave`);
for (const [name, t] of results) {
  console.log(
    `  ${name.padEnd(25)}${t.callers.padEnd(22)}${String(t.posts).padStart(5)}${String(t.deduped).padStart(9)}` +
      `${String(t.broadcasts).padStart(10)}${String(Math.max(0, t.broadcasts - 1)).padStart(12)}${String(t.secondWave).padStart(10)}`,
  );
}

console.log("\n  Java service killed with a command in flight (SIMULATED battery)\n");
const kills = [
  await killInFlight("HANG", "after the battery ran it"),
  await killInFlight("HANG_BEFORE", "before the battery ran it"),
];
for (const k of kills) {
  console.log(`  killed ${k.when.padEnd(27)} restart: ${k.stateAfterRestart.padEnd(8)} final: ${k.finalState.padEnd(13)} times run: ${k.executions}`);
}

const ok =
  results.every(([, t]) => t.broadcasts === 1 && t.posts === 1 && t.secondWave === 0) &&
  kills[0]!.finalState === "SUCCEEDED" &&
  kills[0]!.executions === 1 &&
  kills[1]!.finalState === "NOT_EXECUTED" &&
  kills[1]!.executions === 0;
console.log(ok ? "\n  PASS: no command ran twice.\n" : "\n  FAIL\n");
process.exit(ok ? 0 : 1);
