/**
 * once: run a command at most one time, under a name you choose.
 *
 *   node --experimental-strip-types tools/once/once.ts run <id> -- <command> [args...]
 *   node --experimental-strip-types tools/once/once.ts list
 *   node --experimental-strip-types tools/once/once.ts forget <id> --not-done
 *
 * For the jobs that must not happen twice: pay a bill, send an invoice, place an order, run a
 * migration. Use it from cron, from a script, or as the shell tool of an agent.
 *
 * The rule is the rule of this repository. The name is claimed in a database before the command
 * starts. Exit code 0 is "done". Every other end (an error code, a signal, a dead computer) is
 * "not known", because a command can fail after it has acted. A job that is not known is never
 * run again until a person says that it did not happen.
 *
 * The ledger is one SQLite file: ~/.once.db, or the file that ONCE_DB names. It protects the
 * callers that share that file, and no others.
 *
 * Exit codes: 0 done (now or before). 1 the command ran and did not end with 0. 2 not run, the
 * result of an earlier run is not known. 3 not run, the id names a different command. 64 usage.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Writable } from "node:stream";

const USAGE = "usage: once run <id> -- <command> [args...]\n       once list\n       once forget <id> --not-done";

interface Job {
  id: string;
  command: string;
  fingerprint: string;
  state: "RUNNING" | "DONE" | "UNKNOWN";
  pid: number;
  child: number | null;
  exit: string | null;
  claimed_at: string;
}

function stop(code: number, message: string): never {
  console.error(`once: ${message}`);
  process.exit(code);
}

function open(): DatabaseSync {
  const db = new DatabaseSync(process.env.ONCE_DB ?? join(homedir(), ".once.db"));
  // Many callers can start at the same moment. Wait for the lock instead of failing.
  db.exec("PRAGMA busy_timeout = 10000");
  db.exec(`CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY, command TEXT NOT NULL, fingerprint TEXT NOT NULL,
    state TEXT NOT NULL, pid INTEGER NOT NULL, exit TEXT, claimed_at TEXT NOT NULL, child INTEGER)`);
  // A ledger from before the command's own process was recorded.
  if (!db.prepare("PRAGMA table_info(jobs)").all().some((c) => c.name === "child")) db.exec("ALTER TABLE jobs ADD COLUMN child INTEGER");
  return db;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
  // A process that ended and was not yet cleared away (a "zombie", common in containers) still
  // answers the line above. Linux says what it is. Elsewhere, the safe answer is "alive".
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat[stat.lastIndexOf(")") + 2] !== "Z";
  } catch {
    return true;
  }
};

/** The wrapper or the command it started still lives. A killed wrapper can leave its command running. */
const running = (job: Job) => job.state === "RUNNING" && (alive(job.pid) || (job.child !== null && alive(job.child)));

/**
 * Starts the command behind a closed door, so that its process is written down before it can act.
 * The shell waits for one line on file 3 and then becomes the command, with the same process id. If
 * this process dies first, the shell reads the end of the file and the command never starts.
 * Windows has no such shell: there the command starts at once, and a `once` killed in the few
 * milliseconds before the write cannot know that its command still runs.
 */
const GATE = process.platform !== "win32";

function start(command: string[]): ChildProcess {
  if (!GATE) return spawn(command[0]!, command.slice(1), { stdio: "inherit" });
  return spawn("/bin/sh", ["-c", 'read -r go <&3 || exit 125; exec 3<&-; exec "$@"', "once", ...command], { stdio: ["inherit", "inherit", "inherit", "pipe"] });
}

function letGo(child: ChildProcess): void {
  const door = child.stdio[3] as Writable | null | undefined;
  door?.on("error", () => {}); // the shell is gone; its exit is reported below
  door?.end("go\n");
}

async function run(id: string, command: string[]): Promise<never> {
  const db = open();
  const fingerprint = createHash("sha256").update(JSON.stringify(command)).digest("hex");
  // The claim. Only the caller whose row goes in may start the command.
  const claimed =
    db
      .prepare("INSERT OR IGNORE INTO jobs (id, command, fingerprint, state, pid, claimed_at) VALUES (?, ?, ?, 'RUNNING', ?, ?)")
      .run(id, command.join(" "), fingerprint, process.pid, new Date().toISOString()).changes === 1;

  if (!claimed) {
    const job = db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as unknown as Job;
    if (job.fingerprint !== fingerprint) stop(3, `not run. "${id}" already names a different command: ${job.command}`);
    if (job.state === "DONE") stop(0, `not run. "${id}" is already done (${job.claimed_at}).`);
    if (running(job)) stop(2, `not run. "${id}" is running now.`);
    stop(2, `not run. The result of "${id}" is not known. Check what it did. If it did not happen: once forget ${id} --not-done`);
  }

  const child = start(command);
  if (child.pid !== undefined) db.prepare("UPDATE jobs SET child = ? WHERE id = ?").run(child.pid, id);
  letGo(child);
  // Ctrl-C and `kill` go on to the command, and its end is then recorded.
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal));
  const ended = await new Promise<{ ending: string; done: boolean }>((resolve) => {
    child.once("error", (e) => resolve({ ending: e.message, done: false }));
    child.once("exit", (code, signal) => resolve({ ending: signal ?? `exit ${code}`, done: code === 0 }));
  });
  const { ending, done } = ended;
  db.prepare("UPDATE jobs SET state = ?, exit = ? WHERE id = ?").run(done ? "DONE" : "UNKNOWN", ending, id);
  if (done) process.exit(0);
  stop(1, `"${id}" ended with ${ending}. It is not run again until you check it: once forget ${id} --not-done`);
}

function list(): void {
  const jobs = open().prepare("SELECT * FROM jobs ORDER BY claimed_at").all() as unknown as Job[];
  if (jobs.length === 0) return console.log("no jobs");
  for (const j of jobs) {
    const state = j.state === "RUNNING" && !running(j) ? "UNKNOWN" : j.state;
    console.log(`${state.padEnd(8)} ${j.id.padEnd(24)} ${j.claimed_at}  ${j.exit ?? ""}  ${j.command}`);
  }
}

/** A person says the job did not happen. It is the one way back, and it is never automatic. */
function forget(id: string): void {
  const db = open();
  const job = db.prepare("SELECT * FROM jobs WHERE id = ?").get(id) as unknown as Job | undefined;
  if (!job) stop(64, `there is no job "${id}"`);
  if (job.state === "DONE") stop(2, `"${id}" is done. To do the work again, use a new id.`);
  if (running(job)) stop(2, `"${id}" is running now.`);
  db.prepare("DELETE FROM jobs WHERE id = ?").run(id);
  console.log(`once: "${id}" can run again.`);
}

const [verb, id, ...rest] = process.argv.slice(2);
if (verb === "run" && id && rest[0] === "--" && rest.length > 1) await run(id, rest.slice(1));
else if (verb === "list" && !id) list();
else if (verb === "forget" && id && rest[0] === "--not-done") forget(id);
else stop(64, USAGE);
