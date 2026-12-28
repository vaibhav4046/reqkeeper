/**
 * Is each settled payment still on the chain?
 *
 *   npm run recheck                 the obligations in .data/live.sqlite, or in REQKEEPER_DB
 *
 * SETTLED means "confirmed at a stated depth", and nothing looks again. A chain can reorganise.
 * This reads each settled payment's transaction once more. It reads only: it moves no state and it
 * has no way to send. A person decides what to do with a payment that no longer holds.
 *
 * Exit 0: each one holds. 1: at least one is gone. 2: none is gone, but one could not be read.
 */

import { existsSync } from "node:fs";

import { DEFAULT_RPC, EVENT_TOPIC, readReceipt, referenceTopic } from "../src/chain.ts";
import { ERC20_FEE_PROXY } from "../src/plan.ts";
import { isPostgres, openStore } from "../src/pg-store.ts";
import { Store } from "../src/store.ts";
import { verdictOf } from "./recheck-verdict.ts";

const target = process.env.REQKEEPER_DB ?? ".data/live.sqlite";
if (!isPostgres(target) && !existsSync(target)) {
  console.error(`no settlement database at ${target}. Nothing to check.`);
  process.exit(2);
}
const store = isPostgres(target) ? openStore(target) : new Store(target);
const settled = store.listObligations(1_000_000).filter((o) => o.state === "SETTLED");
store.close();

const rpcUrl = process.env.SEPOLIA_RPC ?? DEFAULT_RPC;
const count = { HOLDS: 0, GONE: 0, CANNOT_CHECK: 0 };
for (const o of settled) {
  const receipt = o.txHash ? await readReceipt(rpcUrl, o.txHash) : null;
  const wanted = o.paymentReference ? { emitter: ERC20_FEE_PROXY, event: EVENT_TOPIC, reference: referenceTopic(o.paymentReference) } : null;
  const { verdict, why } = verdictOf(receipt, wanted);
  count[verdict]++;
  if (verdict !== "HOLDS") console.log(`  ${verdict.padEnd(13)}${o.requestId}  ${o.txHash ?? "no transaction hash"}  ${why}`);
}
console.log(`${settled.length} settled payment(s): ${count.HOLDS} hold, ${count.GONE} gone, ${count.CANNOT_CHECK} could not be read.`);
process.exit(count.GONE > 0 ? 1 : count.CANNOT_CHECK > 0 ? 2 : 0);
