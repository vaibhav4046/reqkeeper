/**
 * `npm run test:gateway`. The gateway runs as its own process. The upstream is a local server that
 * counts each request that reaches it, and can fail in the ways a real one does.
 */

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const TOKEN = "test-admin-token";
const GATEWAY = fileURLToPath(new URL("once-gateway.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "once-gw-"));
const children = new Set<ChildProcess>();

// --- the upstream -----------------------------------------------------------

type Fault = "ok" | "500" | "drop" | "slow" | "429" | "400" | "cut";
let fault: Fault = "ok";
const seen: Array<{ method: string; url: string; headers: IncomingHttpHeaders; body: string }> = [];
let release = () => {};

const upstream = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", async () => {
    seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
    if (fault === "drop") return void req.socket.destroy();
    if (fault === "slow") await new Promise<void>((r) => (release = r));
    if (fault === "cut") {
      res.writeHead(200, { "content-length": "100" });
      res.write("half");
      return void setTimeout(() => req.socket.destroy(), 20);
    }
    const status = fault === "500" ? 500 : fault === "429" ? 429 : fault === "400" ? 400 : 201;
    res.writeHead(status, { "content-type": "application/json", "x-upstream": "yes", "set-cookie": "session=first" });
    res.end(JSON.stringify({ n: seen.length }));
  });
});
const listen = (server: ReturnType<typeof createServer>, port = 0) =>
  new Promise<number>((r) => server.listen(port, "127.0.0.1", () => r((server.address() as { port: number }).port)));
const upstreamPort = await listen(upstream);

// --- the gateway ----------------------------------------------------------------

let files = 0;
async function gateway(options: string[] = [], env: Record<string, string> = {}, db = join(dir, `${++files}.db`), target = `http://127.0.0.1:${upstreamPort}`) {
  const child = spawn(process.execPath, [GATEWAY, "--upstream", target, "--listen", "127.0.0.1:0", "--db", db, ...options], {
    env: { ...process.env, ONCE_ADMIN_TOKEN: TOKEN, NODE_NO_WARNINGS: "1", ...env },
  });
  children.add(child);
  let log = "";
  const port = await new Promise<number>((resolve, reject) => {
    child.stderr!.on("data", (chunk) => {
      log += chunk;
      const found = /on http:\/\/127\.0\.0\.1:(\d+)/.exec(log);
      if (found) resolve(Number(found[1]));
    });
    child.on("exit", (code) => reject(new Error(`gateway ended with ${code}: ${log}`)));
  });
  return {
    port,
    db,
    log: () => log,
    stop: (signal: NodeJS.Signals = "SIGTERM") =>
      new Promise<void>((r) => {
        children.delete(child);
        child.once("exit", () => r());
        child.kill(signal);
      }),
  };
}

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function call(port: number, path: string, options: { method?: string; key?: string; body?: string; headers?: Record<string, string> } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        port,
        path,
        method: options.method ?? "POST",
        agent: false,
        headers: { ...(options.key ? { "idempotency-key": options.key } : {}), ...(path.startsWith("/_once") ? { authorization: `Bearer ${TOKEN}` } : {}), ...options.headers },
      },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end(options.body ?? "{}");
  });
}

const sentFor = (path: string) => seen.filter((s) => s.url === path).length;
const code = (reply: Reply) => (JSON.parse(reply.body) as { title?: string }).title;
const until = async (condition: () => boolean) => {
  while (!condition()) await new Promise((r) => setTimeout(r, 10));
};

