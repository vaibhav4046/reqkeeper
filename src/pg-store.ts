/**
 * The same `Store`, on PostgreSQL.
 *
 * `Store` is synchronous and its invariants were proved that way: a check and the write after it
 * cannot be interleaved by another caller in the same process. So this does not re-write the
 * store. It gives the store a synchronous connection that speaks PostgreSQL, and translates the
 * few spellings that differ. One store, two databases, one set of rules.
 *
 * ponytail: every write transaction takes one advisory lock, which is exactly SQLite's
 * BEGIN IMMEDIATE, so writes are serial across the whole database. The hash-chained audit log
 * needs a total order anyway. If write rate ever matters, lock the obligation row instead and
 * give the audit chain its own lock.
 */

import { MessageChannel, Worker, receiveMessageOnPort } from "node:worker_threads";

import { Store, type SqlDb } from "./store.ts";

const LOCK = "SELECT pg_advisory_xact_lock(7352001)";
/** Past this the connection is abandoned: a late answer must never be read as the next one. */
const ANSWER_LIMIT_MS = 30_000;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS obligations (
  obligation_id     TEXT PRIMARY KEY,
  namespace         TEXT NOT NULL,
  request_id        TEXT NOT NULL,
  state             TEXT NOT NULL,
  source_facts_json TEXT NOT NULL,
  source_facts_hash TEXT NOT NULL,
  reserved_by_plan  TEXT,
  row_version       BIGINT NOT NULL DEFAULT 1,
  created_at        BIGINT NOT NULL,
  updated_at        BIGINT NOT NULL,
  preflight_block   BIGINT,
  anchor_block      BIGINT,
  preflight_nonce   BIGINT,
  payment_reference TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS obligations_identity ON obligations (namespace, request_id);
CREATE UNIQUE INDEX IF NOT EXISTS obligations_reference ON obligations (payment_reference)
  WHERE payment_reference IS NOT NULL;
CREATE TABLE IF NOT EXISTS plans (
  plan_hash         TEXT PRIMARY KEY,
  obligation_id     TEXT NOT NULL REFERENCES obligations(obligation_id),
  version           BIGINT NOT NULL,
  policy_hash       TEXT NOT NULL,
  source_facts_hash TEXT NOT NULL,
  plan_json         TEXT NOT NULL,
  total_debit_base  TEXT NOT NULL,
  expires_at        BIGINT NOT NULL,
  created_at        BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS approvals (
  id            BIGSERIAL PRIMARY KEY,
  plan_hash     TEXT NOT NULL REFERENCES plans(plan_hash),
  obligation_id TEXT NOT NULL,
  approver      TEXT NOT NULL,
  decision      TEXT NOT NULL,
  restatement   TEXT NOT NULL,
  reason        TEXT,
  decided_at    BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS attempts (
  id              BIGSERIAL PRIMARY KEY,
  obligation_id   TEXT NOT NULL REFERENCES obligations(obligation_id),
  plan_hash       TEXT NOT NULL,
  step_index      BIGINT NOT NULL,
  idempotency_key TEXT NOT NULL,
  endpoint        TEXT NOT NULL,
  body_json       TEXT NOT NULL,
  first_send_at   BIGINT,
  outcome         TEXT,
  execution_id    TEXT,
  tx_hash         TEXT,
  created_at      BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS attempts_step ON attempts (plan_hash, step_index);
CREATE TABLE IF NOT EXISTS jobs (
  id                 BIGSERIAL PRIMARY KEY,
  kind               TEXT NOT NULL,
  dedupe_key         TEXT NOT NULL UNIQUE,
  obligation_id      TEXT NOT NULL,
  attempt_id         BIGINT,
  status             TEXT NOT NULL DEFAULT 'pending',
  due_at             BIGINT NOT NULL,
  attempts           BIGINT NOT NULL DEFAULT 0,
  lease_expires_at   BIGINT NOT NULL DEFAULT 0,
  fencing_generation BIGINT NOT NULL DEFAULT 0,
  last_error_code    TEXT,
  created_at         BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_ready ON jobs (status, due_at);
CREATE TABLE IF NOT EXISTS audit (
  id            BIGSERIAL PRIMARY KEY,
  obligation_id TEXT,
  actor         TEXT NOT NULL,
  action        TEXT NOT NULL,
  detail_json   TEXT NOT NULL,
  at            BIGINT NOT NULL,
  prev_hash     TEXT NOT NULL DEFAULT '',
  row_hash      TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS audit_head (id BIGINT PRIMARY KEY CHECK (id = 1), row_hash TEXT NOT NULL, rows BIGINT NOT NULL);
`;

/**
 * Blocks until the worker sets the flag, or the limit passes.
 *
 * A wake is not an answer. The worker sets the flag and then notifies. This thread can see the flag,
 * go on, and already wait for its NEXT answer when that notify arrives. So the flag is read again
 * after each wake. With one wait and no loop, the connection was abandoned as "did not answer".
 */
export function waitForAnswer(signal: Int32Array, limitMs: number): boolean {
  const deadline = Date.now() + limitMs;
  while (Atomics.load(signal, 0) === 0) {
    const left = deadline - Date.now();
    if (left <= 0) return false;
    Atomics.wait(signal, 0, 0, left);
  }
  return true;
}

/** SQLite spellings the store uses, in PostgreSQL. Exported for its test. */
export function toPostgres(sql: string): string {
  let n = 0;
  const out = sql
    .replace(/\?/g, () => `$${++n}`)
    // PostgreSQL folds an unquoted alias to lower case, and the store reads `row.rowVersion`.
    .replace(/\bAS ([a-z]+[A-Z]\w*)/g, 'AS "$1"')
    .replace("last_insert_rowid()", "lastval()");
  return /^\s*INSERT OR IGNORE\b/.test(out) ? `${out.replace("INSERT OR IGNORE", "INSERT")} ON CONFLICT DO NOTHING` : out;
}

interface Reply {
  rows: Array<Record<string, unknown>>;
  rowCount: number;
  command?: string;
  error?: { message: string; code?: string; constraint?: string };
}

/** `url` may carry `?schema=name` to keep one database's tables apart from another's. */
export function openPostgres(url: string): SqlDb {
  const parsed = new URL(url);
  const schema = parsed.searchParams.get("schema") ?? "public";
  parsed.searchParams.delete("schema");
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error(`not a schema name: ${schema}`);

  const signal = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL("./pg-worker.ts", import.meta.url), {
    workerData: { port: port2, signal, url: parsed.href },
    transferList: [port2],
  });
  worker.unref();
  port1.unref();
  let broken = false;
  let inTransaction = false;

  const call = (message: { sql: string; params: unknown[] } | { close: true }): Reply => {
    if (broken) throw new Error("this PostgreSQL connection is closed");
    Atomics.store(signal, 0, 0);
    port1.postMessage(message);
    waitForAnswer(signal, ANSWER_LIMIT_MS);
    const reply = receiveMessageOnPort(port1)?.message as Reply | undefined;
    if (!reply) {
      // Whether the statement ran is unknown, which is why nothing retries it here.
      broken = true;
      void worker.terminate();
      throw new Error("PostgreSQL did not answer; the connection is abandoned");
    }
    if (reply.error) {
      const { code, constraint, message: text } = reply.error;
      // settle.ts turns a lost race into a refusal by this exact sentence.
      const spelled =
        code === "23505" && constraint === "obligations_reference"
          ? "UNIQUE constraint failed: obligations.payment_reference"
          : text;
      throw Object.assign(new Error(spelled), { sqlState: code });
    }
    return reply;
  };
  const query = (sql: string, params: unknown[] = []): Reply => call({ sql: toPostgres(sql), params });

  // Fifty processes creating one schema at once collide inside PostgreSQL's catalogue.
  call({
    sql: `BEGIN; ${LOCK}; CREATE SCHEMA IF NOT EXISTS ${schema}; SET search_path TO ${schema}; ${SCHEMA} COMMIT`,
    params: [],
  });

  return {
    exec(sql) {
      const verb = sql.trim();
      if (/^BEGIN\b/i.test(verb)) {
        // PostgreSQL only warns on a nested BEGIN, and the inner COMMIT would then end the OUTER
        // transaction half way. `Store.audit` relies on SQLite's refusal, so refuse the same way.
        if (inTransaction) throw new Error("cannot start a transaction within a transaction");
        try {
          call({ sql: `BEGIN; ${LOCK}`, params: [] });
        } catch (e) {
          // BEGIN may have run and the lock failed. Leave no aborted transaction behind.
          if (!broken) call({ sql: "ROLLBACK", params: [] });
          throw e;
        }
        inTransaction = true;
        return;
      }
      if (/^(COMMIT|ROLLBACK)\b/i.test(verb)) {
        inTransaction = false;
        // An abandoned connection rolls back on the server. To throw here would hide the first error.
        if (broken && /^ROLLBACK/i.test(verb)) return;
        const reply = call({ sql: verb, params: [] });
        // COMMIT on a failed transaction answers ROLLBACK and raises nothing.
        if (/^COMMIT/i.test(verb) && reply.command === "ROLLBACK") {
          throw new Error("PostgreSQL rolled the transaction back instead of committing it");
        }
        return;
      }
      query(sql);
    },
    prepare: (sql) => ({
      get: (...params) => query(sql, params).rows[0],
      all: (...params) => query(sql, params).rows,
      run: (...params) => ({ changes: query(sql, params).rowCount }),
    }),
    close() {
      if (broken) return;
      try {
        call({ close: true });
      } finally {
        broken = true;
        void worker.terminate();
      }
    },
  };
}

export const isPostgres = (target: string): boolean => /^postgres(ql)?:\/\//.test(target);

/** A `postgres://` URL opens PostgreSQL. Anything else is a SQLite path, as before. */
export function openStore(target: string): Store {
  return new Store(isPostgres(target) ? openPostgres(target) : target);
}

/**
 * A PostgreSQL address holds a password. So a command takes it from `REQKEEPER_DB` only: on a
 * command line it would show in the process list, in shell history and in the commands printed here.
 */
export const URL_ON_COMMAND_LINE =
  "Give a PostgreSQL address in the REQKEEPER_DB variable, not in --db: it holds a password.";
