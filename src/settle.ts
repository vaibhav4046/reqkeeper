/**
 * The dispatch protocol. One function owns the order of checks, because the order IS the
 * safety property: everything that can refuse must refuse before the attempt is committed,
 * and nothing may reach the provider without a durable attempt row behind it.
 */

import { decodePaymentLogFields, matchPaymentLog, type PaymentExpectation } from "./chain.ts";
import { canReplan, type State } from "./machine.ts";
import { ERC20_FEE_PROXY, decodeAllowedCall } from "./calldata-gate.ts";
import { idempotencyKey, obligationId, planHash as hashPlan, policyHash as hashPolicy, sourceFactsHash } from "./identity.ts";
import { checkPolicy, type Policy, type SourceFacts } from "./policy.ts";
import { toHuman } from "./money.ts";
import type { ExecutionProvider, SimulateOutcome } from "./provider.ts";
import { DRY_RUN_LIMIT_MS, ProviderError, belowConfirmationDepth, minConfirmations } from "./provider.ts";
import type { Store } from "./store.ts";

export interface SettleInput {
  readonly namespace: string;
  readonly requestId: string;
  /**
   * The invoice's payment reference. This, not the request id, is what the chain carries and
   * what makes two proposals the same debt.
   *
   * Required. It used to be optional, and the live settlement script did not pass it — so on
   * the one path that moved real money the partial UNIQUE index (`WHERE payment_reference IS
   * NOT NULL`) never applied and there was no duplicate defence at all. An optional identity
   * is not an identity.
   */
  readonly paymentReference: string;
  /**
   * How many actions on the invoice's Request channel did not authenticate and were ignored.
   *
   * Told to the human in the approval sentence and carried nowhere else: it is a fact about the
   * channel, not about the payment, and putting it in the facts would put it in the plan hash --
   * where a stranger appending junk to a public channel could invalidate an approval at will.
   */
  readonly ignoredActions?: number;
  readonly obligationId: string;
  readonly facts: SourceFacts;
  readonly steps: ReadonlyArray<{ kind: string; to: string; data: string; value: string }>;
  /** Human decision, supplied out of band. Absent means nobody has approved yet. */
  /**
   * `decidedAt` is when the HUMAN decided, and it is set when a caller is replaying a decision it
   * read from the store rather than carrying a fresh one.
   *
   * Without it the age of a decision is laundered: `settle_obligation` reads the recorded
   * approval, hands it back as an argument, and `recordApproval` stamps the new row with `now` —
   * so a yes given days ago is indistinguishable from one given this second, on every call, for
   * ever. The only thing bounding it was the plan row's expiry, which is the wrong clock and is
   * refreshed by re-proposal.
   */
  readonly approval?: {
    approver: string;
    decision: "APPROVED" | "REJECTED";
    reason?: string;
    decidedAt?: number;
  };
  readonly now: number;
  /** Facts as they are at dispatch time; a change since planning invalidates the plan. */
  readonly factsAtDispatch?: SourceFacts;
}

export interface SettleOutcome {
  readonly state: State;
  readonly refusal?: string;
  readonly detail: string;
  /** True if any provider write was issued. A correct refusal must leave this false. */
  readonly providerWriteIssued: boolean;
  readonly txHash?: string;
  readonly planHash?: string;
  readonly restatement?: string;
}

export interface SettleDeps {
  readonly store: Store;
  readonly provider: ExecutionProvider;
  readonly policy: Policy;
  /**
   * Independent reconciliation. Must confirm THIS transaction paid THIS amount: a boolean
   * over the payment reference alone accepts a different transaction's evidence, which is
   * how a duplicate obligation reported SETTLED using the first payment's log.
   */
  readonly sourceSaysPaid: (requestId: string, txHash: string) => Promise<boolean>;
  /**
   * The current chain head, read immediately before the dry run.
   *
   * Recorded so the recovery path can tell absence from not-yet-mined: a scan cannot see the
   * mempool, so "no log anywhere" only means "nothing was broadcast" once the chain has moved on
   * past the moment the broadcast could have happened. Optional, and its absence is fail-safe in
   * the expensive direction: without it the observer can never conclude, so the obligation waits
   * for a human instead of being released.
   */
  readonly currentBlock?: () => Promise<number>;
  /**
   * The payer's mined nonce, read before the dry run.
   *
   * Optional, and its absence is not a failure: without it the recovery path simply cannot prove
   * a leaked dry run is dead and hands the obligation to an operator instead. See
   * src/exclusion.ts for why a nonce and not a timer.
   */
  readonly payerNonce?: () => Promise<number | undefined>;
  /**
   * Where the authority to spend is read from. Defaults to `"store"`.
   *
   * `"caller"` lets `input.approval` BE the authority, which is what a harness standing in for a
   * human needs and what no production path may have. It is recorded in the audit trail as
   * APPROVAL_ASSERTED_BY_CALLER so a decision nobody made is never indistinguishable from one
   * somebody did.
   */
  readonly approvalAuthority?: "store" | "caller";
  /**
   * How many DISTINCT humans must approve before anything is dispatched.
   *
   * One is the honest default for a single operator. A workspace that wants two pairs of eyes
   * sets two, and one person approving twice still counts once — the store counts distinct
   * approvers, not rows.
   */
  readonly quorum?: number;
}


/**
 * Does the calldata mean something other than the invoice policy just cleared?
 *
 * Returns a sentence naming the disagreement, or null when every step's decoded arguments
 * match the facts. This is the seam the whole project is named for: an approval is a
 * sentence about an invoice, a payment is 260 bytes, and until something compares them the
 * approval is only evidence that a human read a summary.
 */
/**
 * Exported for the table in test/calldata-gate-fields.test.ts.
 *
 * A reviewer deleted the token check and then the payee check from this function and the whole
 * suite stayed green at 429/429, exit 0 — the seam this project is named for was asserted
 * nowhere. Testing it through `settleObligation` alone means one fixture per field and nobody
 * writes them; a pure function takes a table.
 */
export function calldataDisagreesWithFacts(
  steps: ReadonlyArray<{ kind: string; to: string; data: string; value: string }>,
  facts: SourceFacts,
  totalDebitBaseUnits: string,
  // Required, not optional. `SettleInput.paymentReference` always has one, so the only thing the
  // optional spelling bought was a branch where the debt's own identity went unchecked — a plan
  // could carry any reference at all and this would pass it. Nothing exercised that branch and
  // nothing should be able to.
  paymentReference: string,
): string | null {
  const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

  // Section 7 dispatches `steps[steps.length - 1]` and nothing else. A plan whose last step is
  // an allowance therefore reports a settled invoice while the payment was never sent, and an
  // empty plan reserves the obligation forever having authorised nothing. Both are refused
  // here rather than left to be discovered by a payee who was not paid.
  if (steps.length === 0) {
    return "this plan has no steps: approving it would authorise nothing and dispatch nothing";
  }
  const names: string[] = [];

  for (const [i, step] of steps.entries()) {
    let call;
    try {
      call = decodeAllowedCall(step);
    } catch (e) {
      return `step ${i}: ${(e as Error).message}`;
    }

    names.push(call.functionName);

    if (call.functionName === "transferFromWithReferenceAndFee") {
      const [token, payee, amount, reference, fee, feeRecipient] = call.args;
      if (!eq(token, facts.tokenAddress)) return `step ${i} pays in token ${token}, the invoice is in ${facts.tokenAddress}`;
      if (!eq(payee, facts.payee)) return `step ${i} pays ${payee}, the invoice is owed to ${facts.payee}`;
      if (amount !== facts.invoiceBaseUnits) return `step ${i} moves ${amount}, the invoice is ${facts.invoiceBaseUnits}`;
      if (fee !== facts.feeBaseUnits) return `step ${i} pays a fee of ${fee}, the invoice fee is ${facts.feeBaseUnits}`;
      if (!eq(feeRecipient, facts.feeRecipient)) return `step ${i} sends the fee to ${feeRecipient}, not ${facts.feeRecipient}`;
      if (!eq(reference, paymentReference)) {
        return `step ${i} carries reference ${reference}, this debt is ${paymentReference}`;
      }
      continue;
    }

    if (call.functionName === "approve") {
      const [spender, amount] = call.args;
      if (!eq(spender, ERC20_FEE_PROXY)) return `step ${i} approves ${spender}, not the payment proxy`;
      if (BigInt(amount) > BigInt(totalDebitBaseUnits)) {
        return `step ${i} approves ${amount}, more than the ${totalDebitBaseUnits} this plan may debit`;
      }
      continue;
    }

    return `step ${i} calls ${call.functionName}, which no invoice authorises`;
  }

  const last = names[names.length - 1];
  if (last !== "transferFromWithReferenceAndFee") {
    return `the last step of this plan is ${last}, but only the last step is dispatched; the payment would never be sent`;
  }
  if (names.filter((n) => n === "transferFromWithReferenceAndFee").length > 1) {
    return "this plan carries more than one payment; one obligation is one payment";
  }
  return null;
}