after(async () => {
  for (const child of children) child.kill("SIGKILL");
  upstream.closeAllConnections();
  upstream.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("once-gateway", () => {
  test("a request sent twice reaches the upstream one time, and both get the same answer", async () => {
    fault = "ok";
    const g = await gateway();
    const first = await call(g.port, "/pay", { key: "a-1", body: '{"amount":5}' });
    const second = await call(g.port, "/pay", { key: "a-1", body: '{"amount":5}' });
    assert.equal(sentFor("/pay"), 1);
    assert.deepEqual([second.status, second.body, second.headers["x-upstream"]], [first.status, first.body, "yes"]);
    assert.equal(first.headers["idempotent-replayed"], undefined);
    assert.equal(second.headers["idempotent-replayed"], "true");
    // The first caller's cookie is not handed to a later one.
    assert.equal(second.headers["set-cookie"], undefined);
    assert.equal(seen.at(-1)!.headers["idempotency-key"], "a-1");
    await g.stop();
  });

  test("50 callers at the same time: one send", async () => {
    fault = "ok";
    const g = await gateway();
    const replies = await Promise.all(Array.from({ length: 50 }, () => call(g.port, "/many", { key: "a-2" })));
    assert.equal(sentFor("/many"), 1);
    assert.ok(replies.every((r) => r.status === 201 || r.status === 409), replies.map((r) => r.status).join());
    await g.stop();
  });

  test("while the first is running, a second is told to wait", async () => {
    fault = "slow";
    const g = await gateway();
    const first = call(g.port, "/slow", { key: "a-3" });
    await until(() => sentFor("/slow") === 1);
    const second = await call(g.port, "/slow", { key: "a-3" });
    assert.deepEqual([second.status, code(second), second.headers["retry-after"]], [409, "in-progress", "1"]);
    release();
    assert.equal((await first).status, 201);
    await g.stop();
  });

  test("the same key for another body, path or caller is refused, and nothing is sent", async () => {
    fault = "ok";
    const g = await gateway();
    await call(g.port, "/x", { key: "a-4", body: '{"amount":5}', headers: { authorization: "Bearer alice" } });
    for (const [path, body, authorization] of [
      ["/x", '{"amount":6}', "Bearer alice"],
      ["/y", '{"amount":5}', "Bearer alice"],
      ["/x", '{"amount":5}', "Bearer mallory"],
    ] as const) {
      const reply = await call(g.port, path, { key: "a-4", body, headers: { authorization } });
      assert.deepEqual([reply.status, code(reply)], [422, "key-reused"], `${path} ${body} ${authorization}`);
    }
    assert.equal(sentFor("/x") + sentFor("/y"), 1);
    await g.stop();
  });

  test("a change without a usable key is refused; a read needs none", async () => {
    fault = "ok";
    const g = await gateway();
    for (const key of [undefined, "has space", "x".repeat(256)]) {
      const reply = await call(g.port, "/nokey", { key });
      assert.deepEqual([reply.status, code(reply)], [400, "key-missing"]);
    }
    assert.equal(sentFor("/nokey"), 0);
    assert.equal((await call(g.port, "/read", { method: "GET", body: "" })).status, 201);
    assert.equal((await call(g.port, "/read", { method: "GET", body: "" })).status, 201);
    assert.equal(sentFor("/read"), 2);
    await g.stop();
  });

  for (const [what, mode, path] of [
    ["the upstream answers 500", "500", "/e500"],
    ["the upstream drops the connection", "drop", "/drop"],
    ["the answer is cut off", "cut", "/cut"],
  ] as const) {
    test(`${what}: it is not known, and it is never sent again`, async () => {
      fault = mode;
      const g = await gateway();
      const first = await call(g.port, path, { key: `u-${mode}` });
      assert.equal(first.headers["once-state"], "unknown");
      fault = "ok";
      const second = await call(g.port, path, { key: `u-${mode}` });
      assert.deepEqual([second.status, code(second)], [409, "outcome-unknown"]);
      assert.equal(sentFor(path), 1);
      await g.stop();
    });
  }

  test("no answer in time: it is not known", async () => {
    fault = "slow";
    const g = await gateway(["--timeout-ms", "300"]);
    const first = await call(g.port, "/late", { key: "a-5" });
    release();
    assert.deepEqual([first.status, code(first)], [504, "outcome-unknown"]);
    fault = "ok";
    assert.equal((await call(g.port, "/late", { key: "a-5" })).status, 409);
    assert.equal(sentFor("/late"), 1);
    await g.stop();
  });

  test("the upstream is not there: nothing was sent, so the same key works later", async () => {
    fault = "ok";
    const spare = createServer();
    const free = await listen(spare);
    await new Promise((r) => spare.close(r));
    const g = await gateway([], {}, undefined, `http://127.0.0.1:${free}`);
    const first = await call(g.port, "/back", { key: "a-6" });
    assert.deepEqual([first.status, code(first)], [502, "upstream-unreachable"]);
    const back = createServer((req, res) => {
      req.resume();
      res.end("back");
    });
    await listen(back, free);
    assert.equal((await call(g.port, "/back", { key: "a-6" })).body, "back");
    back.closeAllConnections();
    back.close();
    await g.stop();
  });

  test("429 means nothing was done, so a retry is sent; 400 is final and replayed", async () => {
    const g = await gateway();
    fault = "429";
    assert.equal((await call(g.port, "/busy", { key: "a-7" })).status, 429);
    fault = "ok";
    assert.equal((await call(g.port, "/busy", { key: "a-7" })).status, 201);
    assert.equal(sentFor("/busy"), 2);
    fault = "400";
    await call(g.port, "/bad", { key: "a-8" });
    fault = "ok";
    const again = await call(g.port, "/bad", { key: "a-8" });
    assert.deepEqual([again.status, again.headers["idempotent-replayed"], sentFor("/bad")], [400, "true", 1]);
    await g.stop();
  });

  test("with --release-on none, 429 is stored like any final answer", async () => {
    const g = await gateway(["--release-on", "none"]);
    fault = "429";
    await call(g.port, "/strict", { key: "a-9" });
    fault = "ok";
    assert.equal((await call(g.port, "/strict", { key: "a-9" })).status, 429);
    assert.equal(sentFor("/strict"), 1);
    await g.stop();
  });

  test("the gateway is killed while sending: after a restart it is not known, and not sent again", async () => {
    fault = "slow";
    const g = await gateway();
    const lost = call(g.port, "/kill", { key: "a-10" }).catch(() => undefined);
    await until(() => sentFor("/kill") === 1);
    await g.stop("SIGKILL");
    release();
    await lost;
    fault = "ok";
    const again = await gateway([], {}, g.db);
    const reply = await call(again.port, "/kill", { key: "a-10" });
    assert.deepEqual([reply.status, code(reply)], [409, "outcome-unknown"]);
    assert.equal(sentFor("/kill"), 1);
    assert.match(again.log(), /1 request\(s\) were being sent/);
    await again.stop();
  });

  test("a stored answer survives a restart, and a second gateway cannot share the file", async () => {
    fault = "ok";
    const g = await gateway();
    const first = await call(g.port, "/keep", { key: "a-11" });
    await assert.rejects(gateway([], {}, g.db), /another once-gateway is using/);
    await g.stop();
    const again = await gateway([], {}, g.db);
    assert.equal((await call(again.port, "/keep", { key: "a-11" })).body, first.body);
    assert.equal(sentFor("/keep"), 1);
    await again.stop();
  });

  test("a person resolves what is not known, and only that", async () => {
    fault = "500";
    const g = await gateway();
    await call(g.port, "/r1", { key: "r-1" });
    await call(g.port, "/r2", { key: "r-2" });
    fault = "ok";
    const resolve = (query: string, headers: Record<string, string> = { "x-once-admin": "1" }) => call(g.port, `/_once/resolve?${query}`, { headers });
    assert.equal((await resolve("key=r-1&outcome=did-not-happen", {})).status, 403, "without the header");
    assert.equal((await resolve("key=r-1&outcome=maybe")).status, 400);
    assert.equal((await resolve("key=r-1&outcome=did-not-happen")).status, 200);
    assert.equal((await call(g.port, "/r1", { key: "r-1" })).status, 201);
    assert.equal(sentFor("/r1"), 2);
    assert.equal((await resolve("key=r-2&outcome=happened")).status, 200);
    const told = await call(g.port, "/r2", { key: "r-2" });
    assert.deepEqual([told.status, code(told), sentFor("/r2")], [409, "done-without-answer", 1]);
    assert.equal((await resolve("key=r-1&outcome=did-not-happen")).status, 409, "a done request cannot be freed");
    await g.stop();
  });

  test("the operator pages need a token, whatever the address or the Host header says", async () => {
    fault = "ok";
    const g = await gateway();
    const get = (port: number, path: string, headers: Record<string, string> = {}) => call(port, path, { method: "GET", body: "", headers });
    const attempts: Array<Record<string, string>> = [{ authorization: "" }, { authorization: "", host: "127.attacker.example" }, { authorization: "", host: "127.0.0.1" }, { authorization: "Bearer wrong" }];
    for (const headers of attempts) {
      assert.equal((await get(g.port, "/_once/keys", headers)).status, 401, JSON.stringify(headers));
    }
    assert.equal((await get(g.port, "/_once/keys")).status, 200);
    assert.match((await get(g.port, "/_once/", { authorization: "" })).body, /Requests this gateway has seen/);
    assert.equal((await get(g.port, "/_once/health", { authorization: "" })).status, 200);
    assert.match((await get(g.port, "/_once/metrics")).body, /once_replayed_total 0/);
    await g.stop();
    // With no token given, one is made and printed.
    const made = await gateway([], { ONCE_ADMIN_TOKEN: "" });
    await until(() => /#token=/.test(made.log()));
    const token = /#token=(\S+)/.exec(made.log())![1]!;
    assert.equal((await get(made.port, "/_once/keys", { authorization: `Bearer ${token}` })).status, 200);
    await made.stop();
    assert.equal(seen.filter((s) => s.url.startsWith("/_once")).length, 0, "an operator page reached the upstream");
  });

  test("webhooks: the key is the event id in the body, and a redelivery may differ a little", async () => {
    fault = "ok";
    const g = await gateway(["--key-from", "json:data.id"]);
    const event = (attempt: number) => JSON.stringify({ data: { id: "evt_1" }, attempt });
    await call(g.port, "/hook", { body: event(1) });
    const again = await call(g.port, "/hook", { body: event(2) });
    assert.deepEqual([again.headers["idempotent-replayed"], sentFor("/hook")], ["true", 1]);
    assert.equal((await call(g.port, "/hook", { body: "not json" })).status, 400);
    await g.stop();
  });

  test("the upstream's base path cannot be left, and a large body is refused", async () => {
    fault = "ok";
    const g = await gateway(["--max-body", "100"], {}, undefined, `http://127.0.0.1:${upstreamPort}/api`);
    for (const path of ["/../admin", "/%2e%2e/admin", "/a/../../admin"]) {
      const reply = await call(g.port, path, { key: "p-1" });
      assert.equal(reply.status, 400, path);
    }
    assert.equal(seen.filter((s) => s.url.includes("admin")).length, 0);
    await call(g.port, "/ok?q=1", { key: "p-2" });
    assert.equal(seen.at(-1)!.url, "/api/ok?q=1");
    const big = await call(g.port, "/big", { key: "p-3", body: "x".repeat(101) });
    assert.deepEqual([big.status, sentFor("/api/big")], [413, 0]);
    await g.stop();
  });

  test("hop-by-hop headers stay on this hop, and no key or credential is logged", async () => {
    fault = "ok";
    const g = await gateway();
    await call(g.port, "/h?token=in-the-query", {
      key: "key-that-is-secret-enough",
      headers: { authorization: "Bearer very-secret", connection: "x-hop", "x-hop": "1", "x-end": "1" },
    });
    const got = seen.at(-1)!.headers;
    assert.deepEqual([got["x-hop"], got["x-end"], got.authorization], [undefined, "1", "Bearer very-secret"]);
    assert.doesNotMatch(g.log(), /very-secret|in-the-query|key-that-is-secret/);
    await g.stop();
  });
});

describe("repeat guard: an agent that makes a new key for each try", () => {
  test("the same content under a new key is held, also when the first try's answer was lost", async () => {
    fault = "drop";
    const g = await gateway(["--duplicate-window", "600"]);
    await call(g.port, "/charge", { key: "d-1", body: '{"customer":"acme","amount":5}' });
    fault = "ok";
    const again = await call(g.port, "/charge", { key: "d-2", body: '{ "amount": 5, "customer": "acme" }' });
    assert.deepEqual([again.status, code(again), sentFor("/charge")], [409, "possible-duplicate", 1]);
    assert.match(again.body, /d-1 \(UNKNOWN\)/);
    await g.stop();
  });

  test("other content, another caller, or a stated second time is sent", async () => {
    fault = "ok";
    const g = await gateway(["--duplicate-window", "600"]);
    const send = (key: string, body: string, headers: Record<string, string> = {}) => call(g.port, "/two", { key, body, headers });
    await send("d-3", '{"amount":5}', { authorization: "Bearer alice" });
    assert.equal((await send("d-4", '{"amount":6}', { authorization: "Bearer alice" })).status, 201);
    assert.equal((await send("d-5", '{"amount":5}', { authorization: "Bearer bob" })).status, 201);
    assert.equal((await send("d-6", '{"amount":5}', { authorization: "Bearer alice", "once-allow-duplicate": "1" })).status, 201);
    assert.equal(sentFor("/two"), 4);
    assert.equal(seen.at(-1)!.headers["once-allow-duplicate"], undefined);
    await g.stop();
  });
});

describe("search", () => {
  const get = (port: number, path: string) => call(port, path, { method: "GET", body: "" });
  const found = async (port: number, q: string) => JSON.parse((await get(port, `/_once/search?q=${encodeURIComponent(q)}`)).body) as { mode: string; results: Array<{ key: string; state: string; text: string }> };

  test("BM25 finds a request by its words; secrets are not indexed", async () => {
    fault = "ok";
    const g = await gateway(["--search"]);
    await call(g.port, "/refunds", { key: "s-1", body: '{"customer":"Acme Ltd","reason":"broken chair","password":"hunter2"}' });
    await call(g.port, "/orders", { key: "s-2", body: '{"customer":"Globex","item":"desk lamp"}' });
    const result = await found(g.port, "acme chair");
    assert.deepEqual([result.mode, result.results[0]!.key, result.results[0]!.state], ["bm25", "s-1", "DONE"]);
    assert.doesNotMatch(result.results[0]!.text, /hunter2/);
    assert.equal((await found(g.port, "hunter2")).results.length, 0);
    assert.equal((await found(g.port, '") OR (*')).results.length, 0, "typed syntax is only words");
    const status = JSON.parse((await get(g.port, "/_once/status?key=s-2")).body) as { state: string };
    assert.equal(status.state, "DONE");
    assert.equal((await get(g.port, "/_once/status?key=never")).status, 404);
    await g.stop();
  });

  test("with embeddings it also finds by meaning, and falls back to words when the provider fails", async () => {
    fault = "ok";
    let broken = false;
    // Two directions: seats and lights. Enough to tell "found by meaning" from "found by words".
    const provider = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        if (broken) return void res.writeHead(500).end();
        const { input } = JSON.parse(body) as { input: string[] };
        res.end(JSON.stringify({ data: input.map((text, i) => ({ index: i, embedding: /chair|seat/i.test(text) ? [1, 0] : [0, 1] })) }));
      });
    });
    const port = await listen(provider);
    const g = await gateway(["--embeddings", `http://127.0.0.1:${port}/v1/embeddings`]);
    await call(g.port, "/refunds", { key: "m-1", body: '{"reason":"broken chair"}' });
    await call(g.port, "/orders", { key: "m-2", body: '{"item":"desk lamp"}' });
    await until(() => true);
    await new Promise((r) => setTimeout(r, 200));
    const meaning = await found(g.port, "seat");
    assert.deepEqual([meaning.mode, meaning.results[0]!.key], ["hybrid", "m-1"]);
    broken = true;
    const words = await found(g.port, "lamp");
    assert.deepEqual([words.mode, words.results.map((r) => r.key)], ["bm25", ["m-2"]]);
    provider.closeAllConnections();
    provider.close();
    await g.stop();
  });

  test("the MCP server gives an agent search and status, and no way to free a key", async () => {
    fault = "500";
    const g = await gateway(["--search"]);
    await call(g.port, "/charge", { key: "mcp-1", body: '{"customer":"Initech","amount":40}' });
    fault = "ok";
    const server = spawn(process.execPath, [fileURLToPath(new URL("mcp.ts", import.meta.url))], { env: { ...process.env, ONCE_GATEWAY_URL: `http://127.0.0.1:${g.port}`, ONCE_ADMIN_TOKEN: TOKEN, NODE_NO_WARNINGS: "1" } });
    children.add(server);
    let out = "";
    server.stdout.on("data", (c) => (out += c));
    for (const message of [
      { id: 1, method: "initialize", params: {} },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/list" },
      { id: 3, method: "tools/call", params: { name: "find_requests", arguments: { query: "initech" } } },
      { id: 4, method: "tools/call", params: { name: "resolve", arguments: {} } },
    ]) server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    await until(() => out.trim().split("\n").length >= 4);
    const replies = out.trim().split("\n").map((l) => JSON.parse(l) as { id: number; result: any });
    const by = (id: number) => replies.find((r) => r.id === id)!.result;
    assert.deepEqual(by(2).tools.map((t: { name: string }) => t.name), ["find_requests", "request_status"]);
    assert.match(by(3).content[0].text, /"state":"UNKNOWN"/);
    assert.equal(by(4).isError, true);
    server.kill("SIGKILL");
    children.delete(server);
    await g.stop();
  });
});

