/**
 * Three rules about money: one debt pays at most once, only a plan a human approved pays, and a
 * rejected or expired plan never pays. Each case forces the one ordering that broke the rule.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { encodeCall } from "../src/abi.ts";
import { KeeperHubMcpProvider } from "../src/keeperhub-mcp.ts";
import { KeeperHubProvider } from "../src/keeperhub.ts";
import { obligationId } from "../src/identity.ts";
import { toBaseUnits } from "../src/money.ts";
import { NAMESPACE, ERC20_FEE_PROXY, PAY_SIGNATURE, buildSourceFacts } from "../src/plan.ts";
import type { Policy } from "../src/policy.ts";
import { DRY_RUN_LIMIT_MS, FixtureProvider, PREFLIGHT_RELEASE_AGE_MS } from "../src/provider.ts";
import { settleObligation, type SettleDeps } from "../src/settle.ts";
import { Store } from "../src/store.ts";
import { watchPass, type WatchDeps, type WatchInvoice } from "../src/watch.ts";
import { drainUntilQuiet } from "../src/worker.ts";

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

function decide(store: Store, planHash: string, input: { obligationId: string }, decision: "APPROVED" | "REJECTED", now = 1_000) {
  store.recordApproval({
    planHash,
    obligationId: input.obligationId,
    approver: "human:owner",
    decision,
    restatement: "test",
    now,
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

test("a rejected plan does not hold the debt against a corrected one", async () => {
  const store = new Store();
  const provider = new FixtureProvider();
  const a = invoice(ONE);
  const hashA = await propose(store, provider, a);
  decide(store, hashA, a, "REJECTED"); // what approve.ts --reject records; no settle call follows

  const next = await settleObligation(deps(store, provider), invoice(TWO));
  assert.equal(next.state, "AWAITING_APPROVAL", `${next.refusal}: ${next.detail}`);
  store.close();
});

test("a dry run with no verdict holds a concurrent call for the same plan too", async () => {
  const store = new Store();
  const provider = new FixtureProvider();
  const a = invoice(ONE);
  const hashA = await propose(store, provider, a);
  decide(store, hashA, a, "APPROVED");

  const simulate = provider.simulate.bind(provider);
  let dryRuns = 0;
  provider.simulate = async (body) => {
    if (++dryRuns === 1) {
      await provider.execute({ leaked: true }, "leak"); // the dry run executed and said nothing
      return { kind: "UNKNOWN", code: "timeout", detail: "lost" };
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    return simulate(body);
  };
  const head = gate();
  const d = deps(store, provider, { currentBlock: async () => (await head.wait, 1) });
  const both = [settleObligation(d, a), settleObligation(d, a)];
  head.open();
  const out = await Promise.all(both);

  assert.equal(dryRuns, 1, "the second call ran its own dry run");
  assert.equal(provider.totalSends(), 1, `paid ${provider.totalSends()} times: ${out.map((o) => o.state)}`);
  store.close();
});

test("a crash at the send claim leaves no attempt and keeps the preflight watched", async () => {
  const store = new Store();
  const provider = new FixtureProvider();
  const a = invoice(ONE);
  const hashA = await propose(store, provider, a);
  decide(store, hashA, a, "APPROVED");
  store.rawExecForTests(
    "CREATE TRIGGER crash BEFORE UPDATE OF first_send_at ON attempts BEGIN SELECT RAISE(ABORT, 'crash at the claim'); END",
  );

  await assert.rejects(settleObligation(deps(store, provider), a), /crash at the claim/);
  assert.equal(provider.totalSends(), 0);
  assert.equal(store.getAttempt(1), undefined, "the attempt must roll back with the claim");
  assert.ok(store.pendingJobKinds().includes("OBSERVE_PREFLIGHT"), "nothing would ever look at this debt again");
  store.close();
});

test("with a quorum, every counted approval must still be fresh", async () => {
  const sign = (store: Store, planHash: string, input: { obligationId: string }, approver: string, now: number) =>
    store.recordApproval({ planHash, obligationId: input.obligationId, approver, decision: "APPROVED", restatement: "t", now });
  const late = 1_000 + 900_000; // the last millisecond of an approval given at t = 1000

  for (const [now, slowMs, expected] of [
    [late + 1, 0, "AWAITING_APPROVAL"], // one of the two is already old
    [late - 20, 100, "PLAN_EXPIRED"], // one of the two gets old during the dry run
  ] as const) {
    const store = new Store();
    const provider = new FixtureProvider();
    const a = invoice(ONE);
    const hashA = await propose(store, provider, a);
    sign(store, hashA, a, "human:alice", 1_000);
    sign(store, hashA, a, "human:bob", late - 20);
    const simulate = provider.simulate.bind(provider);
    provider.simulate = async (body) => {
      await new Promise((resolve) => setTimeout(resolve, slowMs));
      return simulate(body);
    };

    const out = await settleObligation(deps(store, provider, { quorum: 2 }), { ...a, now });
    assert.equal(out.state, expected, out.detail);
    assert.equal(provider.totalSends(), 0);
    store.close();
  }
});

test("a call whose preflight was released and taken over neither sends nor closes the new one", async () => {
  for (const late of ["WOULD_SUCCEED", "WOULD_REVERT"] as const) {
    const store = new Store();
    const provider = new FixtureProvider();
    const a = invoice(ONE);
    const hashA = await propose(store, provider, a);
    decide(store, hashA, a, "APPROVED");

    const simulate = provider.simulate.bind(provider);
    const firstDryRun = gate();
    let dryRuns = 0;
    provider.simulate = async (body) => {
      if (++dryRuns === 1) {
        await firstDryRun.wait;
        return late === "WOULD_SUCCEED" ? simulate(body) : { kind: "WOULD_REVERT", detail: "late" };
      }
      await provider.execute({ leaked: true }, "leak"); // this one executes and says nothing
      return { kind: "UNKNOWN", code: "timeout", detail: "lost" };
    };
    const first = settleObligation(deps(store, provider), a);
    await tick();
    // What the worker does when it can prove the first dry run is dead.
    store.setState(a.obligationId, "PREFLIGHT_UNAVAILABLE");
    store.releaseObligation(a.obligationId, hashA);
    await settleObligation(deps(store, provider), { ...a, now: 2_000 }); // the second call
    firstDryRun.open();
    await first;

    assert.equal(provider.totalSends(), 1, `${late}: the first call sent on the second call's preflight`);
    assert.equal(store.getObligation(a.obligationId)?.state, "PAYMENT_PREFLIGHT", late);
    assert.ok(store.pendingJobKinds().includes("OBSERVE_PREFLIGHT"), `${late}: the unanswered dry run is unwatched`);
    store.close();
  }
});

const watched: WatchInvoice = {
  requestId: "01req-watched",
  paymentReference: REF,
  payee: PAYEE,
  amountBaseUnits: ONE,
  feeAmount: "0",
  feeAddress: FEE,
  tokenAddress: FAU,
};
const unpaid = { found: false, scannedBlocks: 450_000, truncated: false, conflictingLogs: [], negativeCorroborations: 2 };
const watchDeps = (store: Store, more: Record<string, unknown> = {}) =>
  ({
    store,
    fetchInvoice: async () => ({
      requestId: watched.requestId,
      paymentReference: REF,
      payee: PAYEE,
      invoiceBaseUnits: ONE,
      feeBaseUnits: "0",
      feeRecipient: FEE,
      tokenAddress: FAU,
    }),
    findPayment: async () => unpaid,
    ...more,
  }) as unknown as WatchDeps;
const signWatched = (store: Store, planHash: string, now: number) =>
  decide(store, planHash, { obligationId: obligationId(NAMESPACE, watched.requestId) }, "APPROVED", now);

test("a watcher that cannot send leaves an approved debt payable", async () => {
  const store = new Store();
  const [first] = await watchPass(watchDeps(store), [watched], 1_000_000);
  assert.equal(first.state, "AWAITING_APPROVAL", first.detail);
  signWatched(store, first.planHash!, 1_010_000);

  const [second] = await watchPass(watchDeps(store), [watched], 1_020_000);
  assert.equal(second.state, "AWAITING_APPROVAL", `${second.state}: ${second.detail}`);
  assert.match(second.detail, /approved; this watcher cannot send/);
  assert.equal(second.approvalCommand, null);
  store.close();
});

test("a watcher does not send an approval that expired while the pass was running", async () => {
  const ttlMs = 3_600_000; // the watcher's policy, src/plan.ts buildPolicy
  const t0 = 1_000_000;
  // Both passes start 500 ms before the approval runs out. The fast one must send: it shows the
  // approval was still good at pass start. The slow one reads the chain for 600 ms first.
  for (const [scanMs, sends] of [
    [0, 1],
    [600, 0],
  ] as const) {
    const store = new Store();
    const provider = new FixtureProvider();
    const [first] = await watchPass(watchDeps(store, { provider }), [watched], t0);
    signWatched(store, first.planHash!, t0);
    const findPayment = async () => {
      await new Promise((resolve) => setTimeout(resolve, scanMs));
      return unpaid;
    };

    await watchPass(watchDeps(store, { provider, findPayment }), [watched], t0 + ttlMs - 500);
    assert.equal(provider.totalSends(), sends, `scan of ${scanMs} ms`);
    store.close();
  }
});

/** A worker that would release at once if only age allowed it: nothing paid, and the nonce moved. */
function drain(store: Store, now: number) {
  const head = 11_700_000;
  return drainUntilQuiet(
    {
      store,
      provider: { receipt: async () => null as never },
      sourceSaysPaid: async () => false,
      sightPayment: async () => ({ ...unpaid, scannedTo: head }),
      payer: PAYEE,
      payerIsDedicated: true,
      readPayerNonce: async () => ({ payer: PAYEE, nonce: 8, pending: 8, head }),
    },
    // Looking far ahead, as resolve.ts and the MCP resolve tool do. It must not age the preflight.
    { now, maxPasses: 3, stepMs: 0, lookaheadMs: 10 * PREFLIGHT_RELEASE_AGE_MS },
  );
}

