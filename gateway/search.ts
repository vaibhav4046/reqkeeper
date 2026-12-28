/**
 * Search over the requests the gateway has seen, so a person or an agent can ask "did we already do
 * this?" BM25 (SQLite FTS5) finds the words. With an embeddings endpoint it also finds the meaning,
 * and the two ranked lists are joined by reciprocal rank fusion.
 */

import type { DatabaseSync } from "node:sqlite";

export interface Embedder {
  url: string;
  model: string;
  key: string;
}

/** Field names whose values are never written to the index or sent to an embeddings provider. */
const SECRET = /pass(word)?|pwd|pin(?![a-z])|pin[-_.]?code|otp(?![a-z])|secret|token|authorization|api[-_.]?key|cvv|cvc|card[-_.]?number|account[-_.]?number|iban|ssn|private[-_.]?key/i;
const MAX_TEXT = 4000;

/** A run of 13 to 19 digits that passes the Luhn check is a card number, whatever its field is called. */
function withoutCards(text: string): string {
  return text.replace(/(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g, (run) => {
    const digits = [...run.replace(/\D/g, "")].reverse().map(Number);
    const sum = digits.reduce((n, d, i) => n + (i % 2 ? (d * 2 > 9 ? d * 2 - 9 : d * 2) : d), 0);
    return sum % 10 === 0 ? "[card]" : run;
  });
}

/**
 * The path and the body as "name value" words. Secrets by field name are left out. A body that is
 * neither JSON nor a form is not indexed: there is no way to know what in it is secret.
 */
export function textOf(path: string, body: Buffer): string {
  const words: string[] = [path.split("?")[0]!];
  // `field` is the whole way to the value ("card.number"), `name` its last part.
  const walk = (value: unknown, field: string, name: string) => {
    if (SECRET.test(field)) return;
    if (value !== null && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) walk(v, Array.isArray(value) ? field : field ? `${field}.${k}` : k, Array.isArray(value) ? name : k);
    } else {
      words.push(name, String(value));
    }
  };
  const raw = body.toString("utf8");
  try {
    walk(JSON.parse(raw), "", "");
  } catch {
    if (/^[\w.%+[\]-]+=/.test(raw)) {
      for (const [k, v] of new URLSearchParams(raw)) {
        const field = k.replace(/\[/g, ".").replace(/\]/g, "");
        walk(v, field, field);
      }
    }
  }
  return withoutCards(words.filter(Boolean).join(" ")).slice(0, MAX_TEXT);
}

/** Each word quoted, so what a person types is never read as FTS5 syntax. */
export function ftsQuery(query: string): string {
  return (query.match(/[\p{L}\p{N}]+/gu) ?? []).slice(0, 32).map((w) => `"${w}"`).join(" OR ");
}

/** Reciprocal rank fusion: a result high in either list comes out high. k = 60 is the usual value. */
export function fuse(lists: string[][], k = 60): string[] {
  const score = new Map<string, number>();
  for (const list of lists) list.forEach((id, rank) => score.set(id, (score.get(id) ?? 0) + 1 / (k + rank + 1)));
  return [...score].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let aa = 0;
  let bb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    aa += a[i]! * a[i]!;
    bb += b[i]! * b[i]!;
  }
  return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
}

/** An OpenAI-compatible /embeddings call. OpenAI, Mistral, vLLM and Ollama all accept it. */
export async function embed(e: Embedder, texts: string[]): Promise<Float32Array[]> {
  const res = await fetch(e.url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(e.key ? { authorization: `Bearer ${e.key}` } : {}) },
    body: JSON.stringify({ model: e.model, input: texts }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`embeddings answered HTTP ${res.status}`);
  const { data } = (await res.json()) as { data: Array<{ index: number; embedding: number[] }> };
  return data.sort((a, b) => a.index - b.index).map((d) => Float32Array.from(d.embedding));
}

export interface Found {
  mode: "bm25" | "hybrid";
  keys: string[];
}

export function openIndex(db: DatabaseSync, embedder: Embedder | null, warn: (message: string) => void = () => {}) {
  db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(key UNINDEXED, text)");
  db.exec("CREATE TABLE IF NOT EXISTS vectors (key TEXT PRIMARY KEY, v BLOB NOT NULL)");
  const sql = {
    drop: db.prepare("DELETE FROM search WHERE key = ?"),
    dropVector: db.prepare("DELETE FROM vectors WHERE key = ?"),
    add: db.prepare("INSERT INTO search (key, text) VALUES (?, ?)"),
    addVector: db.prepare("INSERT OR REPLACE INTO vectors (key, v) VALUES (?, ?)"),
    bm25: db.prepare("SELECT key FROM search WHERE search MATCH ? ORDER BY bm25(search) LIMIT 50"),
    vectors: db.prepare("SELECT key, v FROM vectors"),
    text: db.prepare("SELECT text FROM search WHERE key = ?"),
  };
  const pending = new Set<Promise<unknown>>();

  return {
    /** Returns at once. The embedding, if there is one, is made after: a request never waits for it. */
    add(key: string, path: string, body: Buffer) {
      const text = textOf(path, body);
      sql.drop.run(key);
      sql.dropVector.run(key);
      sql.add.run(key, text);
      if (!embedder) return;
      const work = embed(embedder, [text])
        .then(([v]) => void sql.addVector.run(key, new Uint8Array(v!.buffer)))
        .catch((e: Error) => warn(`no embedding for one request: ${e.message}`))
        .finally(() => pending.delete(work));
      pending.add(work);
    },
    /** Waits for the embeddings still on the way. Used by the tests and the evaluation. */
    async settled() {
      await Promise.all(pending);
    },
    textOf: (key: string) => (sql.text.get(key) as { text: string } | undefined)?.text ?? "",
    /** Removes what belongs to a key the ledger no longer has. */
    prune() {
      db.exec("DELETE FROM search WHERE key NOT IN (SELECT key FROM keys); DELETE FROM vectors WHERE key NOT IN (SELECT key FROM keys)");
    },
    async search(query: string, limit: number): Promise<Found> {
      const match = ftsQuery(query);
      if (!match) return { mode: "bm25", keys: [] };
      const words = (sql.bm25.all(match) as Array<{ key: string }>).map((r) => r.key);
      if (!embedder) return { mode: "bm25", keys: words.slice(0, limit) };
      try {
        const [q] = await embed(embedder, [query]);
        const meaning = (sql.vectors.all() as Array<{ key: string; v: Uint8Array }>)
          .map((r) => ({ key: r.key, score: cosine(q!, new Float32Array(r.v.slice().buffer)) }))
          .sort((a, b) => b.score - a.score)
          .slice(0, 50)
          .map((r) => r.key);
        return { mode: "hybrid", keys: fuse([words, meaning]).slice(0, limit) };
      } catch (e) {
        warn(`search used words only: ${(e as Error).message}`);
        return { mode: "bm25", keys: words.slice(0, limit) };
      }
    },
  };
}