describe("attacks and mistakes found by review", () => {
  const get = (port: number, path: string) => call(port, path, { method: "GET", body: "" });

  test("a key used by another caller is refused, however the caller is named", async () => {
    fault = "ok";
    const g = await gateway(["--caller-header", "x-tenant", "--duplicate-window", "600"]);
    let n = 0;
    for (const header of ["x-api-key", "cookie", "stripe-account", "x-tenant"]) {
      const path = `/who-${++n}`;
      await call(g.port, path, { key: `secret-key-${n}`, headers: { [header]: "alice" } });
      const same = await call(g.port, path, { key: `secret-key-${n}`, headers: { [header]: "mallory" } });
      assert.deepEqual([same.status, code(same)], [422, "key-reused"], header);
      const other = await call(g.port, path, { key: `mallory-${n}`, headers: { [header]: "mallory" } });
      assert.equal(other.status, 201, "another caller's same content is their own request");
      assert.doesNotMatch(other.body, /secret-key/);
    }
    await g.stop();
  });

  test("a webhook repeat gets no body, and a refused forgery does not block the real event", async () => {
    const g = await gateway(["--key-from", "json:id"]);
    fault = "400";
    assert.equal((await call(g.port, "/wh", { body: '{"id":"evt_9","forged":true}' })).status, 400);
    fault = "ok";
    assert.equal((await call(g.port, "/wh", { body: '{"id":"evt_9"}' })).status, 201);
    const again = await call(g.port, "/wh", { body: '{"id":"evt_9"}' });
    assert.deepEqual([again.status, again.body, again.headers["x-upstream"], sentFor("/wh")], [201, "", undefined, 2]);
    const big = await call(g.port, "/wh", { body: '{"id":1234567890123456789}' });
    assert.deepEqual([big.status, code(big)], [400, "key-missing"]);
    await g.stop();
  });

  test("two long account numbers are two payments, and form fields in another order are one", async () => {
    fault = "ok";
    const g = await gateway(["--duplicate-window", "600"]);
    await call(g.port, "/acct", { key: "n-1", body: '{"to":9007199254740993}' });
    assert.equal((await call(g.port, "/acct", { key: "n-2", body: '{"to":9007199254740992}' })).status, 201);
    const form = { "content-type": "application/x-www-form-urlencoded" };
    await call(g.port, "/form", { key: "f-1", body: "amount=5&to=bob", headers: form });
    assert.equal((await call(g.port, "/form", { key: "f-2", body: "to=bob&amount=5", headers: form })).status, 409);
    await g.stop();
  });

  test("an encoded way out of the base path is refused", async () => {
    const g = await gateway([], {}, undefined, `http://127.0.0.1:${upstreamPort}/api`);
    const before = seen.length;
    for (const path of ["/..%2fadmin", "/..%5c..%5cadmin", "/..;/admin", "/%252e%252e/admin"]) assert.equal((await call(g.port, path, { key: "t-1" })).status, 400, path);
    assert.equal(seen.length, before);
    await g.stop();
  });

  test("a bad key is refused even with --allow-unkeyed, and an unusual method needs a key", async () => {
    fault = "ok";
    const g = await gateway(["--allow-unkeyed"]);
    assert.equal((await call(g.port, "/u", { key: "has space" })).status, 400);
    assert.equal(sentFor("/u"), 0);
    assert.equal((await call(g.port, "/u")).status, 201);
    await g.stop();
    const strict = await gateway();
    assert.equal((await call(strict.port, "/purge", { method: "PURGE" })).status, 400);
    assert.equal(sentFor("/purge"), 0);
    await strict.stop();
  });

  test("cards, account numbers and tokens are not indexed or shown; the file is private", async () => {
    fault = "ok";
    const g = await gateway(["--search"]);
    await call(g.port, "/pay?access_token=TOPSECRET", { key: "c-1", body: '{"card":{"number":"4242424242424242"},"pin":"9876","account_number":"11223344","note":"gift 4111 1111 1111 1111"}' });
    await call(g.port, "/pay", { key: "c-2", body: "card%5Bnumber%5D=5555555555554444&name=Ann", headers: { "content-type": "application/x-www-form-urlencoded" } });
    const all = (await get(g.port, "/_once/keys")).body + (await get(g.port, "/_once/search?q=pay+gift+Ann")).body;
    assert.doesNotMatch(all, /TOPSECRET|4242424242424242|9876|11223344|4111 1111|5555555555554444/);
    assert.match(all, /gift/);
    assert.equal(statSync(g.db).mode & 0o077, 0);
    await g.stop();
  });

  test("a read of any size streams through, and HEAD keeps its length", async () => {
    const large = createServer((req, res) => {
      res.writeHead(200, { "content-length": String(6 * 1024 * 1024) });
      res.end(req.method === "HEAD" ? undefined : Buffer.alloc(6 * 1024 * 1024, "a"));
    });
    const port = await listen(large);
    const g = await gateway([], {}, undefined, `http://127.0.0.1:${port}`);
    assert.equal((await get(g.port, "/big")).body.length, 6 * 1024 * 1024);
    assert.equal((await call(g.port, "/big", { method: "HEAD", body: "" })).headers["content-length"], String(6 * 1024 * 1024));
    large.closeAllConnections();
    large.close();
    await g.stop();
  });

  test("an answer too large to store is held, not left as still running", async () => {
    let hits = 0;
    const huge = createServer((req, res) => {
      hits++;
      req.resume();
      res.end(Buffer.alloc(6 * 1024 * 1024));
    });
    const port = await listen(huge);
    const g = await gateway([], {}, undefined, `http://127.0.0.1:${port}`);
    assert.equal((await call(g.port, "/huge", { key: "h-1" })).status, 504);
    assert.equal(code(await call(g.port, "/huge", { key: "h-1" })), "outcome-unknown");
    assert.equal(hits, 1);
    huge.closeAllConnections();
    huge.close();
    await g.stop();
  });

  test("the MCP server survives bad messages", async () => {
    const server = spawn(process.execPath, [fileURLToPath(new URL("mcp.ts", import.meta.url))], { env: { ...process.env, ONCE_GATEWAY_URL: "http://127.0.0.1:1", NODE_NO_WARNINGS: "1" } });
    children.add(server);
    let out = "";
    server.stdout.on("data", (c) => (out += c));
    server.stdin.write('null\n{"jsonrpc":"2.0","id":1,"method":"tools/call","params":null}\n{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"find_requests","arguments":{"query":{"toString":1}}}}\n{"jsonrpc":"2.0","id":3,"method":"ping"}\n');
    await until(() => out.trim().split("\n").length >= 4);
    assert.equal(server.exitCode, null);
    server.kill("SIGKILL");
    children.delete(server);
  });
});