test("nothing releases a preflight while its dry run can still be running", async () => {
  const store = new Store();
  const provider = new FixtureProvider();
  const a = invoice(ONE);
  const hashA = await propose(store, provider, a);
  decide(store, hashA, a, "APPROVED");
  const dryRun = gate();
  provider.simulate = async () => {
    await dryRun.wait;
    return { kind: "UNKNOWN", code: "timeout", detail: "lost" };
  };
  const slowHead = async () => (await new Promise((resolve) => setTimeout(resolve, 200)), 11_699_000);
  const call = settleObligation(deps(store, provider, { currentBlock: slowHead, payerNonce: async () => 7 }), a);
  while (store.getObligation(a.obligationId)?.state !== "PAYMENT_PREFLIGHT") await tick();

  // Old enough if the age were counted from the start of the call, not from the dry run.
  await drain(store, a.now + PREFLIGHT_RELEASE_AGE_MS + 100);
  assert.equal(store.getObligation(a.obligationId)?.state, "PAYMENT_PREFLIGHT", "released under a live dry run");
  assert.equal(store.getObligation(a.obligationId)?.reservedByPlan, hashA);

  // The control: the same worker does release once the dry run can no longer be running.
  await drain(store, a.now + PREFLIGHT_RELEASE_AGE_MS + 60_000);
  assert.equal(store.getObligation(a.obligationId)?.state, "PREFLIGHT_UNAVAILABLE");
  dryRun.open();
  await call;
  assert.equal(provider.totalSends(), 0);
  store.close();
});

