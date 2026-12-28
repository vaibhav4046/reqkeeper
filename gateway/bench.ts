/** What the gateway adds to one request, on this machine. `npm run bench:gateway`. */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { Agent, createServer, request } from "node:http";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const TOTAL = 3000;
const AT_ONCE = 20;
const upstream = createServer((req, res) => {
  req.resume();
  req.on("end", () => res.writeHead(201, { "content-type": "application/json" }).end('{"ok":true}'));
});
const port = await new Promise<number>((r) => upstream.listen(0, "127.0.0.1", () => r((upstream.address() as { port: number }).port)));
const dir = mkdtempSync(join(tmpdir(), "once-bench-"));
const child = spawn(process.execPath, [fileURLToPath(new URL("once-gateway.ts", import.meta.url)), "--upstream", `http://127.0.0.1:${port}`, "--listen", "127.0.0.1:0", "--db", join(dir, "b.db")], {
  env: { ...process.env, NODE_NO_WARNINGS: "1" },
});
const gateway = await new Promise<number>((resolve) => {
  let log = "";
  child.stderr.on("data", (c) => {
    const found = /on http:\/\/127\.0\.0\.1:(\d+)/.exec((log += c));
    if (found) resolve(Number(found[1]));
  });
});
child.stderr.removeAllListeners("data");
child.stderr.resume(); // one log line for each request: read it, or the pipe fills

const agent = new Agent({ keepAlive: true });
const one = (to: number, key: string) =>
  new Promise<number>((resolve, reject) => {
    const started = performance.now();
    const req = request({ host: "127.0.0.1", port: to, method: "POST", path: "/pay", agent, headers: { "idempotency-key": key, "content-type": "application/json" } }, (res) => {
      res.resume();
      res.on("end", () => (res.statusCode === 201 ? resolve(performance.now() - started) : reject(new Error(`HTTP ${res.statusCode}`))));
    });
    req.on("error", reject);
    req.end('{"amount":5}');
  });

async function run(name: string, to: number, key: (i: number) => string) {
  const times: number[] = [];
  let next = 0;
  const started = performance.now();
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    while (next < TOTAL) times.push(await one(to, key(next++)));
  }));
  const seconds = (performance.now() - started) / 1000;
  times.sort((a, b) => a - b);
  const at = (p: number) => times[Math.floor((times.length - 1) * p)]!.toFixed(1);
  console.log(`${name.padEnd(36)}${at(0.5).padStart(8)}${at(0.99).padStart(9)}${Math.round(TOTAL / seconds).toString().padStart(12)}`);
}

console.log(`${TOTAL} requests, ${AT_ONCE} at a time, ${cpus()[0]!.model.trim()}, ${cpus().length} cores, Node ${process.versions.node}`);
console.log("path                                  p50 ms   p99 ms   requests/s");
try {
  for (let i = 0; i < 300; i++) await one(gateway, `warm-${i}`);
  await run("straight to the upstream", port, (i) => `d-${i}`);
  await run("through the gateway, new key", gateway, (i) => `n-${i}`);
  await run("through the gateway, repeat", gateway, (i) => `n-${i}`);
} finally {
  agent.destroy();
  child.kill("SIGKILL");
  upstream.closeAllConnections();
  upstream.close();
  rmSync(dir, { recursive: true, force: true });
}
