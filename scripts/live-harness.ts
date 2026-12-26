/**
 * The refusal table, run against real money.
 *
 * `scripts/harness.ts` proves the refusal logic against a fixture provider. This proves the
 * same protocol against the live KeeperHub API and real Request invoices on Sepolia, and
 * every row it writes carries either a real transaction hash or a physically-counted zero.
 *
 * Two kinds of row, and the distinction is the whole point:
 *
 *   settled / replayed   one real payment per invoice, then the same obligation dispatched
 *                        again through the same function. The second call must not send.
 *                        This is the only kind that spends anything.
 *   pre-dispatch refusal a live provider, a live policy, and a refusal that happens before
 *                        any provider write. Nothing is spent, and the send counter proves it
 *                        rather than a status string asserting it.
 *
 * Sends are counted by wrapping the provider, so "0 gas burned" is a number this script
 * observed and not a claim the provider made about itself.
 *
 * Usage: node --experimental-strip-types scripts/live-harness.ts [--limit N]
 * Requires docs/live-invoices.json from tools/invoice/create-batch.mjs.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { encodeCall } from "../src/abi.ts";
import { currentBlock, readPayerNonce, DEFAULT_RPC, findPaymentByReference } from "../src/chain.ts";
import { payerAddress } from "../src/exclusion.ts";
import { obligationId } from "../src/identity.ts";
import { KeeperHubProvider } from "../src/keeperhub.ts";
import {
  buildPolicy,
  buildSourceFacts,
  buildSteps,
  ERC20_FEE_PROXY,
  FAU,
  NAMESPACE,
  PAY_SIGNATURE,
  SEPOLIA,
  type InvoiceFacts,
} from "../src/plan.ts";
import type {
  ExecuteResult,
  ExecutionProvider,
  Receipt,
  SimulateOutcome,
} from "../src/provider.ts";
import { fetchInvoiceChecked, toInvoiceFacts, type InvoiceFactsFromRequest } from "../src/request.ts";
import { settleObligation } from "../src/settle.ts";
import { Store } from "../src/store.ts";

// ---- env ------------------------------------------------------------------

if (existsSync(".env")) {
  for (const line of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
}
const API_KEY = process.env.KEEPERHUB_API_KEY ?? "";
if (!API_KEY) {
  console.error("KEEPERHUB_API_KEY is required for a live run");
  process.exit(2);
}

/**
 * Where the artifact goes. Defaults to the committed one; `--out` points it somewhere else.
 *
 * `test/live-scripts.test.ts` spawns this script, and the write at the bottom was an
 * unconditional `writeFileSync` to the committed path — so a test run that got far enough
 * replaced 83 rows and 38 real on-chain payments with whatever a stub gateway produced. A
 * reviewer reproduced it twice from a clean checkout. A test suite that can destroy the evidence
 * it exists to protect is a worse problem than whatever it was testing.
 */
const outArg = process.argv.indexOf("--out");
const OUT = outArg > -1 ? (process.argv[outArg + 1] ?? "docs/refusals-live.json") : "docs/refusals-live.json";

const limitArg = process.argv.indexOf("--limit");
const LIMIT = limitArg > -1 ? Number(process.argv[limitArg + 1]) : Number.POSITIVE_INFINITY;

const INVOICES = "docs/live-invoices.json";
if (!existsSync(INVOICES)) {
  console.error(`${INVOICES} not found. Run tools/invoice/create-batch.mjs first.`);
  process.exit(2);
}
const batch = JSON.parse(readFileSync(INVOICES, "utf8")) as {
  invoices: Array<{
    requestId: string;
    paymentReference: string;
    payee: string;
    amountBaseUnits: string;
    feeAmount: string;
    feeAddress: string;
  }>;
};

// ---- a provider that counts what it physically sent ------------------------

/**
 * Wraps the real provider and counts execute() calls that actually reached the network.
 * A refusal row's "0" is this counter, not an inference.
 */
class CountingProvider implements ExecutionProvider {
  #inner: ExecutionProvider;
  sends = 0;
  simulations = 0;

