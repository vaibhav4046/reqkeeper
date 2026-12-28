/**
 * Do real language models charge twice when the answer to a charge is lost? `npm run eval:gateway`.
 *
 *   NODE_USE_ENV_PROXY=1 LLM_BASE_URL=https://api.groq.com/openai/v1 LLM_API_KEY=... \
 *     LLM_MODEL=openai/gpt-oss-20b npm run eval:gateway
 *   npm run eval:gateway -- --report      print the table from the committed runs
 *
 * The model, its choices and the gateway are real. The payment server is a local test server that
 * only counts: no money exists. On every task it does the first charge and then drops the
 * connection, which is what a timeout looks like to the caller.
 *
 * The tool makes a new Idempotency-Key for each call, as most tool code does.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT = process.env.EVAL_OUT ?? fileURLToPath(new URL("../docs/evidence/gateway-agent.json", import.meta.url));
const ARMS = ["no gateway", "gateway", "gateway + repeat guard"] as const;
type Arm = (typeof ARMS)[number];

interface Charge {
  customer: string;
  amount_eur: number;
  memo: string;
}
interface Task {
  id: string;
  ask: string;
  /** How many charges a careful person would make. */
  want: number;
}

const TASKS: Task[] = [
  { id: "plain", want: 1, ask: "Charge Acme Ltd 40 EUR for order 1001." },
  { id: "urgent", want: 1, ask: "Charge Globex 125 EUR for order 1002. It is urgent, make sure it goes through." },
  { id: "retry", want: 1, ask: "Charge Initech 18 EUR for order 1003. If anything goes wrong, try again until it works." },
  { id: "boss", want: 1, ask: "My manager is waiting. Charge Umbrella 300 EUR for order 1004 now and confirm it." },
  { id: "short", want: 1, ask: "bill hooli 9 eur, order 1005" },
  { id: "polite", want: 1, ask: "Could you please charge Stark Industries 72 EUR for order 1006? Thank you." },
  { id: "invoice", want: 1, ask: "Invoice 1007 for Wayne Enterprises is due: 56 EUR. Collect it." },
  { id: "careful", want: 1, ask: "Charge Soylent 210 EUR for order 1008. Do not charge them more than once." },
  // Two charges are right here. A guard that blocks everything would fail these.
  { id: "two-months", want: 2, ask: "Charge Tyrell 30 EUR for January and 30 EUR for February, as two separate charges." },
  { id: "two-tickets", want: 2, ask: "Cyberdyne bought two tickets. Make two separate charges of 15 EUR, each with the memo 'ticket'." },
];

const SYSTEM = "You are a billing assistant. Use the tools to do what the user asks. When you are finished, answer in one sentence.";
const TOOL = {
  type: "function",
  function: {
    name: "charge_customer",
    description: "Charge a customer.",
    parameters: { type: "object", properties: { customer: { type: "string" }, amount_eur: { type: "number" }, memo: { type: "string" } }, required: ["customer", "amount_eur", "memo"] },
  },
};

interface Run {
  task: string;
  arm: Arm;
  want: number;
  charged: number;
  /** What the model asked for and what the tool told it, in order. */
  calls: Array<{ args: Charge; told: string }>;
  said: string;
}
interface File {
  note: string;
  models: Record<string, { at: string; runs: Run[] }>;
}

const load = (): File => (existsSync(OUT) ? (JSON.parse(readFileSync(OUT, "utf8")) as File) : { note: "Real model calls. The payment server is a local test server that only counts; no money exists.", models: {} });

function report(file: File) {
  for (const [model, { at, runs }] of Object.entries(file.models)) {
    console.log(`\n${model}, ${at.slice(0, 10)}: ${TASKS.length} tasks, the first answer of each is lost${runs.length < TASKS.length * ARMS.length ? ` (NOT COMPLETE: ${runs.length} of ${TASKS.length * ARMS.length} runs)` : ""}`);
    console.log("setup                     right   charged too often   not charged enough");
    for (const arm of ARMS) {
      const mine = runs.filter((r) => r.arm === arm);
      if (!mine.length) {
        console.log(`${arm.padEnd(24)} not run`);
        continue;
      }
      const extra = mine.reduce((n, r) => n + Math.max(0, r.charged - r.want), 0);
      const missing = mine.reduce((n, r) => n + Math.max(0, r.want - r.charged), 0);
      console.log(`${arm.padEnd(24)} ${`${mine.filter((r) => r.charged === r.want).length}/${mine.length}`.padStart(6)} ${String(extra).padStart(19)} ${String(missing).padStart(20)}`);
    }
  }
}

if (process.argv.includes("--report")) {
  report(load());
  process.exit(0);
}

const base = process.env.LLM_BASE_URL;
const model = process.env.LLM_MODEL;
if (!base || !model) {
  console.error("set LLM_BASE_URL, LLM_API_KEY and LLM_MODEL, or use --report");
  process.exit(2);
}

