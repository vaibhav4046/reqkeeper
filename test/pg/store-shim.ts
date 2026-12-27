/** `Store`, but every database path becomes its own PostgreSQL schema. Test use only. */

import { createHash, randomUUID } from "node:crypto";

import { openPostgres } from "../../src/pg-store.ts";
import { Store as SqliteStore, type SqlDb } from "../../src/store.ts";

export * from "../../src/store.ts";

export class Store extends SqliteStore {
  constructor(path: string | SqlDb = ":memory:") {
    // A test that brings its own connection keeps it.
    if (typeof path !== "string") {
      super(path);
      return;
    }
    const name = path === ":memory:" ? randomUUID() : createHash("sha256").update(path).digest("hex");
    super(openPostgres(`${process.env.REQKEEPER_PG_URL}?schema=t_${name.replaceAll("-", "").slice(0, 32)}`));
  }
}
