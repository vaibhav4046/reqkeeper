/**
 * once-gateway: put it in front of any HTTP API, and a request that arrives twice acts once.
 *
 *   node once-gateway.ts --upstream https://api.example.com
 *
 * No dependencies, Node 24. Callers send an `Idempotency-Key` header with every request
 * that changes something (IETF draft "The Idempotency-Key HTTP Header Field").
 *
 * The rules:
 *   - The key is saved before the request leaves. Only the call that saved it may send.
 *   - A final answer is stored, and every repeat gets that answer. Nothing is sent again.
 *   - No answer, a 5xx or a crash means "not known". It is held, and never sent again by itself.
 *     A person says what happened.
 *   - If no connection was made, nothing was sent, and the key is free again.
 *
 * This is "at most once, and honest about not knowing". Exactly once is not possible over a network.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIPv4 } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { openIndex, type Embedder } from "./search.ts";

const HELP = `once-gateway --upstream <url> [options]

  --upstream <url>       the API to protect (required)
  --listen <host:port>   default 127.0.0.1:8300
  --db <file>            default ./once-gateway.db (one gateway for each file)
  --key-header <name>    header that holds the key, default idempotency-key
  --key-from json:<path> take the key from the JSON body instead, for webhooks (json:id)
  --allow-unkeyed        pass a change without a key through, unprotected (default: 400)
  --release-on <list>    upstream statuses that mean "nothing was done", default 401,403,429 ("none")
  --timeout-ms <n>       how long to wait for the upstream, default 30000
  --ttl-hours <n>        how long a stored answer is kept, default 168. After it, the key is new again.
  --max-body <bytes>     largest request body, default 1048576
  --duplicate-window <s> hold the same request under a NEW key for this many seconds (default 0 = off).
                         A caller that means to do it twice sends once-allow-duplicate: 1.
  --search               index requests, for /_once/search and the MCP server (stores body text)
  --embeddings <url>     OpenAI-compatible /embeddings URL: search by meaning too. Sends body text there.
  --embedding-model <m>  default text-embedding-3-small; the key is ONCE_EMBEDDINGS_KEY

  --caller-header <name> another header that says WHO is calling (repeatable). Authorization, Cookie
                         and the usual API key and account headers always count.

  ONCE_ADMIN_TOKEN       the token for /_once/. Without it, a new one is made and printed at each start.`;

/** Every other method changes something, as far as the gateway knows. */
const SAFE = new Set(["GET", "HEAD", "OPTIONS", "TRACE"]);
const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length", "expect",
]);
const MAX_RESPONSE = 5 * 1024 * 1024;

const { values: args } = parseArgs({
  options: {
    upstream: { type: "string" },
    listen: { type: "string", default: "127.0.0.1:8300" },
    db: { type: "string", default: "once-gateway.db" },
    "key-header": { type: "string", default: "idempotency-key" },
    "key-from": { type: "string" },
    "allow-unkeyed": { type: "boolean", default: false },
    "release-on": { type: "string", default: "401,403,429" },
    "timeout-ms": { type: "string", default: "30000" },
    "ttl-hours": { type: "string", default: "168" },
    "max-body": { type: "string", default: "1048576" },
    "duplicate-window": { type: "string", default: "0" },
    search: { type: "boolean", default: false },
    embeddings: { type: "string" },
    "embedding-model": { type: "string", default: "text-embedding-3-small" },
    "caller-header": { type: "string", multiple: true, default: [] },
    help: { type: "boolean", default: false },
  },
});

function quit(message: string): never {
  console.error(message);
  process.exit(2);
}
const number = (name: "timeout-ms" | "ttl-hours" | "max-body") => {
  const value = Number(args[name]);
  return Number.isFinite(value) && value > 0 ? value : quit(`--${name} must be a number above 0`);
};