  constructor(inner: ExecutionProvider) {
    this.#inner = inner;
  }
  async simulate(body: unknown, signal?: AbortSignal): Promise<SimulateOutcome> {
    this.simulations++;
    return await this.#inner.simulate(body, signal);
  }
  async execute(body: unknown, key: string): Promise<ExecuteResult> {
    // Counted before the await: a call that throws mid-flight may still have sent.
    this.sends++;
    return await this.#inner.execute(body, key);
  }
  async observe(id: string): Promise<ExecuteResult> {
    return await this.#inner.observe(id);
  }
  async receipt(hash: string): Promise<Receipt> {
    return await this.#inner.receipt(hash);
  }
}

// Named for what it is. It is not a person, and the audit trail records it as asserted.
const APPROVED = { approver: "harness:asserted-not-a-human", decision: "APPROVED" as const };

type Row = {
  case_id: string;
  scenario: string;
  expected: string;
  actual: string;
  refused_before_provider_write: boolean;
  physical_sends: number;
  tx_hash: string | null;
  independently_verified: boolean;
  request_id: string | null;
  payment_reference: string | null;
  /**
   * The KeeperHub execution that produced this row, read back from the attempt the store holds,
   * and the surface that carried it. Every recorded REST row used to lack both, so "through the
   * REST direct-execution API" was a fact about how the harness ran and not something any row
   * stated -- the MCP rows carried an id each, the REST rows carried nothing.
   */
  keeperhub_execution_id: string | null;
  transport: "rest" | "mcp" | null;
  mode: "LIVE_TESTNET";
};

const rows: Row[] = [];
let n = 0;
const nextId = (): string => `L${String(++n).padStart(3, "0")}`;

/**
 * Read the invoice from Request and refuse if the local file disagrees.
 *
 * `docs/live-invoices.json` is a local file: a hand that can edit its `paymentReference` can
 * edit its `payee` next to it, and every guard downstream of here protects whatever reference
 * it is handed. So the file names WHICH invoice and nothing else — the reference, payee,
 * amount and fee this harness pays are the ones the gateway states, and a disagreement is a
 * REFERENCE_MISMATCH / FACT_MISMATCH that ends the run before any provider write.
 */
async function readInvoice(inv: (typeof batch.invoices)[number]): Promise<InvoiceFactsFromRequest> {
  return await fetchInvoiceChecked(inv.requestId, {
    paymentReference: inv.paymentReference,
    payee: inv.payee,
    amountBaseUnits: inv.amountBaseUnits,
    feeAmount: inv.feeAmount,
    feeAddress: inv.feeAddress,
    tokenAddress: FAU,
  });
}

function factsFor(invoice: InvoiceFactsFromRequest, overrides: Partial<InvoiceFacts> = {}): InvoiceFacts {
  return {
    // Twice the invoice, so the ceiling is real but not the thing under test.
    ...toInvoiceFacts(invoice, "2000000000000000000"),
    ...overrides,
  };
}

function newProvider(): CountingProvider {
  return new CountingProvider(
    new KeeperHubProvider({ apiKey: API_KEY, chainId: SEPOLIA, rpcUrl: DEFAULT_RPC }),
  );
}

if (!existsSync(".data")) mkdirSync(".data");
const store = new Store(".data/live-harness.sqlite");

// ---- 1. settle for real, then replay --------------------------------------

// Resumable, and for a reason that matters: an invoice this store has already settled was
// really paid, so re-settling it must never be attempted. Skipping is the only safe
// behaviour, and it makes a partial run cheap to finish rather than something to redo.
const alreadySettled: string[] = [];
const unsettled = batch.invoices.filter((inv) => {
  const state = store.getObligation(obligationId(NAMESPACE, inv.requestId))?.state;
  if (state === "SETTLED") {
    alreadySettled.push(inv.requestId);
    return false;
  }
  return true;
});
const payable = unsettled.slice(0, Number.isFinite(LIMIT) ? LIMIT : unsettled.length);

console.log(`\nLive harness: ${payable.length} invoices, real payments on Sepolia`);
if (alreadySettled.length > 0) {
  console.log(`Skipping ${alreadySettled.length} already settled by an earlier run.`);
}
console.log("");
console.log(`${"id".padEnd(6)}${"scenario".padEnd(34)}${"actual".padEnd(22)}${"sends".padEnd(7)}tx`);
console.log("-".repeat(110));

