/**
 * Three rules about money: one debt pays at most once, only a plan a human approved pays, and a
 * rejected or expired plan never pays. Each case forces the one ordering that broke the rule.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { encodeCall } from "../src/abi.ts";
import { obligationId } from "../src/identity.ts";
import { toBaseUnits } from "../src/money.ts";
import { NAMESPACE, ERC20_FEE_PROXY, PAY_SIGNATURE, buildSourceFacts } from "../src/plan.ts";
import type { Policy } from "../src/policy.ts";
import { FixtureProvider } from "../src/provider.ts";
import { settleObligation, type SettleDeps } from "../src/settle.ts";
import { Store } from "../src/store.ts";

const FAU = "0x370DE27fdb7D1Ff1e1BaA7D11c5820a324Cf623C";
const PAYEE = "0xc43d766CB7c48B9B198db87441b97c09e81717A1";
const FEE = "0xAaAa000000000000000000000000000000000001";
const REF = "0x0056a1b2c3d4e5f6";
const ONE = toBaseUnits("1", 18).toString();
const TWO = toBaseUnits("2", 18).toString();

const policy: Policy = {
  version: 1,
  chainId: 11155111,
  token: { address: FAU, decimals: 18, symbol: "FAU" },
  allowedPayees: [PAYEE],
  maxTotalDebitBaseUnits: toBaseUnits("100", 18).toString(),
  allowedFeeRecipients: [FEE],
  maxFeeBaseUnits: ONE,
  planTtlSeconds: 900,
};

/** One invoice (request id + reference) at a given amount. A new amount is a new plan. */
function invoice(amount: string, requestId = "01req-paid-once", paymentReference = REF) {
  const facts = buildSourceFacts({
    requestId,
    paymentReference,
    payee: PAYEE,
    amountBaseUnits: amount,
    maxTotalDebitBaseUnits: amount,
    feeAmount: "0",
    feeAddress: FEE,
    tokenAddress: FAU,
  });
  return {
    namespace: NAMESPACE,
    requestId,
    obligationId: obligationId(NAMESPACE, requestId),
    paymentReference,
    facts,
    steps: [
      {
        kind: "REQUEST_PAYMENT",
        to: ERC20_FEE_PROXY,
        data: encodeCall(PAY_SIGNATURE, [FAU, PAYEE, amount, paymentReference, "0", FEE]),
        value: "0",
      },
    ],
    now: 1_000,
  };
}

/** A promise the test opens by hand, to force one exact interleaving. */
function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => (open = resolve));
  return { wait, open };
}
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

const deps = (store: Store, provider: FixtureProvider, more: Partial<SettleDeps> = {}): SettleDeps => ({
  store,
  provider,
  policy,
  sourceSaysPaid: async () => true,
  ...more,
});

function decide(store: Store, planHash: string, input: { obligationId: string }, decision: "APPROVED" | "REJECTED") {
  store.recordApproval({
    planHash,
    obligationId: input.obligationId,
    approver: "human:owner",
    decision,
    restatement: "test",
    now: 1_000,
  });
}

/** Propose a plan (no decision yet) and return its hash. */
async function propose(store: Store, provider: FixtureProvider, input: ReturnType<typeof invoice>) {
  const out = await settleObligation(deps(store, provider), input);
  assert.equal(out.state, "AWAITING_APPROVAL", out.detail);
  return out.planHash!;
}

test("F1: one debt pays at most once when a slow call overlaps a rejection and a corrected plan", async () => {
  const store = new Store();
  const provider = new FixtureProvider();
  const rpcA = gate(); // plan A: a slow chain-head read
  const simB = gate(); // plan B: a slow dry run
  const send = gate(); // the provider answers both sends late

  const execute = provider.execute.bind(provider);
  provider.execute = async (body, key) => {
    const result = await execute(body, key);
    await send.wait;
    return result;
  };

  const a = invoice(ONE);
  const hashA = await propose(store, provider, a);
  decide(store, hashA, a, "APPROVED");
  const slowA = settleObligation(deps(store, provider, { currentBlock: async () => (await rpcA.wait, 1) }), a);
  await tick();

  decide(store, hashA, a, "REJECTED"); // the human changes their mind
  await settleObligation(deps(store, provider), a); // an agent retry: releases plan A

  const b = invoice(TWO); // the corrected invoice, same debt
  const hashB = await propose(store, provider, b);
  decide(store, hashB, b, "APPROVED");
  const simulate = provider.simulate.bind(provider);
  let held = false;
  provider.simulate = async (body) => {
    if (!held) {
      held = true;
      await simB.wait;
    }
    return simulate(body);
  };
  const runB = settleObligation(deps(store, provider), b);
  await tick();

  rpcA.open(); // the old call wakes up and sends the rejected plan
  await tick();
  simB.open();
  await tick();
  send.open();
  await Promise.allSettled([slowA, runB]);

  assert.equal(provider.totalSends(), 1, `the debt was paid ${provider.totalSends()} times`);
  store.close();
});