if (args.help) {
  console.log(HELP);
  process.exit(0);
}
if (!args.upstream) quit(HELP);
const upstream = new URL(args.upstream);
if (upstream.protocol !== "http:" && upstream.protocol !== "https:") quit("--upstream must be http or https");
const basePath = upstream.pathname.replace(/\/+$/, "");
const [listenHost, listenPort] = splitHostPort(args.listen!);
const keyHeader = args["key-header"]!.toLowerCase();
const keyFrom = args["key-from"]?.startsWith("json:") ? args["key-from"].slice(5).split(".") : args["key-from"] ? quit("--key-from must look like json:id") : null;
const releaseOn = new Set(args["release-on"] === "none" ? [] : args["release-on"]!.split(",").map(Number));
const timeoutMs = number("timeout-ms");
const ttlMs = number("ttl-hours") * 3_600_000;
const maxBody = number("max-body");
const adminToken = process.env.ONCE_ADMIN_TOKEN || randomBytes(18).toString("base64url");
const callerHeaders = [
  "authorization", "cookie", "x-api-key", "api-key", "apikey", "x-auth-token", "x-goog-api-key", "private-token", "x-shopify-access-token", "ocp-apim-subscription-key", "stripe-account",
  ...args["caller-header"]!.map((h) => h.toLowerCase()),
];
// The database holds answers from the upstream: only its owner may read it.
process.umask(0o077);
const duplicateWindowMs = Number(args["duplicate-window"]) * 1000;
if (!Number.isFinite(duplicateWindowMs) || duplicateWindowMs < 0) quit("--duplicate-window must be a number of seconds");
const embedder: Embedder | null = args.embeddings ? { url: args.embeddings, model: args["embedding-model"]!, key: process.env.ONCE_EMBEDDINGS_KEY ?? "" } : null;

function splitHostPort(value: string): [string, number] {
  const at = value.lastIndexOf(":");
  const host = value.slice(0, at).replace(/^\[|\]$/g, "");
  const port = Number(value.slice(at + 1));
  return at > 0 && Number.isInteger(port) ? [host, port] : quit("--listen must look like 127.0.0.1:8300");
}
const loopback = (host: string) => host === "localhost" || host === "::1" || (isIPv4(host) && host.startsWith("127."));

// --- the ledger -----------------------------------------------------------------

interface Row {
  key: string;
  fingerprint: string;
  method: string;
  path: string;
  state: "SENDING" | "DONE" | "UNKNOWN";
  status: number | null;
  headers: string | null;
  body: Uint8Array | null;
  note: string | null;
  created_at: number;
  updated_at: number;
}