function record(partial: Omit<Row, "keeperhub_execution_id" | "transport">): void {
  // Read back, never asserted: the attempt row is what the store knows about the send.
  const attempt = partial.request_id ? store.sentAttemptFor(obligationId(NAMESPACE, partial.request_id)) : undefined;
  const row: Row = {
    ...partial,
    keeperhub_execution_id: attempt?.executionId ?? null,
    transport: attempt ? (attempt.endpoint.startsWith("mcp:") ? "mcp" : "rest") : null,
  };
  rows.push(row);
  const ok = row.actual === row.expected ? "" : "  <- UNEXPECTED";
  console.log(
    row.case_id.padEnd(6) +
      row.scenario.slice(0, 33).padEnd(34) +
      row.actual.padEnd(22) +
      String(row.physical_sends).padEnd(7) +
      (row.tx_hash ? `${row.tx_hash.slice(0, 18)}…` : "-") +
      ok,
  );
}

for (const inv of payable) {
  // Fetched per invoice rather than in one pass up front, so a --limit run costs one gateway
  // read per invoice it actually intends to pay.
  const facts = factsFor(await readInvoice(inv));
  const oid = obligationId(NAMESPACE, inv.requestId);
  const sourceFacts = buildSourceFacts(facts);
  const provider = newProvider();
  const deps = {
    store,
    provider,
    policy: buildPolicy(facts),
    // The approval this harness supplies is ASSERTED by the caller, and says so.
    //
    // Without this the default authority is the store, `input.approval` is ignored, and every run
    // stops at AWAITING_APPROVAL -- which is why `STATUS.md`'s stated remedy ("re-run
    // harness:live with credentials") could not have worked. With it, `settleObligation` writes
    // `APPROVAL_ASSERTED_BY_CALLER` into the audit trail, so a row produced here can never again
    // be mistaken for one a human decided. The 38 rows this file produced before that distinction
    // existed are disclosed in TRUTH.md and STATUS.md rather than quietly relabelled.
    approvalAuthority: "caller" as const,
    currentBlock: () => currentBlock(DEFAULT_RPC),
    payerNonce: async () => {
      const payer = payerAddress();
      if (!payer) throw new Error("no payer configured");
      const reading = await readPayerNonce(payer, DEFAULT_RPC);
      // Only when nothing is queued is the next broadcast's slot knowable. With a queue the leak
      // lands somewhere above the mined count and no later reading can say where, so returning a
      // number here would be returning a guess. See src/exclusion.ts.
      return reading.pending === reading.nonce ? reading.nonce : undefined;
    },
    sourceSaysPaid: async (_requestId: string, txHash: string) => {
            // Not just "the reference appears somewhere": it must be OUR transaction for
            // OUR amount. A boolean over the reference alone accepts another payment's
            // evidence, which is how a duplicate obligation reported SETTLED.
            const seen = await findPaymentByReference(facts.paymentReference, { lookbackBlocks: 300_000 });
            return (
              seen.found &&
              seen.txHash?.toLowerCase() === txHash.toLowerCase() &&
              seen.amount === facts.amountBaseUnits
            );
          },
  };
  const input = {
    namespace: NAMESPACE,
    requestId: facts.requestId,
    paymentReference: facts.paymentReference,
    obligationId: oid,
    facts: sourceFacts,
    steps: buildSteps(facts),
    approval: APPROVED,
    now: Date.now(),
    factsAtDispatch: sourceFacts,
  };

  const first = await settleObligation(deps, input);
  record({
    case_id: nextId(),
    scenario: "approved obligation settles",
    expected: "SETTLED",
    actual: first.refusal ?? first.state,
    refused_before_provider_write: !first.providerWriteIssued,
    physical_sends: provider.sends,
    tx_hash: first.txHash ?? null,
    independently_verified: first.state === "SETTLED",
    request_id: facts.requestId,
    payment_reference: facts.paymentReference,
    mode: "LIVE_TESTNET",
  });

  // The replay. Same obligation, same approved plan, a second dispatch attempt.
  const sendsBefore = provider.sends;
  const second = await settleObligation(deps, { ...input, now: Date.now() });
  record({
    case_id: nextId(),
    scenario: "same obligation dispatched again",
    expected: "ALREADY_SETTLED",
    actual: second.refusal ?? second.state,
    refused_before_provider_write: !second.providerWriteIssued,
    physical_sends: provider.sends - sendsBefore,
    tx_hash: second.txHash ?? null,
    independently_verified: false,
    request_id: facts.requestId,
    payment_reference: facts.paymentReference,
    mode: "LIVE_TESTNET",
  });
}