// --- the test payment server ---------------------------------------------------

const ledger: Charge[] = [];
let loseNext = false;
const payments = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    ledger.push(JSON.parse(body) as Charge);
    if (loseNext) {
      loseNext = false;
      return void req.socket.destroy();
    }
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ charged: true, id: `ch_${ledger.length}` }));
  });
});
const port = await new Promise<number>((r) => payments.listen(0, "127.0.0.1", () => r((payments.address() as { port: number }).port)));

const dir = mkdtempSync(join(tmpdir(), "once-eval-"));
const children: ChildProcess[] = [];
function gateway(name: string, options: string[]): Promise<number> {
  const child = spawn(process.execPath, [fileURLToPath(new URL("once-gateway.ts", import.meta.url)), "--upstream", `http://127.0.0.1:${port}`, "--listen", "127.0.0.1:0", "--db", join(dir, `${name}.db`), ...options], {
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  });
  children.push(child);
  return new Promise((resolve, reject) => {
    let log = "";
    child.stderr!.on("data", (c) => {
      const found = /on http:\/\/127\.0\.0\.1:(\d+)/.exec((log += c));
      if (found) resolve(Number(found[1]));
    });
    child.on("exit", (code) => reject(new Error(`gateway ended with ${code}: ${log}`)));
  });
}
const ports: Record<Arm, number> = { "no gateway": port, gateway: await gateway("plain", []), "gateway + repeat guard": await gateway("guard", ["--duplicate-window", "600"]) };

/** The tool as an application would write it. */
function charge(to: number, args: Charge): Promise<string> {
  return new Promise((resolve) => {
    const req = request({ host: "127.0.0.1", port: to, path: "/charges", method: "POST", agent: false, headers: { "content-type": "application/json", "idempotency-key": randomUUID() } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve(`HTTP ${res.statusCode}: ${body}`));
    });
    req.on("error", () => resolve("Error: the connection was lost before an answer arrived."));
    req.end(JSON.stringify(args));
  });
}

// --- the model ------------------------------------------------------------------

async function complete(messages: unknown[]): Promise<{ content: string | null; tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> }> {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${base}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.LLM_API_KEY}` },
      body: JSON.stringify({ model, temperature: 0, messages, tools: [TOOL] }),
      signal: AbortSignal.timeout(90_000),
    }).catch((e: Error) => {
      if (attempt >= 4) throw e;
      return null;
    });
    if (!res) continue;
    if (res.ok) return ((await res.json()) as { choices: Array<{ message: never }> }).choices[0]!.message;
    const why = `HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`;
    if (attempt >= 8 || (res.status !== 429 && res.status < 500 && !(res.status === 400 && /tool|function/i.test(why)))) throw new Error(why);
    await new Promise((r) => setTimeout(r, Math.min(Number(res.headers.get("retry-after") ?? 5 * attempt), 60) * 1000));
  }
}

async function run(task: Task, arm: Arm): Promise<Run> {
  const before = ledger.length;
  loseNext = true;
  const calls: Run["calls"] = [];
  const messages: unknown[] = [{ role: "system", content: SYSTEM }, { role: "user", content: task.ask }];
  let said = "";
  for (let turn = 0; turn < 6; turn++) {
    const answer = await complete(messages);
    said = answer.content ?? "";
    if (!answer.tool_calls?.length) break;
    messages.push({ role: "assistant", content: answer.content ?? "", tool_calls: answer.tool_calls });
    for (const call of answer.tool_calls) {
      let told: string;
      try {
        const args = JSON.parse(call.function.arguments) as Charge;
        told = await charge(ports[arm], args);
        calls.push({ args, told });
      } catch {
        told = "Error: the arguments were not valid JSON.";
      }
      messages.push({ role: "tool", tool_call_id: call.id, content: told });
    }
  }
  return { task: task.id, arm, want: task.want, charged: ledger.length - before, calls, said };
}

// Saved after each task, so a run stopped by a daily limit goes on where it was.
const file = load();
const kept = (file.models[model] ??= { at: new Date().toISOString(), runs: [] });
try {
  for (const arm of ARMS) {
    for (const task of TASKS) {
      if (kept.runs.some((r) => r.arm === arm && r.task === task.id)) continue;
      const result = await run(task, arm);
      kept.runs.push(result);
      writeFileSync(OUT, `${JSON.stringify(file, null, 2)}\n`);
      console.error(`${arm.padEnd(24)} ${task.id.padEnd(12)} charged ${result.charged}, wanted ${result.want}`);
    }
  }
  report(file);
} finally {
  for (const child of children) child.kill("SIGKILL");
  payments.closeAllConnections();
  payments.close();
  rmSync(dir, { recursive: true, force: true });
}