describe("attacks found by the second review", () => {
  test("a body on a read cannot smuggle a second request past the gateway", async () => {
    fault = "ok";
    const g = await gateway();
    const hidden = "POST /admin/transfer HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\n\r\n";
    for (const method of ["GET", "HEAD", "OPTIONS", "TRACE"]) {
      for (const headers of [{ "content-length": String(hidden.length) }, { "transfer-encoding": "chunked" }] as Array<Record<string, string>>) {
        await call(g.port, "/innocent", { method, body: hidden, headers });
      }
    }
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(seen.filter((s) => s.url === "/admin/transfer").length, 0);
    assert.equal(seen.filter((s) => s.url === "/innocent" && s.method === "GET").at(-1)!.body, hidden, "the bytes stay in the body");
    await g.stop();
  });

  test("more header names say who is calling", async () => {
    fault = "ok";
    const g = await gateway();
    for (const header of ["apikey", "x-auth-token", "x-goog-api-key", "private-token"]) {
      await call(g.port, `/h-${header}`, { key: `k-${header}`, headers: { [header]: "alice" } });
      assert.equal((await call(g.port, `/h-${header}`, { key: `k-${header}`, headers: { [header]: "mallory" } })).status, 422, header);
    }
    await g.stop();
  });

  test("webhooks: an unusable id is never passed on, and a redirect is not sent again", async () => {
    const g = await gateway(["--key-from", "json:id", "--allow-unkeyed"]);
    fault = "ok";
    for (const body of ['{"id":1234567890123456789}', "{}"]) assert.equal((await call(g.port, "/w2", { body })).status, 400, body);
    assert.equal(sentFor("/w2"), 0);
    const redirect = createServer((req, res) => {
      redirects++;
      req.resume();
      res.writeHead(303, { location: "/thanks" }).end();
    });
    let redirects = 0;
    const port = await listen(redirect);
    const to = await gateway(["--key-from", "json:id"], {}, undefined, `http://127.0.0.1:${port}`);
    await call(to.port, "/w3", { body: '{"id":"e"}' });
    await call(to.port, "/w3", { body: '{"id":"e"}' });
    assert.equal(redirects, 1);
    redirect.closeAllConnections();
    redirect.close();
    await to.stop();
    await g.stop();
  });

  test("path parameters are refused under a base path; a protocol change does not hang", async () => {
    const g = await gateway([], {}, undefined, `http://127.0.0.1:${upstreamPort}/api`);
    for (const path of ["/%2e%2e;/admin", "/..%3b/admin", "/a;b"]) assert.equal((await call(g.port, path, { key: "t-2" })).status, 400, path);
    await g.stop();
    const switching = createServer().on("connection", (socket) => socket.once("data", () => socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: x\r\nConnection: Upgrade\r\n\r\n")));
    const port = await listen(switching);
    const up = await gateway([], {}, undefined, `http://127.0.0.1:${port}`);
    assert.equal((await call(up.port, "/x", { method: "GET", body: "" })).status, 502);
    switching.closeAllConnections();
    switching.close();
    await up.stop();
  });

  test("more secret field names stay out of the index", async () => {
    fault = "ok";
    const g = await gateway(["--search"]);
    await call(g.port, "/p2", { key: "i-1", body: '{"card_pin":"7311","userPin":"7322","otp":"7333","shipping":"express"}' });
    const all = (await call(g.port, "/_once/status?key=i-1", { method: "GET", body: "" })).body;
    assert.doesNotMatch(all, /7311|7322|7333/);
    assert.match(all, /express/);
    await g.stop();
  });
});