// ---- 2. live refusals that never reach the provider -----------------------
//
// A live provider and a live policy, on a fresh unpaid invoice. Each of these must refuse
// before any provider write, so the send counter is the evidence that nothing was spent.

const spareEntry = batch.invoices[payable.length] ?? batch.invoices.at(-1);
// Read from Request like every other invoice here: these rows are refusals, but they are
// refusals about a real debt, and the facts they refuse over are not the local file's.
const spare = spareEntry ? await readInvoice(spareEntry) : undefined;
if (spare) {
  type Case = {
    scenario: string;
    expected: string;
    // What the invoice says.
    mutate: (f: InvoiceFacts) => InvoiceFacts;
    // What the human's policy says. Separate from the invoice on purpose: every one of
    // these refusals is a disagreement between the two, and collapsing them into one
    // object cannot express that.
    policyMutate?: (f: InvoiceFacts) => InvoiceFacts;
    noApproval?: boolean;
    badCalldata?: "trailing" | "selector";
  };

  const cases: Case[] = [
    {
      scenario: "recipient not on the allowlist",
      expected: "PAYEE_NOT_ALLOWED",
      // The policy allowlists the invoice's payee, so paying anyone else must refuse.
      mutate: (f) => ({ ...f, payee: "0x000000000000000000000000000000000000dEaD" }),
    },
    {
      scenario: "invoice exceeds the total debit cap",
      expected: "LIMIT_EXCEEDED",
      mutate: (f) => f,
      policyMutate: (f) => ({ ...f, maxTotalDebitBaseUnits: "1" }),
    },
    {
      // A separate refusal from the one above, and it fires first: the fee has its own
      // ceiling, so a quoted fee cannot be smuggled in under a generous total cap.
      scenario: "quoted fee exceeds its own ceiling",
      expected: "FEE_EXCEEDS_CEILING",
      mutate: (f) => ({ ...f, feeAmount: "1" }),
    },
    {
      scenario: "token decimals disagree with policy",
      expected: "TOKEN_DECIMALS_MISMATCH",
      mutate: (f) => ({ ...f, tokenDecimals: 6 }),
    },
    {
      scenario: "no human decision recorded",
      expected: "AWAITING_APPROVAL",
      mutate: (f) => f,
      noApproval: true,
    },
    {
      scenario: "bytes appended after the arguments",
      expected: "calldata_mismatch",
      mutate: (f) => f,
      badCalldata: "trailing",
    },
    {
      scenario: "selector not on the allowlist",
      expected: "selector_not_allowed",
      mutate: (f) => f,
      badCalldata: "selector",
    },
  ];

  for (const c of cases) {
    const facts = c.mutate(factsFor(spare));
    // A distinct namespace per case so each gets a fresh obligation rather than colliding
    // with the settled one, without inventing a fake request id.
    const ns = `${NAMESPACE}:live-refusal:${c.expected}`;
    const oid = obligationId(ns, spare.requestId);
    const provider = newProvider();
    const sourceFacts = buildSourceFacts(facts);

    let steps = buildSteps(facts);
    if (c.badCalldata === "trailing") {
      steps = [{ ...steps[0], data: `${steps[0].data}deadbeef` }];
    } else if (c.badCalldata === "selector") {
      steps = [
        {
          ...steps[0],
          to: ERC20_FEE_PROXY,
          data: `0xdeadbeef${encodeCall(PAY_SIGNATURE, [
            FAU,
            facts.payee.toLowerCase(),
            facts.amountBaseUnits,
            facts.paymentReference,
            "0",
            facts.feeAddress.toLowerCase(),
          ]).slice(10)}`,
        },
      ];
    }

    const out = await settleObligation(
      {
        store,
        provider,
        policy: buildPolicy((c.policyMutate ?? ((f) => f))(factsFor(spare))),
        sourceSaysPaid: async () => false,
      },
      {
        namespace: ns,
        requestId: spare.requestId,
        paymentReference: spare.paymentReference,
        obligationId: oid,
        facts: sourceFacts,
        steps,
        ...(c.noApproval ? {} : { approval: APPROVED }),
        now: Date.now(),
        factsAtDispatch: sourceFacts,
      },
    );

    record({
      case_id: nextId(),
      scenario: c.scenario,
      expected: c.expected,
      actual: out.refusal ?? out.state,
      refused_before_provider_write: !out.providerWriteIssued,
      physical_sends: provider.sends,
      tx_hash: out.txHash ?? null,
      independently_verified: false,
      request_id: spare.requestId,
      payment_reference: spare.paymentReference,
      mode: "LIVE_TESTNET",
    });
  }
}