test("F2: a plan rejected before the send never pays", async () => {
  const store = new Store();
  const provider = new FixtureProvider();
  const a = invoice(ONE);
  const hashA = await propose(store, provider, a);
  decide(store, hashA, a, "APPROVED");

  const simulate = provider.simulate.bind(provider);
  provider.simulate = async (body) => {
    decide(store, hashA, a, "REJECTED"); // the human rejects while the dry run is in flight
    return simulate(body);
  };
  await settleObligation(deps(store, provider), a);

  assert.equal(provider.totalSends(), 0, "a rejected plan was sent");
  store.close();
});

test("F3: a rejection is permanent for the plan it rejected", async () => {
  const store = new Store();
  const provider = new FixtureProvider();
  const a = invoice(ONE);
  const hashA = await propose(store, provider, a);
  decide(store, hashA, a, "REJECTED");
  const refused = await settleObligation(deps(store, provider), a);
  assert.equal(refused.state, "REVIEW_REJECTED");

  decide(store, hashA, a, "APPROVED"); // scripts/approve.ts allows this after a rejection
  await settleObligation(deps(store, provider), a);

  assert.equal(provider.totalSends(), 0, "a rejected plan was sent");
  store.close();
});

test("F4: one payment reference pays at most once, even for a direct library caller", async () => {
  const store = new Store();
  const provider = new FixtureProvider();
  const other = "0x00ff00ff00ff00ff";

  // Obligation 1 is stored under REF, then rejected. It is proposed again with another reference.
  const first = invoice(ONE);
  const hashFirst = await propose(store, provider, first);
  decide(store, hashFirst, first, "REJECTED");
  await settleObligation(deps(store, provider), first);

  const swapped = invoice(ONE, "01req-paid-once", other);
  const s = await settleObligation(deps(store, provider), swapped);
  if (s.planHash) {
    decide(store, s.planHash, swapped, "APPROVED");
    await settleObligation(deps(store, provider), swapped);
  }

  // Obligation 2 carries the swapped reference. The store never recorded it for obligation 1.
  const second = invoice(ONE, "01req-second", other);
  const t = await settleObligation(deps(store, provider), second);
  if (t.planHash) {
    decide(store, t.planHash, second, "APPROVED");
    await settleObligation(deps(store, provider), second);
  }

  assert.ok(provider.totalSends() <= 1, `reference ${other} was paid ${provider.totalSends()} times`);
  store.close();
});

test("F5: an approval that expires during the dry run never pays", async () => {
  const store = new Store();
  const provider = new FixtureProvider();
  const a = invoice(ONE);
  const hashA = await propose(store, provider, a);
  decide(store, hashA, a, "APPROVED"); // decided at t = 1000, good for 900 s

  const simulate = provider.simulate.bind(provider);
  provider.simulate = async (body) => {
    await new Promise((resolve) => setTimeout(resolve, 100)); // the dry run takes 100 ms
    return simulate(body);
  };
  // The call starts 20 ms before the approval runs out.
  await settleObligation(deps(store, provider), { ...a, now: 1_000 + 900_000 - 20 });

  assert.equal(provider.totalSends(), 0, "an expired approval was sent");
  store.close();
});

test("a refusal at the send leaves no debt stuck: the next plan still pays once", async () => {
  for (const cause of ["REVIEW_REJECTED", "PLAN_EXPIRED"] as const) {
    const store = new Store();
    const provider = new FixtureProvider();
    const a = invoice(ONE);
    const hashA = await propose(store, provider, a);
    decide(store, hashA, a, "APPROVED");

    const simulate = provider.simulate.bind(provider);
    provider.simulate = async (body) => {
      if (cause === "REVIEW_REJECTED") decide(store, hashA, a, "REJECTED");
      else await new Promise((resolve) => setTimeout(resolve, 100));
      return simulate(body);
    };
    const now = cause === "PLAN_EXPIRED" ? 1_000 + 900_000 - 20 : a.now;
    const refused = await settleObligation(deps(store, provider), { ...a, now });

    assert.equal(refused.state, cause);
    assert.equal(refused.providerWriteIssued, false);
    assert.equal(store.getObligation(a.obligationId)?.reservedByPlan, null, "the debt is still held");
    assert.equal(store.pendingJobCount(), 0, "a job still waits for a send that will not happen");

    // A rejected plan needs a correction. An expired one may be approved again as it is, and it
    // then reuses the unsent attempt row.
    provider.simulate = simulate;
    const b = cause === "REVIEW_REJECTED" ? invoice(TWO) : a;
    const hashB = cause === "REVIEW_REJECTED" ? await propose(store, provider, b) : hashA;
    decide(store, hashB, b, "APPROVED");
    const paid = await settleObligation(deps(store, provider), b);
    assert.equal(paid.state, "SETTLED", paid.detail);
    assert.equal(provider.totalSends(), 1);
    store.close();
  }
});