test("a dry run past its limit is aborted and counts as unanswered", async (t) => {
  const store = new Store();
  const provider = new FixtureProvider();
  const a = invoice(ONE);
  const hashA = await propose(store, provider, a);
  decide(store, hashA, a, "APPROVED");
  let seen: AbortSignal | undefined;
  provider.simulate = (_body, signal?: AbortSignal) => {
    seen = signal;
    return new Promise<never>(() => {}); // a provider that ignores the limit and never answers
  };

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const call = settleObligation(deps(store, provider), a);
  await tick();
  t.mock.timers.tick(DRY_RUN_LIMIT_MS);
  const out = await call;

  assert.equal(out.refusal, "EXECUTION_OUTCOME_UNKNOWN", out.detail);
  assert.equal(seen?.aborted, true, "the provider was not told to stop");
  assert.equal(store.getObligation(a.obligationId)?.state, "PAYMENT_PREFLIGHT");
  assert.equal(provider.totalSends(), 0);
  store.close();
});

test("both KeeperHub transports drop a dry run when its signal aborts", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((_url: string, init: { signal: AbortSignal }) =>
    new Promise((_, reject) => {
      if (init.signal.aborted) reject(init.signal.reason);
      init.signal.addEventListener("abort", () => reject(init.signal.reason));
    })) as typeof fetch;
  try {
    const config = { apiKey: "kh_test", chainId: 11155111, rpcUrl: "http://127.0.0.1:1" };
    const body = { chainId: 11155111, ...invoice(ONE).steps[0] };
    for (const provider of [new KeeperHubProvider(config), new KeeperHubMcpProvider(config)]) {
      const started = Date.now();
      await assert.rejects(provider.simulate(body, AbortSignal.timeout(50)), provider.constructor.name);
      assert.ok(Date.now() - started < 5_000, `${provider.constructor.name} kept waiting past the signal`);
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});
