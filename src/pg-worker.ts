/** The PostgreSQL connection, on its own thread, so the caller can block on each answer. */

import { workerData, type MessagePort } from "node:worker_threads";
import pg from "pg";

const { port, signal, url } = workerData as { port: MessagePort; signal: Int32Array; url: string };

// int8 and COUNT(*) arrive as strings by default. Every one here is a millisecond clock, a block
// number or a row count, all far inside Number's exact range.
pg.types.setTypeParser(20, Number);

const client = new pg.Client({ connectionString: url });
// A dropped connection surfaces on the next query. Without a listener it would kill the thread.
client.on("error", () => {});
const connected = client.connect();
connected.catch(() => {});

port.on("message", async (m: { sql: string; params: unknown[] } | { close: true }) => {
  let reply: unknown;
  try {
    await connected;
    if ("close" in m) {
      await client.end();
      reply = { rows: [], rowCount: 0 };
    } else {
      // A string with several statements returns one result per statement. The last one answers.
      const res = await client.query(m.sql, m.params.length ? m.params : undefined);
      const r = Array.isArray(res) ? res[res.length - 1] : res;
      reply = { rows: r.rows, rowCount: r.rowCount ?? 0, command: r.command };
    }
  } catch (e) {
    const { message, code, constraint } = e as { message: string; code?: string; constraint?: string };
    reply = { error: { message, code, constraint } };
  }
  port.postMessage(reply);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
});
