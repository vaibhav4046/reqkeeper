/** `npm run test:once` */

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const ONCE = fileURLToPath(new URL("once.ts", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "once-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const env = { ...process.env, ONCE_DB: join(dir, "ledger.db"), NODE_NO_WARNINGS: "1" };
const args = (...rest: string[]) => ["--experimental-strip-types", ONCE, ...rest];
const once = (...rest: string[]) => spawnSync(process.execPath, args(...rest), { env, encoding: "utf8" });

/** A job that leaves one mark each time it really runs. */
const mark = (file: string, then = "") => [process.execPath, "-e", `require("fs").appendFileSync(${JSON.stringify(file)}, "x");${then}`];
const marks = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").length : 0);

describe("once", () => {
  test("a job that ended well is not run again", () => {
    const file = join(dir, "a");
    assert.equal(once("run", "a", "--", ...mark(file)).status, 0);
    const second = once("run", "a", "--", ...mark(file));
    assert.equal(second.status, 0);
    assert.match(second.stderr, /already done/);
    assert.equal(marks(file), 1);
  });

  test("20 callers at the same time run it one time", async () => {
    const file = join(dir, "b");
    const call = () =>
      new Promise<number | null>((resolve) => spawn(process.execPath, args("run", "b", "--", ...mark(file)), { env }).on("close", resolve));
    const codes = await Promise.all(Array.from({ length: 20 }, call));
    assert.equal(marks(file), 1);
    // The others were told "done" (0) or "running now" (2). None of them failed in another way.
    assert.deepEqual(codes.filter((c) => c !== 0 && c !== 2), []);
  });

  test("a job that failed is not known, and is not run again by itself", () => {
    const file = join(dir, "c");
    const job = mark(file, "process.exit(7)");
    assert.equal(once("run", "c", "--", ...job).status, 1);
    const again = once("run", "c", "--", ...job);
    assert.equal(again.status, 2);
    assert.match(again.stderr, /not known/);
    assert.equal(marks(file), 1);
  });

  test("a person can say it did not happen, and then it runs", () => {
    const file = join(dir, "d");
    const job = mark(file, "process.exit(1)");
    once("run", "d", "--", ...job);
    assert.equal(once("forget", "d", "--not-done").status, 0);
    once("run", "d", "--", ...job);
    assert.equal(marks(file), 2);
  });

  test("a done job cannot be forgotten", () => {
    once("run", "e", "--", ...mark(join(dir, "e")));
    assert.equal(once("forget", "e", "--not-done").status, 2);
  });

  test("one id cannot name two commands", () => {
    const file = join(dir, "f");
    once("run", "f", "--", ...mark(file));
    const other = once("run", "f", "--", ...mark(file, "1"));
    assert.equal(other.status, 3);
    assert.equal(marks(file), 1);
  });

  test("a job whose wrapper died is not known, and is not run again", () => {
    const file = join(dir, "g");
    // The job kills the process that waits for it, as a dead computer or `kill -9` would.
    const job = mark(file, `process.kill(process.ppid, "SIGKILL")`);
    once("run", "g", "--", ...job);
    assert.match(once("list").stdout, /UNKNOWN\s+g\b/);
    assert.equal(once("run", "g", "--", ...job).status, 2);
    assert.equal(marks(file), 1);
  });

  test("a command that outlives its wrapper cannot be forgotten while it runs", async () => {
    const file = join(dir, "i");
    const job = mark(file, `process.kill(process.ppid, "SIGKILL"); setTimeout(() => {}, 3000)`);
    // Not once(): that would wait for the output of the command that lives on.
    await new Promise((resolve) => spawn(process.execPath, args("run", "i", "--", ...job), { env, stdio: "ignore" }).on("exit", resolve));
    assert.equal(once("forget", "i", "--not-done").status, 2);
    assert.equal(once("run", "i", "--", ...job).status, 2);
    await new Promise((resolve) => setTimeout(resolve, 3500));
    assert.equal(once("forget", "i", "--not-done").status, 0);
    assert.equal(marks(file), 1);
  });

  test("a command cannot act before its process is written down, however slow the disk is", { skip: process.platform === "win32" && "Windows: the command starts at once, see once.ts" }, async () => {
    // Makes the wrapper slow at exactly that write, as a loaded machine can be.
    const slow = join(dir, "slow.mjs");
    writeFileSync(slow, `import { DatabaseSync } from "node:sqlite";
const prepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (sql) {
  if (sql.startsWith("UPDATE jobs SET child")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500);
  return prepare.call(this, sql);
};`);
    const file = join(dir, "j");
    const job = mark(file, `process.kill(process.ppid, "SIGKILL"); setTimeout(() => {}, 4000)`);
    await new Promise((resolve) => spawn(process.execPath, ["--import", pathToFileURL(slow).href, ...args("run", "j", "--", ...job)], { env, stdio: "ignore" }).on("exit", resolve));
    assert.equal(marks(file), 1);
    assert.equal(once("forget", "j", "--not-done").status, 2, "the command still runs, so it cannot be forgotten");
    await new Promise((resolve) => setTimeout(resolve, 4500));
    assert.equal(once("forget", "j", "--not-done").status, 0);
  });

  test("a command that is not there is reported, and bad use prints the usage", () => {
    assert.equal(once("run", "h", "--", join(dir, "no-such-program")).status, 1);
    assert.equal(once("run", "h").status, 64);
  });
});