function out(o: SettleOutcome): SettleOutcome {
  return o;
}

/**
 * A sentence a human can check against reality, bound into the approval record.
 *
 * The Lobstar transfer ($4 intended, $441,780 sent) would have been caught by reading one
 * line like this, because the human-readable figure and the base units are derived from the
 * same value at the same moment.
 */
export function restate(
  policy: Policy,
  facts: SourceFacts,
  totalDebitBaseUnits: string,
  /**
   * Which invoice this is, in the two identifiers a human can check independently.
   *
   * Optional only because older callers exist; every path that shows a human a sentence supplies
   * it. Without them the sentence is "pay 1 FAU to 0xc43d…" and there is nothing on the screen a
   * person could take to Request, or to a block explorer, to see the debt for themselves. The
   * request id is the invoice; the payment reference is the string that will appear in the log
   * the payment writes, so it is also how they check afterwards that this is the payment that
   * happened.
   */
  identity?: {
    readonly requestId?: string;
    readonly paymentReference?: string;
    /**
     * How many actions on this invoice's Request channel did not authenticate.
     *
     * Request ignores those and so does this system, so they change no figure above -- which is
     * exactly why they have to be said out loud. Somebody has been appending to a channel this
     * payment is about, and a person deciding whether to send money is entitled to know before
     * they decide rather than after.
     *
     * Passed beside the identity rather than inside the facts on purpose: channels are public, so
     * a count in the plan hash would let any stranger invalidate a human's approval on demand.
     */
    readonly ignoredActions?: number;
  },
): string {
  const d = policy.token.decimals;
  return (
    `Pay ${toHuman(BigInt(facts.invoiceBaseUnits), d)} ${policy.token.symbol} to ${facts.payee}` +
    ` on chain ${policy.chainId}, plus ${toHuman(BigInt(facts.feeBaseUnits), d)} fee.` +
    ` Total leaving the wallet: ${toHuman(BigInt(totalDebitBaseUnits), d)} ${policy.token.symbol}` +
    ` (${totalDebitBaseUnits} base units).` +
    (identity?.requestId ? ` Request invoice ${identity.requestId}.` : "") +
    (identity?.paymentReference ? ` Payment reference ${identity.paymentReference}.` : "") +
    // An amount the creditor changed after raising the invoice is the one figure here a human
    // cannot check against anything they were shown earlier. The actions that changed it ARE
    // authenticated now -- `src/request.ts` recovers each signer and enforces Request's role
    // rules, so an increase really was signed by the payer -- but "signed by the right party" is
    // not "expected by the person about to approve it". So it is named rather than folded into
    // the number.
    (facts.payeeDiffersFromRecord
      ? ` NOTE: this pays ${facts.payee}, which is NOT the party of record on the invoice.` +
        " Request allows that and this system does not refuse it, but the address receiving the" +
        " money is not the one the invoice names as the payee. Check it is the one you mean."
      : "") +
    (facts.amountChangedBy
      ? ` NOTE: this invoice was raised at ${toHuman(BigInt(facts.amountChangedBy.fromBaseUnits), d)}` +
        ` ${policy.token.symbol} and changed by ${facts.amountChangedBy.actions} later signed action(s) on` +
        " its Request channel. The signatures check out; confirm the figure with the creditor anyway."
      : "") +
    (identity?.ignoredActions
      ? ` NOTE: ${identity.ignoredActions} action(s) on this invoice's Request channel were NOT applied to` +
        " the figures above — because they did not authenticate, are still pending on Request, or" +
        " would take the amount below zero, which are the actions Request itself does not apply." +
        " Anyone can append to a public channel, so this is not evidence of anything by itself — but" +
        " if you were not expecting it, ask the creditor before approving."
      : "")
  );
}

/**
 * The plan, content-addressed.
 *
 * Exported so a human approval tool can recompute the hash from the invoice itself rather
 * than trusting a hash an agent handed it. If the two disagree, the agent proposed something
 * other than what the human is being shown, and the approval must not be recorded.
 */
export function derivePlan(p: {
  obligationId: string;
  policy: Policy;
  facts: SourceFacts;
  steps: SettleInput["steps"];
  totalDebitBaseUnits: string;
  sourceFactsHash: string;
}): { planBody: Record<string, unknown> & { policyHash: string }; planHash: string } {
  const planBody = {
    obligationId: p.obligationId,
    chainId: p.policy.chainId,
    token: p.policy.token.address.toLowerCase(),
    decimals: p.policy.token.decimals,
    payee: p.facts.payee.toLowerCase(),
    invoiceBaseUnits: p.facts.invoiceBaseUnits,
    feeBaseUnits: p.facts.feeBaseUnits,
    totalDebitBaseUnits: p.totalDebitBaseUnits,
    // Hex, folded, so the plan hash addresses the EFFECT rather than one spelling of it.
    //
    // `steps[].data` used to go into the hash verbatim while the payment reference beside it
    // was folded. Two plans whose calldata differed only in hex case therefore produced two
    // plan hashes, and so two provider idempotency keys, for one identical on-chain effect.
    // Blocked today by reserveObligation and canReplan, which is a defence one layer away from
    // the thing that is wrong; it becomes a live lever the moment either is relaxed, or the
    // moment a path reaches derivePlan without a reservation.
    //
    // Folding here does not weaken the calldata gate. That gate is byte identity between the
    // approved bytes and the dispatched bytes, and it still runs on `p.steps` exactly as given
    // — only the hash input is normalised, and hex is case-insensitive by definition, so two
    // spellings are one instruction to the chain.
    steps: p.steps.map((step) => ({
      ...step,
      to: step.to.toLowerCase(),
      data: step.data.toLowerCase(),
    })),
    sourceFactsHash: p.sourceFactsHash,
    policyHash: hashPolicy(p.policy),
  };
  return { planBody, planHash: hashPlan(planBody) };
}

/**
 * The refusal a second proposer of the same debt is supposed to get.
 *
 * Shared between the pre-read at step 0 and the insert that follows it, because under a race
 * they are two different ways of discovering the same fact and a caller should not be able to
 * tell which one fired.
 */
function referenceAlreadyClaimed(
  paymentReference: string,
  holder: { obligationId: string; state: string } | undefined,
): SettleOutcome {
  const who = holder
    ? `obligation ${holder.obligationId.slice(0, 12)}… (${holder.state})`
    : "another obligation";
  return out({
    state: "OBLIGATION_RESERVED",
    refusal: "REFERENCE_ALREADY_CLAIMED",
    detail:
      `payment reference ${paymentReference} already belongs to ${who}; this is the same debt ` +
      "under a different request id",
    providerWriteIssued: false,
  });
}

