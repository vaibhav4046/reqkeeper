/**
 * `npm run test:eval`. A model that hits a limit is run again later. The counts must then be those
 * of the calls that were made, and no more.
 *
 * The model is a local stand-in that calls no tool and says "done". It costs nothing.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const EVAL = fileURLToPath(new URL("../../scripts/agent-eval.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "eval-resume-"));

let answered = 0;
let allowed = 0;
const model = createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    if (answered >= allowed) {
      // A wait of a day is a daily limit, and the run stops.
      res.writeHead(429, { "content-type": "application/json", "retry-after": "86400" });
      return res.end(JSON.stringify({ error: { message: "requests per day (RPD): account org_secret123" } }));
    }
    answered++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "done" } }], usage: { prompt_tokens: 10, completion_tokens: 1 } }));
  });
});
await new Promise<void>((resolve) => model.listen(0, "127.0.0.1", resolve));
after(() => {
  model.close();
  rmSync(dir, { recursive: true, force: true });
});

const out = join(dir, "eval.json");
const address = model.address() as { port: number };

function runEval(): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", EVAL], {
      stdio: "ignore",
      env: {
        ...process.env,
        NODE_NO_WARNINGS: "1",
        NODE_USE_ENV_PROXY: "0",
        EVAL_OUT: out,
        LLM_BASE_URL: `http://127.0.0.1:${address.port}`,
        LLM_API_KEY: "none",
        LLM_MODEL: "stand-in",
      },
    });
    child.on("close", resolve);
  });
}

test("a run that stops at a limit and resumes counts each call one time", { timeout: 120_000 }, async () => {
  allowed = 12;
  assert.equal(await runEval(), 0);
  const first = JSON.parse(readFileSync(out, "utf8")).models["stand-in"];
  assert.equal(first.stopped, "the provider's free daily request limit");
  assert.ok(!readFileSync(out, "utf8").includes("org_secret123"), "the provider's account name reached the file");

  allowed = Number.MAX_SAFE_INTEGER;
  assert.equal(await runEval(), 0);
  const done = JSON.parse(readFileSync(out, "utf8")).models["stand-in"];
  assert.equal(done.stopped, undefined);
  assert.equal(done.results.length, 20);
  const counted = done.usage.baseline.modelCalls + done.usage.guarded.modelCalls;
  assert.equal(counted, answered, "model calls counted");
  assert.equal(done.usage.baseline.inputTokens + done.usage.guarded.inputTokens, answered * 10, "tokens counted");
});