const db = new DatabaseSync(args.db!);
try {
  // One gateway for each file. A second one fails here, so after a restart every row still in
  // SENDING belongs to a process that is gone.
  db.exec("PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; BEGIN EXCLUSIVE; COMMIT");
} catch {
  quit(`another once-gateway is using ${args.db}`);
}
db.exec(`CREATE TABLE IF NOT EXISTS keys (
  key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, content TEXT, method TEXT NOT NULL, path TEXT NOT NULL, state TEXT NOT NULL,
  status INTEGER, headers TEXT, body BLOB, note TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
db.exec("CREATE INDEX IF NOT EXISTS keys_content ON keys (content, created_at)");
const index = args.search || embedder ? openIndex(db, embedder, (m) => console.error(`once ${new Date().toISOString()} warning   ${m}`)) : null;
const recovered = db
  .prepare("UPDATE keys SET state = 'UNKNOWN', note = 'the gateway stopped while this was being sent', updated_at = ? WHERE state = 'SENDING'")
  .run(Date.now()).changes;

const sql = {
  claim: db.prepare("INSERT OR IGNORE INTO keys (key, fingerprint, content, method, path, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'SENDING', ?, ?)"),
  twin: db.prepare("SELECT key, state, created_at FROM keys WHERE content = ? AND key <> ? AND created_at > ? ORDER BY created_at LIMIT 1"),
  get: db.prepare("SELECT * FROM keys WHERE key = ?"),
  done: db.prepare("UPDATE keys SET state = 'DONE', status = ?, headers = ?, body = ?, note = ?, updated_at = ? WHERE key = ? AND state = 'SENDING'"),
  unknown: db.prepare("UPDATE keys SET state = 'UNKNOWN', note = ?, updated_at = ? WHERE key = ? AND state = 'SENDING'"),
  release: db.prepare("DELETE FROM keys WHERE key = ? AND state = 'SENDING'"),
  list: db.prepare("SELECT key, state, method, path, status, note, created_at, updated_at FROM keys ORDER BY (state = 'UNKNOWN') DESC, updated_at DESC LIMIT 200"),
  counts: db.prepare("SELECT state, count(*) AS n FROM keys GROUP BY state"),
  forget: db.prepare("DELETE FROM keys WHERE key = ? AND state = 'UNKNOWN'"),
  confirm: db.prepare("UPDATE keys SET state = 'DONE', status = NULL, note = 'a person confirmed it happened', updated_at = ? WHERE key = ? AND state = 'UNKNOWN'"),
  // An UNKNOWN row never expires: forgetting it would let it be sent again.
  expire: db.prepare("DELETE FROM keys WHERE state = 'DONE' AND updated_at < ?"),
};
const expire = () => {
  sql.expire.run(Date.now() - ttlMs);
  index?.prune();
};
expire();
setInterval(expire, 600_000).unref();

const metrics = { forwarded: 0, replayed: 0, refused_in_progress: 0, refused_unknown: 0, refused_mismatch: 0, refused_duplicate: 0, held_unknown: 0, released: 0, passed_through: 0 };

// --- the upstream ------------------------------------------------------------------

type Sent =
  | { kind: "ANSWER"; status: number; headers: Record<string, string | string[]>; body: Buffer }
  /** No connection was made, so not one byte of the request left. */
  | { kind: "NOT_SENT"; why: string }
  | { kind: "NO_ANSWER"; why: string };

const forwardable = (headers: IncomingHttpHeaders) => {
  // A header named in `Connection` belongs to this hop too.
  const named = String(headers.connection ?? "").toLowerCase().split(",").map((s) => s.trim());
  return Object.fromEntries(Object.entries(headers).filter(([name, v]) => v !== undefined && !HOP_BY_HOP.has(name) && !named.includes(name))) as Record<string, string | string[]>;
};

function send(method: string, path: string, headers: IncomingHttpHeaders, body: Buffer): Promise<Sent> {
  return new Promise((resolve) => {
    let connected = false;
    let settled = false;
    const finish = (result: Sent) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const secure = upstream.protocol === "https:";
    const req = (secure ? httpsRequest : httpRequest)(
      {
        protocol: upstream.protocol,
        hostname: upstream.hostname.replace(/^\[|\]$/g, ""),
        port: upstream.port || (secure ? 443 : 80),
        method,
        path,
        // A new connection each time: with a reused one, "was anything sent?" has no sure answer.
        agent: false,
        headers: { ...forwardable(headers), host: upstream.host, "content-length": String(body.length) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE) {
            finish({ kind: "NO_ANSWER", why: `the answer (HTTP ${res.statusCode}) is larger than ${MAX_RESPONSE} bytes` });
            req.destroy();
          } else chunks.push(chunk);
        });
        res.on("end", () => finish(res.complete && res.statusCode! >= 200 && res.statusCode! <= 599 ? { kind: "ANSWER", status: res.statusCode!, headers: forwardable(res.headers), body: Buffer.concat(chunks) } : { kind: "NO_ANSWER", why: "the answer was cut off or has no usable status" }));
        res.on("error", (e) => finish({ kind: "NO_ANSWER", why: e.message }));
      },
    );
    const timer = setTimeout(() => {
      finish(connected ? { kind: "NO_ANSWER", why: `no answer in ${timeoutMs} ms` } : { kind: "NOT_SENT", why: `no connection in ${timeoutMs} ms` });
      req.destroy();
    }, timeoutMs);
    req.on("socket", (socket) => socket.once(secure ? "secureConnect" : "connect", () => (connected = true)));
    req.on("error", (e) => finish({ kind: connected ? "NO_ANSWER" : "NOT_SENT", why: e.message }));
    req.end(body);
  });
}

// --- answers --------------------------------------------------------------------

function answer(res: ServerResponse, status: number, headers: Record<string, string | string[]>, body: Buffer | string) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { ...headers, "content-length": String(Buffer.byteLength(body)) });
  res.end(body);
}

/** RFC 9457 "problem details", so a caller can read why without parsing a sentence. */
function problem(res: ServerResponse, status: number, code: string, detail: string, extra: Record<string, string> = {}) {
  answer(res, status, { "content-type": "application/problem+json", ...extra }, JSON.stringify({ type: `urn:once:${code}`, title: code, status, detail }));
}

function read(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= maxBody) chunks.push(chunk);
    });
    req.on("end", () => resolve(size > maxBody ? null : Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function keyOf(req: IncomingMessage, body: Buffer): string | null {
  let value: unknown;
  if (keyFrom) {
    try {
      value = keyFrom.reduce<unknown>((at, part) => (at as Record<string, unknown> | null)?.[part], JSON.parse(body.toString("utf8")));
    } catch {
      return null;
    }
    // A number above 2^53 is rounded when read, and two events would become one.
    if (Number.isSafeInteger(value)) value = String(value);
  } else {
    value = req.headers[keyHeader];
  }
  if (typeof value !== "string") return null;
  // The draft writes the key as a quoted string. Most callers send it bare.
  const key = value.trim().replace(/^"(.*)"$/, "$1");
  return /^[\x21-\x7e]{1,255}$/.test(key) ? key : null;
}

/** Who is calling, as far as the headers say. */
const caller = (req: IncomingMessage) => createHash("sha256").update(JSON.stringify(callerHeaders.map((h) => req.headers[h] ?? null))).digest("hex");

/**
 * What must be the same for two requests to be one request. Who is calling is in it, so a key used by
 * another caller is refused (422) and that caller is never given the stored answer. With --key-from,
 * the sender's event id is the identity, and a redelivery may differ in small fields: only method and
 * path are compared, and a repeat gets the status alone.
 */
function fingerprint(req: IncomingMessage, path: string, body: Buffer): string {
  const hash = createHash("sha256").update(`${req.method}\n${path}\n`);
  if (!keyFrom) hash.update(caller(req)).update(body);
  return hash.digest("hex");
}

/** JSON or form fields with their names in order, so the same content in another order is the same content. */
function canonical(body: Buffer, type: string): string {
  const raw = body.toString("latin1");
  const sorted = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sorted) : v !== null && typeof v === "object" ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sorted(x)])) : v;
  // A long number would be rounded when read, so such a body is compared byte for byte.
  if (!/\d{16}/.test(raw)) {
    if (type.startsWith("application/x-www-form-urlencoded")) return JSON.stringify([...new URLSearchParams(body.toString("utf8"))].sort());
    try {
      return JSON.stringify(sorted(JSON.parse(body.toString("utf8"))));
    } catch {
      // not JSON
    }
  }
  return body.toString("base64");
}

// --- one request -------------------------------------------------------------

async function handle(req: IncomingMessage, res: ServerResponse) {
  const raw = req.url ?? "";
  if (!raw.startsWith("/")) return problem(res, 400, "bad-target", "the request target must be a path");
  if (raw === "/_once" || raw.startsWith("/_once/") || raw.startsWith("/_once?")) return await admin(req, res, raw);

  // The path is joined to the upstream's own, and must not climb out of it.
  const target = new URL(`${upstream.origin}${basePath}${raw}`);
  // Some upstreams decode these into "/" or "..", after the check here has passed.
  if (basePath && ((target.pathname !== basePath && !target.pathname.startsWith(`${basePath}/`)) || /%2f|%5c|%25|%3b|;/i.test(target.pathname))) {
    return problem(res, 400, "bad-target", "the path leaves the upstream's base path, or could");
  }
  const path = target.pathname + target.search;
  if (SAFE.has(req.method!)) return passThrough(req, res, path);
  const body = await read(req);
  if (body === null) return problem(res, 413, "body-too-large", `the body is larger than ${maxBody} bytes; nothing was sent`);

  const key = keyOf(req, body);
  if (!key) {
    // Only a request with no key header at all may pass unprotected. A bad key is a mistake to report,
    // and a webhook without a usable event id is never passed on.
    if (!args["allow-unkeyed"] || keyFrom || req.headers[keyHeader] !== undefined) {
      return problem(res, 400, "key-missing", keyFrom ? `the JSON body has no usable "${keyFrom.join(".")}"; nothing was sent` : `send a ${keyHeader} header of 1 to 255 visible characters; nothing was sent`);
    }
    metrics.passed_through++;
    const out = await send(req.method!, path, req.headers, body);
    return out.kind === "ANSWER" ? answer(res, out.status, out.headers, out.body) : problem(res, 502, "upstream-unreachable", out.why);
  }

  const print = fingerprint(req, path, body);
  const content = createHash("sha256").update(`${req.method}\n${path}\n${caller(req)}\n${canonical(body, String(req.headers["content-type"] ?? ""))}`).digest("hex");
  const now = Date.now();
  // No await from here to the claim, so two callers cannot both pass this look.
  if (duplicateWindowMs && !keyFrom && req.headers["once-allow-duplicate"] !== "1" && !sql.get.get(key)) {
    const twin = sql.twin.get(content, key, now - duplicateWindowMs) as unknown as Pick<Row, "key" | "state" | "created_at"> | undefined;
    if (twin) {
      metrics.refused_duplicate++;
      log("duplicate", req.method!, path, key);
      const ago = Math.round((now - twin.created_at) / 1000);
      return problem(res, 409, "possible-duplicate", `the same request was sent ${ago} s ago with the key ${twin.key} (${twin.state}). Nothing was sent. Do not send it again with a new key; repeat that key to read its answer.`);
    }
  }
  // A query can hold a token, so only its presence is stored. The fingerprint above has all of it.
  const shownPath = target.search ? `${target.pathname}?…` : target.pathname;
  if (sql.claim.run(key, print, content, req.method!, shownPath, now, now).changes !== 1) {
    const row = sql.get.get(key) as unknown as Row;
    if (row.fingerprint !== print) {
      metrics.refused_mismatch++;
      return problem(res, 422, "key-reused", "this key already names a different request; nothing was sent");
    }
    if (row.state === "SENDING") {
      metrics.refused_in_progress++;
      return problem(res, 409, "in-progress", "the first request with this key is still running", { "retry-after": "1" });
    }
    if (row.state === "UNKNOWN") {
      metrics.refused_unknown++;
      return problem(res, 409, "outcome-unknown", `it is not known if this happened (${row.note}). It is not sent again. A person must check and then use /_once/.`);
    }
    metrics.replayed++;
    log("replayed", req.method!, path, key);
    // A webhook sender only needs to know that it arrived. Anyone can post an event id.
    if (keyFrom && row.status !== null) return answer(res, row.status, { "idempotent-replayed": "true" }, "");
    if (row.status === null) return problem(res, 409, "done-without-answer", `${row.note}. The original answer was not received.`, { "idempotent-replayed": "true" });
    return answer(res, row.status, { ...(JSON.parse(row.headers!) as Record<string, string | string[]>), "idempotent-replayed": "true" }, Buffer.from(row.body!));
  }

  // From here the key is ours. Whatever fails, it must not stay in SENDING.
  let sending = false;
  try {
    try {
      index?.add(key, target.pathname, body);
    } catch (e) {
      console.error(`once ${new Date().toISOString()} warning   not indexed: ${(e as Error).message}`);
    }
    const { "once-allow-duplicate": _allow, ...outgoing } = req.headers;
    sending = true;
    const out = await send(req.method!, path, outgoing, body);
    if (out.kind === "NOT_SENT") {
      sql.release.run(key);
      metrics.released++;
      log("not sent", req.method!, path, key);
      return problem(res, 502, "upstream-unreachable", `${out.why}. Nothing was sent, so a retry is safe.`);
    }
    metrics.forwarded++;
    if (out.kind === "NO_ANSWER" || out.status >= 500 || out.status === 408) {
      const why = out.kind === "NO_ANSWER" ? out.why : `the upstream answered HTTP ${out.status}`;
      sql.unknown.run(why, Date.now(), key);
      metrics.held_unknown++;
      log("UNKNOWN", req.method!, path, key);
      if (out.kind === "ANSWER") return answer(res, out.status, { ...out.headers, "once-state": "unknown" }, out.body);
      return problem(res, 504, "outcome-unknown", `${why}. It may have happened. It is not sent again.`, { "once-state": "unknown" });
    }
    // For a webhook only success is final: a forged event that was refused must not block the real one.
    if (releaseOn.has(out.status) || (keyFrom && out.status >= 400)) {
      sql.release.run(key);
      metrics.released++;
      log("released", req.method!, path, key);
      return answer(res, out.status, out.headers, out.body);
    }
    // A cookie belongs to the first caller's session, so it is not stored or replayed.
    const { "set-cookie": _cookie, ...kept } = out.headers;
    sql.done.run(out.status, JSON.stringify(kept), keyFrom ? Buffer.alloc(0) : out.body, null, Date.now(), key);
    log("done", req.method!, path, key);
    answer(res, out.status, out.headers, out.body);
  } catch (e) {
    try {
      if (sending) sql.unknown.run("the gateway failed after sending", Date.now(), key);
      else sql.release.run(key);
    } catch {
      // The store itself is broken. The row stays SENDING, and a restart makes it UNKNOWN.
    }
    throw e;
  }
}

/** A read changes nothing: it is streamed through, whatever its size, and not recorded. */
function passThrough(req: IncomingMessage, res: ServerResponse, path: string) {
  metrics.passed_through++;
  const secure = upstream.protocol === "https:";
  // A body must stay inside its request. Without a length or chunking, Node writes the bytes bare and
  // the upstream reads them as a second request, past every check here.
  const framing: Record<string, string> =
    req.headers["transfer-encoding"] !== undefined ? { "transfer-encoding": "chunked" } : req.headers["content-length"] !== undefined ? { "content-length": req.headers["content-length"] } : {};
  const out = (secure ? httpsRequest : httpRequest)(
    // A new connection, never a shared one.
    { protocol: upstream.protocol, hostname: upstream.hostname.replace(/^\[|\]$/g, ""), port: upstream.port || (secure ? 443 : 80), method: req.method, path, agent: false, headers: { ...forwardable(req.headers), host: upstream.host, ...framing } },
    (answered) => {
      const length = answered.headers["content-length"];
      res.writeHead(answered.statusCode! >= 100 ? answered.statusCode! : 502, { ...forwardable(answered.headers), ...(length === undefined ? {} : { "content-length": length }) });
      answered.pipe(res);
      answered.on("error", () => res.destroy());
    },
  );
  out.setTimeout(timeoutMs, () => out.destroy(new Error(`no answer in ${timeoutMs} ms`)));
  out.on("upgrade", (_answer, socket) => {
    socket.destroy();
    problem(res, 502, "upstream-unreachable", "the upstream asked to change protocols, which the gateway does not do");
  });
  out.on("error", (e) => (res.headersSent ? res.destroy() : problem(res, 502, "upstream-unreachable", e.message)));
  req.pipe(out);
}

const tag = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 8);

/** One line for each decision. Never a body, a header or the whole key: any of them can be a secret. */
function log(what: string, method: string, path: string, key: string) {
  console.error(`once ${new Date().toISOString()} ${what.padEnd(9)} ${method} ${path.split("?")[0]} key#${tag(key)}`);
}