/**
 * Turn a lost race into the refusal it should have been, or return null to rethrow.
 *
 * `settleObligation` reads state and then acts on it in a separate statement, three times over:
 * the reference check at step 0 then the insert at 0c, the state read at 0b then `replan` at
 * step 1, and `replan` then `setState` at step 4. Two processes proposing the same debt at the
 * same millisecond therefore lose in one of three places, and a red-team probe showed what the
 * loser actually got in 39 of 40 trials: a raw
 * `UNIQUE constraint failed: obligations.payment_reference` thrown out of the function, or a
 * bare transition error — instead of `REFERENCE_ALREADY_CLAIMED`, and with no audit row under
 * the right code.
 *
 * The money invariant held throughout: `execute()` was called exactly once in all 40 trials.
 * This is about the refusal surface and the audit trail, not about safety. Every branch below
 * is a refusal that costs zero sends, and anything not recognised here is rethrown, so a real
 * bug still surfaces as a real bug rather than being dressed up as a polite refusal.
 */
function refusalForLostRace(
  e: unknown,
  store: Store,
  input: SettleInput,
  progress: { writeIssued: boolean },
): SettleOutcome | null {
  const message = e instanceof Error ? e.message : String(e);
  const code = (e as { code?: string } | undefined)?.code;

  if (/UNIQUE constraint failed:\s*obligations\.payment_reference/i.test(message)) {
    const holder = store.obligationForReference(input.paymentReference);
    store.audit(input.obligationId, "system", "REFUSED", {
      code: "REFERENCE_ALREADY_CLAIMED",
      heldBy: holder?.obligationId ?? null,
      via: "lost the race to the unique index",
    });
    return referenceAlreadyClaimed(input.paymentReference, holder);
  }

  // The winner finished between our read and our write. Both of these mean the same thing to a
  // caller: somebody else is already past the point of no return on this debt.
  if (code === "REPLAN_REFUSED" || code === "ILLEGAL_TRANSITION") {
    const state = store.getObligation(input.obligationId)?.state as State | undefined;
    // This wrapper catches a signature, not a place: it is reached from anywhere in the flow,
    // INCLUDING after `provider.execute` has already broadcast. A concurrent winner moving the
    // obligation to SETTLED makes this call's next `setState` throw ILLEGAL_TRANSITION, and this
    // branch then answered `providerWriteIssued: false` with the words "Nothing sent" about a
    // call that had sent. An agent reading that is being told the one thing that would make
    // proposing again look safe.
    //
    // A catch block cannot know what happened before the throw, so it must not assert it. The
    // store can: an attempt row with `first_send_at` set is a write that was issued, and
    // `markSent` writes it before the provider call precisely so this question survives a crash.
    const sent = progress.writeIssued;
    store.audit(input.obligationId, "system", "REFUSED_REENTRY", {
      state: state ?? null,
      via: code,
      providerWriteIssued: sent,
    });
    return out({
      state: state ?? "OBLIGATION_RESERVED",
      refusal: state === "SETTLED" ? "ALREADY_SETTLED" : "ALREADY_DISPATCHED",
      detail:
        `another process reached ${state ?? "this obligation"} while this one was still ` +
        "planning; a payment past that point is resolved by observing the one that was sent, " +
        "never by proposing another. " +
        (sent
          ? "This call had already issued a provider write — reconcile it, do not propose again."
          : "Nothing sent."),
      providerWriteIssued: sent,
      ...(sent ? { txHash: store.sentAttemptFor(input.obligationId)?.txHash ?? undefined } : {}),
    });
  }

  return null;
}


/**
 * Minimum confirmations before a payment may be called settled.
 *
 * There was no finality concept in this codebase at all: a receipt one block deep settled
 * exactly like a receipt a hundred blocks deep, and nothing re-checked afterwards. On Sepolia a
 * shallow reorg is not theoretical. Nobody has to attack this — they wait for it, and then
 * dispute a settlement whose transaction is no longer there.
 *
 * Two is the default rather than something larger because the honest claim this project makes
 * is "confirmed by an independently read receipt plus the fee-proxy event for the same
 * transaction and the same amount", and depth is a second, separate axis. Raise it with
 * REQKEEPER_MIN_CONFIRMATIONS where a deployment wants more.
 *
 * Insufficient depth is NOT a refusal. It is RECONCILIATION_PENDING with a job, which is the
 * state this system already has for "true, but not yet provable" — the worker re-reads and
 * finishes it. What it must never be is SETTLED.
 */
// One definition, shared with the worker. See provider.ts.

/**
 * Does this transaction's OWN receipt contain the payment?
 *
 * The execution shape here is a meta-transaction: `to` is a forwarder, `from` is a relayer, and
 * the ERC20FeeProxy appears only as a log emitter nested inside someone else's transaction. A
 * forwarder that does not bubble an inner revert returns `status: 0x1` regardless, which is
 * precisely the shape in which "the transaction succeeded" and "the payment happened" come
 * apart. Reconciliation catches that by scanning for the reference, but the receipt already
 * carries the answer and it costs nothing to insist on it.
 *
 * Three answers, because "the check could not run" is not "the check passed".
 *
 * This returned `string | null` and answered `null` -- indistinguishable from "the receipt agrees"
 * -- whenever the transport supplied no logs. The docblock even said so, in the words "a check
 * that cannot run must not masquerade as a check that passed", while the code returned exactly the
 * value that makes it masquerade. For a fixture that is correct and intended; for a receipt read
 * off the chain it is the class this codebase keeps paying for, in the last gate before an
 * obligation is called SETTLED. The caller decides, and it decides differently for a verified
 * receipt than for a fixture's.
 */
type ReceiptAgreement =
  | { readonly kind: "AGREES" }
  | { readonly kind: "DISAGREES"; readonly detail: string }
  | { readonly kind: "CANNOT_CHECK"; readonly detail: string };

function receiptDisagreesWithPayment(
  receipt: { logs?: ReadonlyArray<{ address?: string; data?: string; topics?: string[] }> },
  expect: PaymentExpectation,
): ReceiptAgreement {
  if (!receipt.logs) {
    return {
      kind: "CANNOT_CHECK",
      detail: "the transport supplied no logs with this receipt, so the payment could not be read out of it",
    };
  }
  const candidates = receipt.logs.filter((l) => l.address && sameAddress(l.address, ERC20_FEE_PROXY));
  if (candidates.length === 0) {
    return {
      kind: "DISAGREES",
      detail: "the receipt carries no ERC20FeeProxy event, so this transaction did not pay the invoice",
    };
  }
  const conflicts: string[] = [];
  let undecodable = 0;
  for (const log of candidates) {
    const fields = log.data ? decodePaymentLogFields(log.data) : null;
    if (!fields) {
      // A fee-proxy event in OUR OWN transaction whose data this reader cannot parse. Counted,
      // not skipped: if nothing else in the receipt pays the invoice, "I could not read the one
      // event that might have" is a different answer from "it pays somebody else", and the
      // operator who has to look at this needs to know which.
      undecodable++;
      continue;
    }
    const verdict = matchPaymentLog({ ...fields, emitter: log.address }, expect);
    if (verdict.ok) return { kind: "AGREES" };
    conflicts.push(verdict.conflicts.join("; "));
  }
  if (conflicts.length === 0 && undecodable > 0) {
    return {
      kind: "CANNOT_CHECK",
      detail: `${undecodable} fee-proxy event(s) in this receipt could not be decoded, so whether this transaction paid the invoice is unread`,
    };
  }
  return {
    kind: "DISAGREES",
    detail: `the receipt's own fee-proxy event does not pay this invoice: ${conflicts.join(" | ")}`,
  };
}

