/** A settled payment is looked at again: what counts as still there, gone, or unknown. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { verdictOf, type Seen } from "../scripts/recheck-verdict.ts";

const wanted = { emitter: "0xAAaa000000000000000000000000000000000001", event: "0xe1", reference: "0xf1" };
const log = { address: wanted.emitter.toLowerCase(), topics: ["0xE1", "0xF1"] };
const seen = (receiptStatus: Seen["receiptStatus"], logs?: Seen["logs"]): Seen => ({ receiptStatus, logs });

describe("recheck: is a settled payment still on the chain", () => {
  test("a successful receipt that still carries the payment holds", () => {
    assert.equal(verdictOf(seen("success", [log]), wanted).verdict, "HOLDS");
  });

  test("a transaction that is unknown, reverted, or pays something else is gone", () => {
    for (const receipt of [
      seen("not_found"),
      seen("reverted", [log]),
      seen("success", []),
      seen("success", [{ ...log, address: "0x0000000000000000000000000000000000000002" }]),
      seen("success", [{ ...log, topics: ["0xe1", "0xf2"] }]),
    ]) {
      assert.equal(verdictOf(receipt, wanted).verdict, "GONE", JSON.stringify(receipt));
    }
  });

  test("an endpoint that does not answer is neither", () => {
    for (const [receipt, facts] of [
      [seen("timeout"), wanted],
      [seen("success"), wanted],
      [null, wanted],
      [seen("success", [log]), null],
    ] as const) {
      assert.equal(verdictOf(receipt, facts).verdict, "CANNOT_CHECK");
    }
  });
});