// --- the operator's side ---------------------------------------------------------

/** Always a token: an address or a Host header can be faked, or be a reverse proxy on this machine. */
function allowed(req: IncomingMessage): boolean {
  const given = Buffer.from(String(req.headers.authorization ?? ""));
  const wanted = Buffer.from(`Bearer ${adminToken}`);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

function json(res: ServerResponse, status: number, value: unknown) {
  answer(res, status, { "content-type": "application/json", "cache-control": "no-store" }, JSON.stringify(value));
}

const view = (row: Row) => ({ key: row.key, state: row.state, method: row.method, path: row.path, status: row.status, note: row.note, created_at: row.created_at, updated_at: row.updated_at, ...(index ? { text: index.textOf(row.key) } : {}) });

async function admin(req: IncomingMessage, res: ServerResponse, raw: string) {
  const url = new URL(raw, "http://admin");
  req.resume();
  if (req.method === "GET" && url.pathname === "/_once/health") return json(res, 200, { ok: true });
  if (req.method === "GET" && (url.pathname === "/_once" || url.pathname === "/_once/")) {
    return answer(res, 200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
      "x-content-type-options": "nosniff",
    }, PAGE);
  }
  if (!allowed(req)) return problem(res, 401, "not-allowed", "send Authorization: Bearer <the admin token>");
  if (req.method === "GET" && url.pathname === "/_once/status") {
    const row = sql.get.get(url.searchParams.get("key") ?? "") as unknown as Row | undefined;
    return row ? json(res, 200, view(row)) : problem(res, 404, "not-seen", "this gateway has no request with that key (never seen, released, or expired)");
  }
  if (req.method === "GET" && url.pathname === "/_once/search") {
    if (!index) return problem(res, 404, "search-off", "start the gateway with --search");
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 10, 1), 50);
    const found = await index.search(url.searchParams.get("q") ?? "", limit);
    const results = found.keys.map((k) => sql.get.get(k) as unknown as Row | undefined).filter((r) => r !== undefined).map(view);
    return json(res, 200, { mode: found.mode, results });
  }
  if (req.method === "GET" && url.pathname === "/_once/keys") {
    return json(res, 200, { search: Boolean(index), keys: sql.list.all(), counts: Object.fromEntries((sql.counts.all() as Array<{ state: string; n: number }>).map((c) => [c.state, c.n])), metrics });
  }
  if (req.method === "GET" && url.pathname === "/_once/metrics") {
    const lines = Object.entries(metrics).map(([name, n]) => `once_${name}_total ${n}`);
    for (const c of sql.counts.all() as Array<{ state: string; n: number }>) lines.push(`once_keys{state="${c.state}"} ${c.n}`);
    return answer(res, 200, { "content-type": "text/plain; version=0.0.4" }, `${lines.join("\n")}\n`);
  }
  if (req.method === "POST" && url.pathname === "/_once/resolve") {
    // A custom header forces a browser to ask first, so another site cannot post here unseen.
    if (req.headers["x-once-admin"] !== "1") return problem(res, 403, "not-allowed", "send the header x-once-admin: 1");
    const key = url.searchParams.get("key") ?? "";
    const outcome = url.searchParams.get("outcome");
    if (outcome !== "did-not-happen" && outcome !== "happened") return problem(res, 400, "bad-outcome", "outcome must be did-not-happen or happened");
    const changed = outcome === "happened" ? sql.confirm.run(Date.now(), key).changes : sql.forget.run(key).changes;
    if (changed !== 1) return problem(res, 409, "not-unknown", "only a request whose outcome is not known can be resolved");
    console.error(`once ${new Date().toISOString()} resolved  ${outcome} key#${tag(key)}`);
    return json(res, 200, { resolved: outcome });
  }
  return problem(res, 404, "not-found", "no such page under /_once/");
}

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>once-gateway: requests</title>
<style>
:root{--bg:#05080a;--panel:#0a1014;--line:#24393f;--text:#dceae6;--dim:#8aa09d;--good:#35f0a0;--warn:#f5c451}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 ui-monospace,monospace;padding:16px}
h1{font-size:18px;margin:0 0 4px}p{margin:4px 0 12px;color:var(--dim)}
ul{list-style:none;margin:0;padding:0;display:grid;gap:8px}
li{background:var(--panel);border:1px solid var(--line);padding:10px 12px;overflow-wrap:anywhere}
li.UNKNOWN{border-color:var(--warn)}.state{font-weight:700;color:var(--good)}.UNKNOWN .state{color:var(--warn)}
.note{color:var(--dim)}button,input{font:inherit;background:var(--panel);color:var(--text);border:1px solid var(--line);padding:6px 12px;min-height:32px}
button{cursor:pointer;margin:8px 8px 0 0}button:hover{border-color:var(--good);color:var(--good)}:focus-visible{outline:2px solid var(--good);outline-offset:2px}
label{display:block;margin-bottom:12px}
</style></head><body><main>
<h1>Requests this gateway has seen</h1>
<p id="summary" role="status">Loading…</p>
<label id="auth" hidden>Admin token <input id="token" type="password" autocomplete="off"></label>
<form id="find" role="search" hidden><label>Find a request <input id="q" type="search" autocomplete="off"></label><button>Search</button></form>
<p id="found" role="status"></p>
<ul id="list"></ul>
</main><script>
const $=(id)=>document.getElementById(id);
const given=new URLSearchParams(location.hash.slice(1)).get("token");
if(given){sessionStorage.setItem("once-token",given);history.replaceState(null,"",location.pathname)}
let token=sessionStorage.getItem("once-token")||"";
const headers=()=>token?{authorization:"Bearer "+token}:{};
const el=(tag,text,cls)=>{const n=document.createElement(tag);n.textContent=text;if(cls)n.className=cls;return n};
let shown="",query="",asked=0;
async function load(){
  const mine=++asked;
  let res;
  try{res=await fetch("/_once/keys",{headers:headers()})}catch{$("summary").textContent="The gateway does not answer. This page tries again.";return}
  if(res.status===401){$("auth").hidden=false;$("summary").textContent="Enter the admin token to see the requests.";return}
  if(!res.ok){$("summary").textContent="Not allowed here: "+(await res.json()).detail;return}
  const data=await res.json();
  if(mine!==asked)return;
  const unknown=data.counts.UNKNOWN||0;
  const summary=data.keys.length===0?"No requests yet.":(data.counts.DONE||0)+" done, "+unknown+" not known. "+data.metrics.replayed+" repeats answered without sending again.";
  if($("summary").textContent!==summary)$("summary").textContent=summary;
  $("find").hidden=!data.search;
  let rows=data.keys,found="";
  if(query){
    const r=await (await fetch("/_once/search?q="+encodeURIComponent(query),{headers:headers()})).json();
    if(mine!==asked)return;
    rows=r.results;
    found=rows.length?rows.length+" found for \u201c"+query+"\u201d, best first ("+r.mode+").":"Nothing found for \u201c"+query+"\u201d.";
  }
  if($("found").textContent!==found)$("found").textContent=found;
  const next=JSON.stringify(rows);
  if(next===shown)return;
  shown=next;
  const held=$("list").contains(document.activeElement)?document.activeElement.getAttribute("aria-label"):null;
  $("list").replaceChildren(...rows.map((k)=>{
    const li=el("li","",k.state);
    li.append(el("span",k.state==="UNKNOWN"?"NOT KNOWN":k.state,"state"),document.createTextNode(" "+k.method+" "+k.path),el("div","key "+k.key,"note"));
    if(k.note)li.append(el("div",k.note,"note"));
    if(k.state==="UNKNOWN")for(const [label,outcome] of [["It did not happen","did-not-happen"],["It happened","happened"]]){
      const b=el("button",label);b.setAttribute("aria-label",label+": "+k.method+" "+k.path+", key "+k.key);
      b.onclick=async()=>{await fetch("/_once/resolve?outcome="+outcome+"&key="+encodeURIComponent(k.key),{method:"POST",headers:{...headers(),"x-once-admin":"1"}});shown="";await load();$("summary").focus()};
      li.append(b);
    }
    return li;
  }));
  // A rebuilt list must not take the keyboard user's place away.
  if(held)[...$("list").querySelectorAll("button")].find((b)=>b.getAttribute("aria-label")===held)?.focus();
}
$("summary").tabIndex=-1;
$("find").onsubmit=(e)=>{e.preventDefault();query=$("q").value.trim();shown="";load()};
$("q").oninput=()=>{if(!$("q").value){query="";shown="";load()}};
$("token").oninput=(e)=>{token=e.target.value;sessionStorage.setItem("once-token",token);load()};
load();setInterval(load,2000);
</script></body></html>`;

// --- start and stop -------------------------------------------------------------

const server = createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error(`once ${new Date().toISOString()} error     ${(e as Error).message}`);
    problem(res, 500, "gateway-error", "the gateway failed; if a request was sent, its key is held");
  });
});
server.listen(listenPort, listenHost, () => {
  console.error(`once-gateway on http://${listenHost}:${(server.address() as { port: number }).port} -> ${upstream.origin}${basePath}`);
  const page = `http://${listenHost}:${(server.address() as { port: number }).port}/_once/`;
  console.error(process.env.ONCE_ADMIN_TOKEN ? `requests: ${page}` : `requests: ${page}#token=${adminToken}`);
  if (!loopback(listenHost)) console.error("warning: listening beyond this machine. Put TLS in front, and treat callers as able to use any key.");
  if (recovered) console.error(`${recovered} request(s) were being sent when the gateway last stopped. Their outcome is not known.`);
});
// Finish what is being sent before going away. A forced kill is safe too: those keys become "not known".
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => server.close(() => process.exit(0)));
}