const sameAddress = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** provider.simulate with a hard limit. Past it every request is aborted and the answer is a throw. */
async function boundedDryRun(provider: ExecutionProvider, body: unknown): Promise<SimulateOutcome> {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), DRY_RUN_LIMIT_MS);
  const expired = new Promise<never>((_, reject) => {
    limit.signal.addEventListener("abort", () =>
      reject(new ProviderError("timeout", `the dry run passed its ${DRY_RUN_LIMIT_MS} ms limit`, true)),
    );
  });
  try {
    return await Promise.race([provider.simulate(body, limit.signal), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** A refusal at the send boundary: the dry run passed, and nothing may leave. */
function notSent(
  store: Store,
  obligationId: string,
  planHash: string,
  refusal: "OBLIGATION_RESERVED" | "REVIEW_REJECTED" | "PLAN_EXPIRED" | "ALREADY_DISPATCHED",
): SettleOutcome {
  store.audit(obligationId, "system", "REFUSED", { code: refusal, planHash, at: "send" });
  return out({
    state: (store.getObligation(obligationId)?.state as State | undefined) ?? "OBLIGATION_RESERVED",
    refusal,
    detail: {
      OBLIGATION_RESERVED: "this plan no longer holds the debt; nothing sent",
      REVIEW_REJECTED: "a reviewer rejected this plan before it was sent; nothing sent",
      PLAN_EXPIRED: "the approval expired before the send; nothing sent",
      ALREADY_DISPATCHED: "another call is working on this debt; nothing sent from this one",
    }[refusal],
    providerWriteIssued: false,
    planHash,
  });
}

/**
 * Settle one obligation, or refuse, exactly once.
 *
 * The wrapper exists because losing a race is not an error. `settleObligation` reads state and
 * then acts on it in five separate places — the reference index, `replan`, the approval
 * transition, `beginPreflight`, and the dispatch guard — and under a real N-way race the loser
 * can be overtaken at any of them. Each one was guarded individually as it showed up in a race
 * artifact, which meant every new one was found by a judge-shaped process rather than by the
 * code. The fifth (`illegal transition PAYMENT_PREFLIGHT -> AWAITING_APPROVAL`, once per fifty
 * workers) made the pattern obvious enough to stop patching sites.
 *
 * `refusalForLostRace` recognises lost races by their SIGNATURE, not by where they happened, so
 * one wrapper covers every site including ones not written yet. Anything it does not recognise
 * is rethrown, so a real bug still surfaces as a real bug rather than being dressed up as a
 * polite refusal. Every branch it returns costs zero sends.
 *
 * The money invariant never depended on this: across 40 two-process races and a 50-worker run,
 * `provider.execute()` was called exactly once. What this fixes is the refusal surface and the
 * audit trail.
 */
export async function settleObligation(deps: SettleDeps, input: SettleInput): Promise<SettleOutcome> {
  // What THIS call did, for a catch block that cannot see where the throw came from.
  //
  // The first fix here asked the store — `sentAttemptFor(obligationId)` — which answers a
  // different question: has this OBLIGATION ever had a write. Under the 50-worker race that made
  // five workers report `providerWriteIssued: true` over one broadcast, because four of them were
  // merely losing a race to an obligation that had already been paid. Over-reporting is the safe
  // direction, but it is still a misreport, and the race check that caught it is there precisely
  // to notice a claim that the counters cannot account for.
  const progress = { writeIssued: false };
  try {
    return await settleOrRefuse(deps, input, progress);
  } catch (e) {
    const refused = refusalForLostRace(e, deps.store, input, progress);
    if (refused) return refused;
    throw e;
  }
}

async function settleOrRefuse(
  deps: SettleDeps,
  input: SettleInput,
  progress: { writeIssued: boolean },
): Promise<SettleOutcome> {
  const { store, provider, policy } = deps;
  const started = performance.now();
  const factsHash = sourceFactsHash(input.facts);

  // --- 0. one payment reference is one debt -------------------------------
  //
  // The request id is free text supplied by the caller. Two spellings of one invoice used to
  // produce two obligations, two approvals and two sends of the same payment. The reference
  // is derived from the invoice by Request, so it is the identity that actually binds.
  {
    const holder = store.obligationForReference(input.paymentReference);
    // The identity the whole duplicate defence rests on: obligationId is DERIVED from the
    // namespace and the Request id (src/identity.ts), so a caller that supplies one which does not
    // derive from the pair it also supplied is describing two different debts at once. Nothing
    // downstream re-checks it -- the reference index, the reservation and the idempotency key all
    // trust this id -- so a mismatched pair could open a second obligation for an invoice that
    // already has one, and pay it again. It costs one hash to refuse.
    const derived = obligationId(input.namespace, input.requestId);
    if (derived !== input.obligationId) {
      store.audit(input.obligationId, "system", "REFUSED", {
        code: "OBLIGATION_ID_MISMATCH",
        derived,
        supplied: input.obligationId,
      });
      return out({
        state: "IMPORTED",
        refusal: "OBLIGATION_ID_MISMATCH",
        detail:
          `the obligation id does not derive from this namespace and request id: expected ${derived}. ` +
          `One invoice is one obligation, and the id is a function of the invoice, never an argument.`,
        providerWriteIssued: false,
      });
    }

    if (holder && holder.obligationId !== input.obligationId) {
      store.audit(input.obligationId, "system", "REFUSED", {
        code: "REFERENCE_ALREADY_CLAIMED",
        heldBy: holder.obligationId,
      });
      return referenceAlreadyClaimed(input.paymentReference, holder);
    }
  }

  // --- 0b. an obligation whose money already moved is not re-entered ------
  //
  // Without this the pipeline runs again on a settled obligation and setState drags it back
  // to PAYMENT_PREFLIGHT before the later guards refuse, so the money is safe but the
  // recorded state regresses and the agent surface reports a finished payment as
  // pre-dispatch. PLAN_EXPIRED and POLICY_DENIED are terminal too, and a fresh plan for
  // those must still be proposable, so only the money-moved states short-circuit.
  const priorState = store.getObligation(input.obligationId)?.state as State | undefined;
  if (priorState !== undefined && !canReplan(priorState)) {
    store.audit(input.obligationId, "system", "REFUSED_REENTRY", { state: priorState });
    return out({
      state: priorState,
      refusal: priorState === "SETTLED" ? "ALREADY_SETTLED" : "ALREADY_DISPATCHED",
      detail:
        `obligation is already ${priorState}; a payment past this point is resolved by ` +
        "observing the one that was sent, never by proposing another. Nothing sent.",
      providerWriteIssued: false,
    });
  }

  store.importObligation({
    obligationId: input.obligationId,
    namespace: input.namespace,
    requestId: input.requestId,
    sourceFactsJson: JSON.stringify(input.facts),
    sourceFactsHash: factsHash,
    paymentReference: input.paymentReference ?? null,
    now: input.now,
  });
  store.audit(input.obligationId, "agent", "PROPOSED", { requestId: input.requestId });

  // --- 0c. a row the duplicate defence cannot see must not be paid through ---
  //
  // `importObligation` back-fills a NULL reference on re-import, so the only way to reach this
  // is a row created before that back-fill existed and never re-imported since -- a legacy row
  // in a database in the field. The uniqueness index is partial (`WHERE payment_reference IS NOT
  // NULL`) and the cross-namespace lookup matches on equality, so such a row is invisible to
  // both defences at once: the same debt can be opened again under another request id and paid
  // twice, with the index built to stop it looking straight through the row.
  //
  // This check sits AFTER the import above rather than instead of it: the import is the back-fill,
  // so the refusal is for a row that still has no reference once everything that could supply one
  // has run. It used to sit before the import, which refused every legacy row on the very call
  // that carried its reference -- the harness's rival-plan case, imported without a reference,
  // was refused REFERENCE_UNRECORDED instead of reaching the reservation.
  {
    const unindexed = store
      .obligationsWithoutReference()
      .find((row) => row.obligationId === input.obligationId);
    if (unindexed) {
      store.audit(input.obligationId, "system", "REFUSED", { code: "REFERENCE_UNRECORDED" });
      return out({
        state: "IMPORTED",
        refusal: "REFERENCE_UNRECORDED",
        detail:
          "this obligation is stored with no payment reference, so neither the uniqueness index " +
          "nor the cross-namespace lookup can see it, and the debt could be opened again under " +
          "another request id. Re-import it with its reference before anything is dispatched.",
        providerWriteIssued: false,
      });
    }
  }

  // One obligation, one reference: a row that already has another one is not re-pointed.
  if (store.obligationForReference(input.paymentReference)?.obligationId !== input.obligationId) {
    store.audit(input.obligationId, "system", "REFUSED", { code: "REFERENCE_MISMATCH" });
    return out({
      state: "IMPORTED",
      refusal: "REFERENCE_MISMATCH",
      detail: "this obligation is stored under a different payment reference; nothing sent",
      providerWriteIssued: false,
    });
  }

  // --- 1. policy, before anything else can cost money ---------------------
  //
  // `replan`, not `setState`: a previous refusal is closed forever and this opens a new
  // settlement beside it. It throws for anything past the point of no return, which is the
  // same guard as 0b enforced one layer down, where nothing can route around it.
  store.replan(input.obligationId, input.now);
  const decision = checkPolicy(policy, input.facts);
  if (!decision.ok) {
    const state: State = decision.code === "SOURCE_ALREADY_PAID" ? "SOURCE_ALREADY_PAID" : "POLICY_DENIED";
    store.setState(input.obligationId, state, input.now);
    store.audit(input.obligationId, "system", "REFUSED", { code: decision.code });
    return out({ state, refusal: decision.code, detail: decision.detail, providerWriteIssued: false });
  }

  // --- 1b. the bytes must mean the facts policy just cleared --------------
  //
  // Policy clears an invoice; the provider is handed calldata. Nothing used to compare the
  // two, so a plan could pass every ceiling and still carry bytes paying a different payee.
  // The gate at the provider proves the bytes decode to an allowlisted call — it has no idea
  // what this invoice says. This is the only place both halves are in scope at once.
  const disagreement = calldataDisagreesWithFacts(
    input.steps,
    input.facts,
    decision.totalDebitBaseUnits,
    input.paymentReference,
  );
  if (disagreement) {
    store.setState(input.obligationId, "CALLDATA_MISMATCH", input.now);
    store.audit(input.obligationId, "system", "REFUSED", { code: "CALLDATA_MISMATCH", detail: disagreement });
    return out({
      state: "CALLDATA_MISMATCH",
      refusal: "CALLDATA_MISMATCH",
      detail: disagreement,
      providerWriteIssued: false,
    });
  }

  // --- 2. immutable plan --------------------------------------------------
  const { planBody, planHash } = derivePlan({
    obligationId: input.obligationId,
    policy,
    facts: input.facts,
    steps: input.steps,
    totalDebitBaseUnits: decision.totalDebitBaseUnits,
    sourceFactsHash: factsHash,
  });
  const expiresAt = input.now + policy.planTtlSeconds * 1000;
  store.savePlan({
    planHash,
    obligationId: input.obligationId,
    version: policy.version,
    policyHash: planBody.policyHash,
    sourceFactsHash: factsHash,
    planJson: JSON.stringify(planBody),
    totalDebitBaseUnits: decision.totalDebitBaseUnits,
    expiresAt,
    now: input.now,
  });
  const restatement = restate(policy, input.facts, decision.totalDebitBaseUnits, {
    requestId: input.requestId,
    paymentReference: input.paymentReference,
    ...(input.ignoredActions ? { ignoredActions: input.ignoredActions } : {}),
  });

  // --- 3. exclusive ownership --------------------------------------------
  const reservation = store.reserveObligation(input.obligationId, planHash);
  if (!reservation.ok) {
    // Why it is held decides what to call this.
    //
    // A plan hash commits to the facts hash, so a changed invoice always produces a DIFFERENT
    // plan hash — which meant the PLAN_CHANGED branch further down could never fire, on any path,
    // and `factsAtDispatch` compared a hash to itself. A reviewer found it dead. The danger it
    // named is real and was being caught here, under a name that describes the mechanism
    // ("something else holds the reservation") rather than the cause ("the invoice moved after a
    // human approved it"). An operator reading OBLIGATION_RESERVED goes looking for a concurrent
    // process; the actual answer is that the debt changed.
    // Two different causes produce the same signal — the holding plan's facts hash differs from
    // ours — and calling both PLAN_CHANGED was wrong: the harness's "a rival plan already holds
    // the obligation" case is a concurrent proposal, not a changed invoice, and it started
    // reporting a changed invoice the moment this branch existed.
    //
    // What separates them is whether a human has decided on the plan that holds it. A different
    // plan nobody approved is a rival proposal. A different plan somebody DID approve means the
    // invoice moved out from under that decision, which is the thing worth naming.
    const holdingPlan = store.getPlan(reservation.heldBy);
    const holdingApproval = store.getApproval(reservation.heldBy);
    const invoiceMoved =
      holdingPlan !== undefined &&
      holdingPlan.sourceFactsHash !== factsHash &&
      holdingApproval?.decision === "APPROVED";
    if (invoiceMoved) {
      // No state change. The obligation is held by the plan a human approved, and this call is a
      // different plan being refused — it has no business moving the state of something it does
      // not hold. (Trying to was also an illegal transition, which surfaced as ALREADY_DISPATCHED
      // and hid the real answer.)
      store.audit(input.obligationId, "system", "REFUSED", { code: "PLAN_CHANGED", heldBy: reservation.heldBy });
      return out({
        state: (store.getObligation(input.obligationId)?.state as State | undefined) ?? "OBLIGATION_RESERVED",
        refusal: "PLAN_CHANGED",
        detail:
          "this invoice has changed since the plan a human approved; that approval does not carry " +
          "over to the new facts, so it must be proposed and approved again",
        providerWriteIssued: false,
        planHash,
      });
    }
    store.setState(input.obligationId, "OBLIGATION_RESERVED", input.now);
    store.audit(input.obligationId, "system", "REFUSED", { code: "OBLIGATION_RESERVED" });
    return out({
      state: "OBLIGATION_RESERVED",
      refusal: "OBLIGATION_RESERVED",
      // Deliberately reveals only that another plan holds it, never that plan's contents.
      detail: `already reserved by plan ${reservation.heldBy.slice(0, 12)}…`,
      providerWriteIssued: false,
      planHash,
    });
  }

  // --- 4. human authority -------------------------------------------------
  store.setState(input.obligationId, "AWAITING_APPROVAL", input.now);

  // A rejection is permanent for the plan it rejected. Re-asking is how an agent turns a no
  // into a yes by attrition, so the recorded decision is consulted before any new one is
  // taken. A genuinely different plan hashes differently and gets its own hearing.
  const quorum = Math.max(1, deps.quorum ?? 1);
  const priorDecision = store.getApproval(planHash);
  if (priorDecision?.decision === "REJECTED") {
    store.setState(input.obligationId, "REVIEW_REJECTED", input.now);
    store.releaseObligation(input.obligationId, planHash);
    store.audit(input.obligationId, "system", "REFUSED", { code: "REVIEW_REJECTED", planHash });
    return out({
      state: "REVIEW_REJECTED",
      refusal: "REVIEW_REJECTED",
      detail: `${priorDecision.approver} rejected this exact plan; asking again does not change it`,
      providerWriteIssued: false,
      planHash,
    });
  }

  // Where the authority to spend comes from.
  //
  // This used to take `input.approval` as the authority itself and write it straight into the
  // record: whatever the caller asserted became a human decision for whatever plan THIS call had
  // just derived. Nothing checked that the decision had been given for this plan. An adversarial
  // pass drove it with one genuine "yes" for 1 FAU and settled 5 FAU to an attacker's payee,
  // leaving a HUMAN_APPROVED row naming a sentence the human never saw — and because the replayed
  // `decidedAt` was milliseconds old, the approval-age gate passed too.
  //
  // An authority its own consumer can assert is not an authority. So the default is `"store"`:
  // the decision is READ, keyed by the plan hash it was given for, and a plan nobody approved has
  // no approval no matter what the caller passes. The agent surface cannot write approvals —
  // `src/mcp.ts` has no tool that records one — so on that path this is structural.
  //
  // `"caller"` exists for harnesses and scripts that legitimately stand in for the human, and it
  // says so in the audit trail rather than being indistinguishable from a real decision. It is
  // opt-in, and nothing in `src/` selects it.
  const humanDecision: { approver: string; decision: string; reason?: string; decidedAt?: number } | undefined =
    (deps.approvalAuthority ?? "store") === "caller"
      ? input.approval
      : store.getApproval(planHash);

  if (!humanDecision) {
    return out({
      state: "AWAITING_APPROVAL",
      detail:
        input.approval && (deps.approvalAuthority ?? "store") === "store"
          ? "a decision was supplied but none is recorded for this plan; approve this plan hash, " +
            "then dispatch it — an approval given for another plan does not carry over"
          : "waiting for a human decision",
      providerWriteIssued: false,
      planHash,
      restatement,
    });
  }
  if ((deps.approvalAuthority ?? "store") === "caller") {
    store.recordApproval({
      planHash,
      obligationId: input.obligationId,
      approver: humanDecision.approver,
      decision: humanDecision.decision as "APPROVED" | "REJECTED",
      restatement,
      reason: humanDecision.reason,
      // A replayed decision keeps the moment the human made it. See SettleInput.approval.
      now: humanDecision.decidedAt ?? input.now,
    });
    store.audit(input.obligationId, humanDecision.approver, "APPROVAL_ASSERTED_BY_CALLER", { planHash });
  }
  if (humanDecision.decision === "REJECTED") {
    store.setState(input.obligationId, "REVIEW_REJECTED", input.now);
    // A rejected plan must not hold the invoice hostage. Releasing lets a corrected plan be
    // proposed; without it one bad proposal bricks the debt forever.
    store.releaseObligation(input.obligationId, planHash);
    return out({
      state: "REVIEW_REJECTED",
      refusal: "REVIEW_REJECTED",
      detail: humanDecision.reason ?? "rejected by reviewer",
      providerWriteIssued: false,
      planHash,
    });
  }
  // A quorum is counted over distinct approvers of THIS plan hash, so a second signature on
  // a different plan cannot be borrowed to reach the threshold.
  // With a quorum, each counted approval must still be fresh, not only the newest one.
  const approvers = store.approversFor(planHash, quorum > 1 ? input.now - policy.planTtlSeconds * 1000 : undefined);
  if (approvers.length < quorum) {
    return out({
      state: "AWAITING_APPROVAL",
      refusal: "AWAITING_APPROVAL",
      detail: `this workspace requires ${quorum} approvers; ${approvers.length} so far`,
      providerWriteIssued: false,
      planHash,
      restatement,
    });
  }

  store.setState(input.obligationId, "APPROVED", input.now);

  // --- 5. re-check at the dispatch boundary -------------------------------
  const plan = store.getPlan(planHash);
  // Two clocks, and the one that carries the authority is the approval's.
  //
  // The plan's window says how long this proposal stays dispatchable and it restarts when the
  // plan is proposed again — otherwise a deterministic plan hash makes an expired debt
  // permanently unpayable. The approval's `decidedAt` says how long a human's decision
  // authorises a payment, and nothing restarts that but another human. Checking only the first
  // would let a restarted window spend a decision taken days ago.
  const authority = store.getApproval(planHash);
  if (authority && input.now - authority.decidedAt > policy.planTtlSeconds * 1000) {
    store.setState(input.obligationId, "PLAN_EXPIRED", input.now);
    store.releaseObligation(input.obligationId, planHash);
    store.audit(input.obligationId, "system", "REFUSED", {
      code: "APPROVAL_EXPIRED",
      planHash,
      decidedAt: authority.decidedAt,
    });
    return out({
      state: "PLAN_EXPIRED",
      refusal: "PLAN_EXPIRED",
      detail:
        `the approval for this plan was given at ${authority.decidedAt} and is older than the ` +
        `${policy.planTtlSeconds}s a decision authorises; propose it again and have it approved afresh`,
      providerWriteIssued: false,
      planHash,
    });
  }
  if (!plan || input.now > plan.expiresAt) {
    store.setState(input.obligationId, "PLAN_EXPIRED", input.now);
    store.releaseObligation(input.obligationId, planHash);
    return out({ state: "PLAN_EXPIRED", refusal: "PLAN_EXPIRED", detail: "approval expired before dispatch", providerWriteIssued: false, planHash });
  }
  if (input.factsAtDispatch) {
    const nowHash = sourceFactsHash(input.factsAtDispatch);
    if (nowHash !== plan.sourceFactsHash) {
      store.setState(input.obligationId, "PLAN_CHANGED", input.now);
      store.releaseObligation(input.obligationId, planHash);
      return out({ state: "PLAN_CHANGED", refusal: "PLAN_CHANGED", detail: "source facts changed after approval", providerWriteIssued: false, planHash });
    }
  }

  // --- 6. simulate. NOT a safety boundary (#1959) ------------------------
  const stepIndex = input.steps.length - 1;
  const body = { chainId: policy.chainId, ...input.steps[stepIndex] };
  // State and the observation that will come looking, committed together. See store.beginPreflight.
  // Read before the call, never after: a head read afterwards could already be past the block
  // the leak landed in, which would let the observer call it absent.
  let preflightBlock: number | undefined;
  if (deps.currentBlock) {
    try {
      preflightBlock = await deps.currentBlock();
    } catch {
      // A head we could not read is not a head of zero. Left undefined, which keeps the
      // observer inconclusive rather than letting it release on an unbounded claim.
      preflightBlock = undefined;
    }
  }
  // Same discipline as the head above, and the same failure handling: a nonce that could not be
  // read is left undefined rather than defaulted, because a wrong baseline would let the observer
  // conclude the leak was excluded when it was not.
  // The slot the leak would take, and only when it is actually knowable.
  //
  // `deps.payerNonce` returns the account's PENDING count when nothing is queued and undefined
  // otherwise: with a queue the next broadcast lands somewhere above the mined count and no later
  // reading can say where, so recording a number would be recording a guess. Undefined keeps the
  // observer inconclusive, which is the honest answer.
  let preflightNonce: number | undefined;
  if (deps.payerNonce) {
    try {
      preflightNonce = await deps.payerNonce();
    } catch {
      preflightNonce = undefined;
    }
  }
  // False when another call got here first, or this plan was rejected or lost the debt while the
  // reads above were waiting. Nothing has been asked of the provider yet.
  // Stamped with the moment the dry run starts, not the moment the call did: the age that
  // protects a release counts from here.
  const dryRunStart = input.now + Math.ceil(performance.now() - started);
  const preflight = store.beginPreflight(input.obligationId, planHash, dryRunStart, preflightBlock, preflightNonce);
  if (preflight === undefined) {
    const why =
      store.getApproval(planHash)?.decision === "REJECTED"
        ? "REVIEW_REJECTED"
        : store.getObligation(input.obligationId)?.reservedByPlan !== planHash
          ? "OBLIGATION_RESERVED"
          : "ALREADY_DISPATCHED";
    return notSent(store, input.obligationId, planHash, why);
  }
  // --- 6b. the dry run, as a disposition rather than a pair of booleans ----
  //
  // Four duplicate-payment findings in three adversarial rounds all had the same shape: a caller
  // reading a flag that could mean "I do not know" as though it meant "no". They were fixed one
  // at a time, and each round found the next one, so the shape of the data is the defect. The
  // provider now returns a `SimulateOutcome`, this switch is exhaustive, and the `never`
  // assignment at the end makes a fifth outcome a compile error instead of a payment.
  //
  // The line that matters runs between EXECUTED/WOULD_REVERT -- the provider told us something --
  // and UNKNOWN, which includes a timeout, a 4xx, an HTML error page, `{"success": false}` and a
  // body with no verdict in it. Only the first kind may release the obligation.
  let outcome: SimulateOutcome;
  try {
    outcome = await boundedDryRun(provider, { ...body, simulate: true });
  } catch (e) {
    // A throw is an UNKNOWN like any other: the call may or may not have broadcast, and nothing
    // reachable from here can tell. It is emphatically NOT "the provider refused the plan".
    const code = e instanceof ProviderError ? e.code : "simulate_failed";
    outcome = { kind: "UNKNOWN", code, detail: e instanceof Error ? e.message.slice(0, 200) : String(e) };
  }

  switch (outcome.kind) {
    case "EXECUTED": {
      // #1959: the dry run really executed. Money moved with no attempt row behind it, which is
      // an integrity incident and never a settlement. A human has to look at it.
      store.setState(input.obligationId, "EVIDENCE_CONFLICT", input.now);
      store.audit(input.obligationId, "system", "SIMULATE_EXECUTED", { txHash: outcome.transactionHash });
      return out({
        state: "EVIDENCE_CONFLICT",
        refusal: "SIMULATE_EXECUTED",
        detail: `dry run returned tx ${outcome.transactionHash} — the platform executed a simulate call (#1959)`,
        providerWriteIssued: true,
        txHash: outcome.transactionHash,
        planHash,
      });
    }

    case "WOULD_REVERT": {
      // A verdict. The provider ran the dry run and the payment reverts, so nothing was
      // broadcast: end the observation, hand the reservation back, let a corrected plan come.
      store.blockPreflight(input.obligationId, planHash, preflight, input.now);
      return out({ state: "SIMULATION_BLOCKED", refusal: "SIMULATION_BLOCKED", detail: outcome.detail, providerWriteIssued: false, planHash });
    }

    case "UNKNOWN": {
      // No verdict, from any cause. The reservation stays held and OBSERVE_PREFLIGHT stays
      // queued, because the chain is the only thing that can answer this and the job to go and
      // ask it was committed in the same transaction as PAYMENT_PREFLIGHT. The resolver either
      // finds the leaked execution (EVIDENCE_CONFLICT, for a human) or establishes across the
      // whole window that nothing carrying this reference paid this invoice, and only then
      // releases to PREFLIGHT_UNAVAILABLE. A truncated scan stays unresolved, because "I could
      // not tell" must never become "go ahead".
      store.audit(input.obligationId, "system", "PREFLIGHT_OUTCOME_UNKNOWN", {
        code: outcome.code,
        reason: outcome.detail,
      });
      return out({
        state: "PAYMENT_PREFLIGHT",
        refusal: "EXECUTION_OUTCOME_UNKNOWN",
        detail:
          `the dry run did not come back with a verdict (${outcome.code}). Whether it executed is ` +
          `not known here, and a dry run that executed can still have moved money. The reservation ` +
          `is held and an observation is queued: run the resolver (npm run resolve, or the MCP ` +
          `resolve_pending tool) to settle the question from the chain. Do not propose this ` +
          `obligation again until it has.`,
        providerWriteIssued: false,
        planHash,
      });
    }

    case "WOULD_SUCCEED":
      // The only outcome that continues to the dispatch below.
      break;

    default: {
      // Unreachable while the union is fully handled. If someone adds a fifth outcome, this stops
      // compiling -- which is the entire reason the disposition is a union and not a boolean.
      const exhaustive: never = outcome;
      throw new Error(`unhandled simulate outcome: ${JSON.stringify(exhaustive)}`);
    }
  }

  // --- 7. commit the attempt BEFORE sending -------------------------------
  // Derived here, but what is SENT is whatever the attempt row holds. `provider.ts` states the
  // contract plainly -- "must come from the persisted attempt, never minted at call time" -- and
  // this call site was quietly not honouring it: it sent the freshly derived value and discarded
  // `reused`. Equal today, because the derivation is a function of (plan_hash, step_index). The
  // day the key's version string changes, a reused row would be sent under a new key while
  // recording the old one, and the provider's idempotency cache would hold neither.
  const atSend = input.now + Math.ceil(performance.now() - started);
  const opened = store.openAndClaim(
    {
      obligationId: input.obligationId,
      planHash,
      stepIndex,
      idempotencyKey: idempotencyKey(input.obligationId, planHash, stepIndex),
      // The surface that carried this attempt, read from the provider rather than assumed: every
      // attempt used to record the REST path, MCP dispatches included, so "settled via MCP" was an
      // operator's statement and not a read-back.
      endpoint: deps.provider.transport === "mcp" ? "mcp:execute_contract_call" : "/api/execute/contract-call",
      bodyJson: JSON.stringify(body),
      now: atSend,
    },
    preflight,
    policy.planTtlSeconds * 1000,
    quorum,
  );
  // This call's preflight no longer stands: a release, maybe followed by another call's preflight.
  if (!opened) return notSent(store, input.obligationId, planHash, "OBLIGATION_RESERVED");
  const { attemptId, idempotencyKey: key, claim } = opened;

  // --- 8. send, but only if this attempt has never been sent --------------
  //
  // The load-bearing guard. Without it, a still-valid plan whose provider idempotency cache
  // has lapsed (>24h) re-enters here, reuses the same attempt row, calls execute() again,
  // and the provider — having forgotten the key — pays a second time. Local durable state,
  // not the provider's cache, is what makes this exactly-once.
  //
  // It is one statement, deliberately. Reading `firstSendAt` and then stamping it is a
  // test-and-set across two statements: both callers read null, both pass, and the only thing
  // stopping the second send is that SQLite serialises writers and Node happened not to yield
  // between the two. `markSent` now carries `WHERE first_send_at IS NULL` and reports whether
  // it changed a row, so the claim is decided by the database, not by the scheduler.
  if (claim !== "CLAIMED") {
    if (claim !== "ALREADY_SENT") {
      return notSent(store, input.obligationId, planHash, claim === "NOT_HELD" ? "OBLIGATION_RESERVED" : claim);
    }
    const priorAttempt = store.getAttempt(attemptId);
    store.enqueue({
      kind: "OBSERVE_EXECUTION",
      dedupeKey: `observe:${planHash}:${stepIndex}`,
      obligationId: input.obligationId,
      attemptId,
      dueAt: input.now + 5_000,
    });
    store.audit(input.obligationId, "system", "REFUSED_RESEND", {
      attemptId,
      firstSendAt: priorAttempt?.firstSendAt ?? null,
      outcome: priorAttempt?.outcome ?? null,
    });
    return out({
      state: "EXECUTION_OUTCOME_UNKNOWN",
      refusal: "ALREADY_DISPATCHED",
      detail:
        `step ${stepIndex} of this plan was already dispatched at ${priorAttempt?.firstSendAt}` +
        ` (execution ${priorAttempt?.executionId ?? "unknown"}); checking that execution,` +
        " no new payment submitted",
      providerWriteIssued: false,
      txHash: priorAttempt?.txHash ?? undefined,
      planHash,
    });
  }

  // Claimed: from here on this call may have moved money, whatever happens next.
  progress.writeIssued = true;
  let executed;
  try {
    executed = await provider.execute(body, key);
  } catch (e) {
    const code = e instanceof ProviderError ? e.code : "unknown";
    // KeeperHub's own pointer to the execution this key already started, when it gave one.
    //
    // It arrives on a 409 as `originalExecutionId`, and it is the one moment the platform
    // volunteers the id of work that may already have moved money. Recorded on the attempt
    // BEFORE anything else is decided, so the observer has something to ask about rather than
    // having to find the payment on chain by reference. It is not evidence of an outcome and is
    // never treated as one: `OBSERVE_EXECUTION` still reads the chain.
    const pointed = e instanceof ProviderError ? e.executionId : undefined;
    if (pointed) {
      store.audit(input.obligationId, "system", "PROVIDER_NAMED_PRIOR_EXECUTION", { attemptId, executionId: pointed });
    }
    if (code === "idempotency_conflict") {
      // Same key, different body. An integrity incident: never rotate the key to succeed.
      store.recordOutcome(attemptId, { outcome: "INTEGRITY_CONFLICT", now: input.now });
      store.setState(input.obligationId, "EVIDENCE_CONFLICT", input.now);
      return out({
        state: "EVIDENCE_CONFLICT",
        refusal: "IDEMPOTENCY_CONFLICT",
        detail:
          "provider holds a different body for this key" +
          (pointed ? `; it named execution ${pointed} as the one this key already started` : ""),
        providerWriteIssued: true,
        planHash,
      });
    }
    store.recordOutcome(attemptId, { outcome: "UNKNOWN", now: input.now });
    store.setState(input.obligationId, "EXECUTION_OUTCOME_UNKNOWN", input.now);
    store.enqueue({ kind: "OBSERVE_EXECUTION", dedupeKey: `observe:${planHash}:${stepIndex}`, obligationId: input.obligationId, attemptId, dueAt: input.now + 5_000 });
    return out({
      state: "EXECUTION_OUTCOME_UNKNOWN",
      refusal: "EXECUTION_OUTCOME_UNKNOWN",
      detail:
        `no confirmation from provider (${code})` +
        (pointed ? `, which named execution ${pointed}` : "") +
        "; checking the existing execution, no new payment submitted",
      providerWriteIssued: true,
      planHash,
    });
  }

  if (executed.status === "failed") {
    // #1840: a cached failure replays forever. A new payment needs a new approved plan.
    //
    // The hash is recorded when there is one. KeeperHub returns a transaction hash on `failed`
    // whenever the transaction actually reached the chain, so dropping it — which this call
    // used to do — threw away the only identifier that says whether gas was spent and whether
    // the fee proxy was touched. Recording it also enqueues the observation that reads the
    // receipt, so "failed" is checked against the chain rather than believed.
    store.recordOutcome(attemptId, {
      outcome: "FAILED",
      executionId: executed.executionId ?? undefined,
      txHash: executed.transactionHash,
      now: input.now,
    });
    store.setState(input.obligationId, "EXECUTION_OUTCOME_UNKNOWN", input.now);
    return out({
      state: "EXECUTION_OUTCOME_UNKNOWN",
      refusal: executed.idempotentReplay ? "CACHED_FAILURE" : "EXECUTION_FAILED",
      detail: executed.idempotentReplay
        ? "provider is replaying a cached failure for this key (#1840); a retry cannot succeed and the key must not be rotated"
        : "provider reported failure",
      providerWriteIssued: true,
      planHash,
    });
  }

  store.recordOutcome(attemptId, {
    outcome: "SENT",
    executionId: executed.executionId ?? undefined,
    txHash: executed.transactionHash,
    now: input.now,
  });
  store.setState(input.obligationId, "CHAIN_PENDING", input.now);

  // --- 9. independent chain evidence -------------------------------------
  if (!executed.transactionHash) {
    store.setState(input.obligationId, "EXECUTION_OUTCOME_UNKNOWN", input.now);
    return out({ state: "EXECUTION_OUTCOME_UNKNOWN", refusal: "NO_HASH", detail: "provider reported success without a hash", providerWriteIssued: true, planHash });
  }
  const receipt = await deps.provider.receipt(executed.transactionHash);
  if (receipt.receiptStatus === "reverted") {
    store.setState(input.obligationId, "EXECUTION_REVERTED", input.now);
    return out({ state: "EXECUTION_REVERTED", refusal: "EXECUTION_REVERTED", detail: "receipt says reverted", providerWriteIssued: true, txHash: receipt.hash, planHash });
  }
  if (!receipt.verified || receipt.receiptStatus !== "success") {
    // Provider claims completion the chain does not corroborate. Not settled.
    store.setState(input.obligationId, "EVIDENCE_CONFLICT", input.now);
    return out({ state: "EVIDENCE_CONFLICT", refusal: "EVIDENCE_CONFLICT", detail: `provider says ${executed.status} but receipt is ${receipt.receiptStatus}`, providerWriteIssued: true, txHash: receipt.hash, planHash });
  }
  // The receipt's own logs have to contain the payment. Bound pre-dispatch is not the same as
  // observed post-dispatch, and a forwarder's success is not the inner call's success.
  const paymentExpectation: PaymentExpectation = {
    tokenAddress: input.facts.tokenAddress,
    to: input.facts.payee,
    amount: input.facts.invoiceBaseUnits,
    feeAmount: input.facts.feeBaseUnits,
    feeAddress: input.facts.feeRecipient,
  };
  const agreement = receiptDisagreesWithPayment(receipt, paymentExpectation);
  // A check that could not run passes only where there was never a chain to check against. A
  // VERIFIED receipt is one this system read from the chain, and a chain receipt that cannot be
  // read for the payment is an unknown at the last gate before SETTLED -- so it goes to the state
  // this system has for "true, not yet provable" rather than through it.
  const unreadVerifiedReceipt = agreement.kind === "CANNOT_CHECK" && receipt.source === "chain";
  if (agreement.kind === "DISAGREES" || unreadVerifiedReceipt) {
    store.setState(input.obligationId, "EVIDENCE_CONFLICT", input.now);
    store.audit(input.obligationId, "system", "RECEIPT_DISAGREES", { txHash: receipt.hash, why: agreement.detail });
    return out({
      state: "EVIDENCE_CONFLICT",
      refusal: "EVIDENCE_CONFLICT",
      detail: agreement.detail,
      providerWriteIssued: true,
      txHash: receipt.hash,
      planHash,
    });
  }

  store.setState(input.obligationId, "CHAIN_CONFIRMED", input.now);

  // Depth. A receipt one block deep is a receipt that can still be reorged away, and this used
  // to settle on it. Not a refusal — the payment is almost certainly real — but not settlement
  // either, so it waits in the state this system already has for "true, not yet provable".
  if (belowConfirmationDepth(receipt, minConfirmations())) {
    store.setState(input.obligationId, "RECONCILING", input.now);
    store.setState(input.obligationId, "RECONCILIATION_PENDING", input.now);
    store.enqueue({
      kind: "RECONCILE_SOURCE",
      dedupeKey: `reconcile:${planHash}`,
      obligationId: input.obligationId,
      dueAt: input.now + 15_000,
      now: input.now,
    });
    return out({
      state: "RECONCILIATION_PENDING",
      detail:
        `paid on chain at depth ${receipt.confirmations}, and settlement here needs ` +
        `${minConfirmations()}. A receipt that shallow can still be reorged away. Resolving.`,
      providerWriteIssued: true,
      txHash: receipt.hash,
      planHash,
    });
  }

  // --- 10. reconcile against the chain, by the query Request's detection uses ---------------------------------
  store.setState(input.obligationId, "RECONCILING", input.now);
  const paid = await deps.sourceSaysPaid(input.requestId, receipt.hash);
  if (!paid) {
    store.setState(input.obligationId, "RECONCILIATION_PENDING", input.now);
    store.enqueue({ kind: "RECONCILE_SOURCE", dedupeKey: `reconcile:${planHash}`, obligationId: input.obligationId, dueAt: input.now + 15_000 });
    return out({ state: "RECONCILIATION_PENDING", detail: "paid on chain; this deployment's own log scan has not matched it yet", providerWriteIssued: true, txHash: receipt.hash, planHash });
  }

  store.setState(input.obligationId, "SETTLED", input.now);
  store.audit(input.obligationId, "system", "SETTLED", { txHash: receipt.hash });
  return out({ state: "SETTLED", detail: "the receipt and the fee-proxy event for that same transaction agree", providerWriteIssued: true, txHash: receipt.hash, planHash, restatement });
}