store.close();

// ---- report ---------------------------------------------------------------

const asSpecified = rows.filter((r) => r.actual === r.expected).length;
const refusals = rows.filter((r) => r.expected !== "SETTLED");
const clean = refusals.filter((r) => r.refused_before_provider_write);
const paid = rows.filter((r) => r.expected === "SETTLED" && r.actual === "SETTLED");
const totalSends = rows.reduce((a, r) => a + r.physical_sends, 0);

console.log(`\n${asSpecified}/${rows.length} rows behaved as specified.`);
console.log(`${clean.length}/${refusals.length} refusals happened before any provider write (0 gas burned).`);
console.log(`${paid.length} real payments, ${totalSends} physical sends in total.`);
console.log(
  paid.length === totalSends
    ? "Every send is accounted for by exactly one settled obligation.\n"
    : "MISMATCH: sends do not equal settled obligations.\n",
);

const out = {
  generatedAt: new Date().toISOString(),
  mode: "LIVE_TESTNET",
  note:
    "Every row ran against the live KeeperHub API and real Request Network invoices on " +
    "Ethereum Sepolia. Sends are counted by wrapping the provider, so a zero is observed " +
    "rather than asserted. Settled rows carry the real transaction hash; refusal rows carry " +
    "the request id they refused.",
  chainId: SEPOLIA,
  totalsFrom: {
    asSpecified: { count: true, where: { field: "actual", equalsField: "expected" } },
    payments: { count: true, where: [{ field: "expected", equals: "SETTLED" }, { field: "actual", equals: "SETTLED" }] },
    refusalRows: { count: true, where: { field: "expected", notEquals: "SETTLED" } },
    refusedBeforeAnyProviderWrite: { count: true, where: [{ field: "expected", notEquals: "SETTLED" }, { field: "refused_before_provider_write", equals: true }] },
  },
  totals: {
    rows: rows.length,
    asSpecified,
    payments: paid.length,
    physicalSends: totalSends,
    refusalRows: refusals.length,
    refusedBeforeAnyProviderWrite: clean.length,
  },
  rows,
};
// A run that landed no payment must not replace one that did.
//
// The belt to the `--out` braces: even pointed at the committed artifact, this refuses to trade
// recorded live settlements for a run that has none. Evidence is only worth having if losing it
// is harder than keeping it.
if (existsSync(OUT)) {
  try {
    const existing = JSON.parse(readFileSync(OUT, "utf8")) as { totals?: { payments?: number } };
    const had = existing.totals?.payments ?? 0;
    if (had > 0 && paid.length === 0) {
      console.error(`Refusing to overwrite ${OUT}: it records ${had} live payment(s) and this run landed none.`);
      console.error("Pass --out <path> to write somewhere else, or delete the file deliberately.");
      process.exit(1);
    }
  } catch {
    // An unreadable artifact is not a reason to refuse to write a good one.
  }
}
writeFileSync(OUT, `${JSON.stringify(out, null, 2)}`, "utf8");
console.log(`Written to ${OUT}`);
process.exit(asSpecified === rows.length ? 0 : 1);
