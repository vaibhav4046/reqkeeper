/**
 * The hosted agent surface. Read-only, and unable to move money by construction.
 *
 * The stdio server in `src/mcp.ts` can propose and settle, because it runs beside a durable
 * store and beside the human who approves. This one runs on someone else's machine, reachable
 * by anyone with the URL, and the correct number of payment tools for that situation is zero.
 * `propose_payment` and `settle_obligation` are not disabled here or permission-flagged: they
 * are absent, the same way `approve` is absent from the local server.
 *
 * What it does serve is the evidence — the live rows, the refusal vocabulary, and a chain read
 * anyone can reproduce without a credential. That is the half of the system a stranger has any
 * business calling.
 */
import { findPaymentByReference, verdictFor } from "./chain.js";
import { EVIDENCE } from "./evidence.generated.js";
export const PUBLIC_SERVER_INFO = { name: "reqkeeper-public", version: "0.1.0" };
export const PUBLIC_TOOLS = [
    {
        name: "settlement_evidence",
        description: "Every settlement this project has landed on Sepolia, with its refusal code, physical " +
            "send count and transaction hash. Optionally filtered by outcome. This is the harness's " +
            "own output, not a summary written by hand.",
        inputSchema: {
            type: "object",
            properties: {
                outcome: { type: "string", description: "e.g. SETTLED, ALREADY_SETTLED, PAYEE_NOT_ALLOWED" },
                limit: { type: "number" },
            },
        },
    },
    {
        name: "verify_payment",
        description: "Read the ERC20FeeProxy event log on Sepolia for a payment reference and report what is " +
            "actually there. No credential, no execution provider, so it can contradict both. A " +
            "reference on its own proves nothing — the proxy is permissionless and references are " +
            "public — so `paid` is true only when something corroborates the log: the `expect` you " +
            "pass (token, payee, amount), or this project's own recorded transaction for one of its " +
            "references.",
        inputSchema: {
            type: "object",
            properties: {
                paymentReference: { type: "string" },
                expect: {
                    type: "object",
                    description: "The payment you believe is owed. Without it a sighting is reported, never a payment.",
                    properties: {
                        tokenAddress: { type: "string", description: "0x address of the ERC-20 being paid" },
                        to: { type: "string", description: "0x address the invoice is owed to" },
                        amount: { type: "string", description: "amount in base units, decimal string" },
                    },
                    required: ["tokenAddress", "to", "amount"],
                },
            },
            required: ["paymentReference"],
        },
    },
    {
        name: "refusal_codes",
        description: "The refusal vocabulary: every code this system can answer with, what it means, and " +
            "whether retrying it can ever change the answer.",
        inputSchema: { type: "object", properties: {} },
    },
    {
        name: "how_it_works",
        description: "The settlement protocol in order: what is checked, when, and what each refusal protects. " +
            "Ask this before assuming what propose_payment would do on the local server.",
        inputSchema: { type: "object", properties: {} },
    },
];
/** Named here rather than imported so the hosted bundle carries no store and no provider. */
export const RETRY_GUIDANCE = {
    REFERENCE_MISMATCH: "The payment reference supplied does not match the one this invoice derives. That is a " +
        "different debt, or a forged one: do not retry with the same value.",
    FACTS_DISAGREE_WITH_INVOICE: "What was supplied disagrees with what Request serves for this invoice. Read the invoice " +
        "again and propose from it; retrying the same facts is refused the same way.",
    REQUEST_UNREADABLE: "Request's gateway could not be read, so nothing is asserted about the invoice either way. " +
        "This is a read failure, not a refusal of the payment; try again when the gateway answers.",
    // Not "Request agrees": nothing in the settle path asks Request anything. Both signals are
    // read from a public RPC by this project -- the receipt, and the fee-proxy event for that
    // same transaction. Claiming another system vouched for our own read is the thing this
    // surface is least entitled to do, since a Request engineer is who would call it.
    SETTLED: "The receipt and the fee-proxy event for that same transaction both check out, read here " +
        "from a public RPC. Nothing to do.",
    ALREADY_SETTLED: "This debt is paid. A retry cannot pay it again and must not try.",
    ALREADY_DISPATCHED: "A payment for this obligation was already sent. Observe it; never resend.",
    REFERENCE_ALREADY_CLAIMED: "Another obligation holds this reference. It is the same debt renamed.",
    AWAITING_APPROVAL: "A human has not decided. Waiting is the only correct action.",
    REVIEW_REJECTED: "A human refused this exact plan. Asking again does not change it.",
    CALLDATA_MISMATCH: "The bytes mean something other than the invoice. Fix the bytes.",
    PAYEE_NOT_ALLOWED: "The recipient is not on the allowlist. Needs a human policy change.",
    LIMIT_EXCEEDED: "Above the ceiling a human set. Needs a human policy change.",
    FEE_EXCEEDS_CEILING: "The fee is above the ceiling a human set.",
    FEE_RECIPIENT_UNKNOWN: "The fee would go somewhere the policy does not name.",
    TOKEN_DECIMALS_MISMATCH: "The token's decimals disagree with policy. A retry repeats it.",
    SOURCE_ALREADY_PAID: "The chain already shows this reference paid.",
    // The hosted vocabulary promises every code this system can answer with. This one was
    // added to the money gate and not to the promise.
    SOURCE_UNVERIFIABLE: "The chain could not be read far enough to say whether the invoice is already paid. " +
        "Nothing was proposed and nothing was sent; a read that could not conclude is not a " +
        "refusal of the payment.",
    PLAN_EXPIRED: "The approval aged out. Propose again.",
    PLAN_CHANGED: "The invoice changed after approval. Needs a new approval.",
    OBLIGATION_RESERVED: "Another plan holds this obligation. Do not race it.",
    SIMULATION_BLOCKED: "The payment would revert. A retry repeats the revert.",
    // Deliberately not "needs a new plan and approval": EXECUTION_REVERTED is terminal and NOT
    // replannable, so that sentence named a remedy no code path provides. A revert moves no
    // money -- the receipt says status 0 -- but this obligation keeps the payment reference, so
    // the debt cannot be re-proposed under it or under a second obligation without colliding
    // with the reference index. Raising a fresh Request invoice is the honest answer, because
    // that is the only route that yields a new reference.
    EXECUTION_REVERTED: "The transaction reverted on chain. Nothing moved, and this obligation is terminal: it " +
        "keeps its payment reference, so the same debt cannot be re-proposed here. Fix what made " +
        "it revert, raise a new Request invoice, and settle that.",
    EVIDENCE_CONFLICT: "The provider and the chain disagree. A human must look.",
    RECONCILIATION_PENDING: "Paid on chain, not yet matched to the obligation here. Resolution, never a new payment.",
    EXECUTION_OUTCOME_UNKNOWN: "A send happened and its result is unknown. Observe it.",
    CACHED_FAILURE: "The provider replays a cached failure. Rotating the key would pay twice.",
    SIMULATE_EXECUTED: "A dry run really executed. Treat as a real send and stop.",
    IDEMPOTENCY_CONFLICT: "The provider holds a different body for this idempotency key. An integrity incident: the key " +
        "is never rotated to get through, and a human reconciles it against the provider record.",
    NO_HASH: "The provider reported success with no transaction hash. A send may have happened: observe it " +
        "with npm run resolve. Do not propose or send.",
    OBLIGATION_ID_MISMATCH: "The obligation id does not derive from this namespace and request id. One invoice is one " +
        "obligation and the id is computed, never supplied; pass the derived id.",
    REFERENCE_UNRECORDED: "This obligation is stored with no payment reference, so neither duplicate defence can see it. " +
        "Re-import it with its reference before anything is dispatched.",
    BAD_IDENTIFIER: "The request id is not a canonical Request id. Nothing was read or sent. Ask the user for the id on the invoice; do not guess one.",
    GATEWAY_UNAVAILABLE: "Request's gateway did not answer, so nothing is known about the invoice. Nothing was sent. Try again later.",
    CHANNEL_EMPTY: "Request holds no invoice under this id. Nothing was sent. Do not retry with the same id.",
    MALFORMED_TRANSACTION: "The invoice data could not be parsed, so no facts were taken from it. Nothing was sent. Report it to a human.",
    NO_CREATE_ACTION: "The channel has no create action, so there is no invoice to pay. Do not retry; report it to a human.",
    NO_FEE_PROXY_EXTENSION: "This invoice does not ask for payment through the fee proxy, which is the one method supported. Do not retry.",
    WRONG_NETWORK: "The invoice is not on Sepolia, the only network this project settles. Do not retry.",
    FACT_MISMATCH: "A value that was supplied differs from the invoice. Read the invoice again and use its values; do not repeat the same ones.",
    INVOICE_CANCELLED: "The invoice was cancelled. Nothing is owed. Do not pay it.",
    REQUEST_ID_MISMATCH: "The data served does not hash to the request id. It may have been substituted. Do not retry; a human must look.",
    ACTION_UNSIGNED: "An action on the invoice carries no signature that can be checked. Do not pay; a human must look.",
    ACTION_SIGNATURE_INVALID: "A signature on the invoice does not belong to a party it names. Do not pay; a human must look.",
    ACTION_ROLE_VIOLATION: "A party signed an action its role does not allow. Do not pay; a human must look.",
    ANCHOR_UNBOUND: "The chain anchor does not hold this invoice's bytes. Do not pay; a human must look.",
    ACTION_REPLAYED: "One signature appears twice on the invoice. Do not pay; a human must look.",
    ACTION_FOREIGN: "An action on this invoice was signed for another one. Do not pay; a human must look.",
    EXTENSION_ACTION_UNSUPPORTED: "The invoice was changed by an action this reader cannot apply, so the amount is not known. Do not retry; a human must look.",
    BAD_DECIMALS: "The token's decimal count is not usable. Nothing was sent. This is a configuration fault for a human.",
    NOT_A_STRING: "An amount was sent as a number. Send it as a decimal string of base units. Nothing was sent.",
    NOT_DECIMAL: "An amount is not a plain decimal string. Use digits only, as the invoice states them. Nothing was sent.",
    PRECISION_LOSS: "An amount has more decimal places than the token holds. Do not round it; use the invoice's base units.",
    NEGATIVE: "An amount is negative. Nothing was sent. Do not retry with it.",
    AMOUNT_NOT_POSITIVE: "The invoice amount is zero or less, so there is nothing to pay. Do not retry.",
    APPROVAL_EXPIRED: "The human approval is older than the time it covers. Nothing was sent. Propose again and ask for a new approval.",
    NO_PAYER_CONFIGURED: "No payer account is configured, so an unknown dry run cannot be ruled out. Do not retry; a human must act.",
    NO_PREFLIGHT_NONCE: "The payer's nonce was not recorded before the dry run, so it cannot be ruled out. Do not retry; a human must act.",
    NONCE_UNREADABLE: "The payer's nonce could not be read. Call resolve_pending later; do not send again.",
    NONCE_UNCHANGED: "An earlier call may still be waiting to be mined. Call resolve_pending later; do not send again.",
    SCAN_BEHIND_PROOF: "The chain scan has not reached the block that would settle the question. Call resolve_pending later; do not send again.",
    NEGATIVE_UNCORROBORATED: "Only one endpoint reported no payment, which is not proof. Call resolve_pending later; do not send again.",
    PAYER_NOT_DEDICATED: "The payer account is shared, so its nonce proves nothing. A human must release this obligation.",
    SLOT_UNKNOWN_AT_PREFLIGHT: "Transactions were queued when the dry run ran, so it cannot be ruled out. A human must release this obligation.",
    BAD_SIGNATURE: "The payment call could not be encoded. Nothing was sent. This is a fault for a human.",
    UNSUPPORTED_TYPE: "The payment call uses a type this encoder does not support. Nothing was sent. Report it.",
    BAD_ADDRESS: "An address is not valid. Check it against the invoice. Nothing was sent.",
    BAD_UINT: "A number in the payment call is not valid. Nothing was sent. Report it.",
    BAD_BYTES: "A byte value in the payment call is not valid. Nothing was sent. Report it.",
    ARITY_MISMATCH: "The payment call has the wrong number of values. Nothing was sent. Report it.",
    SELECTOR_MISMATCH: "The bytes call a different function from the one expected. Nothing was sent. Do not retry; a human must look.",
    BAD_CALLDATA: "The payment bytes do not decode to a payment. Nothing was sent. Do not retry; report it.",
    NOT_CANONICAL: "An identifier is not written in its one accepted form. Use it exactly as the invoice gives it. Nothing was sent.",
    EMPTY: "A required identifier is empty. Nothing was sent. Supply it from the invoice.",
    BAD_INDEX: "A step number is not valid. Nothing was sent. This is a fault for a human.",
    UNSUPPORTED_CHAIN: "The policy does not allow this chain. Nothing was sent. Do not retry.",
    UNSUPPORTED_TOKEN: "The policy does not allow this token. Nothing was sent. Requires a human policy change.",
    POLICY_UNREADABLE: "Part of the operator's policy could not be read, so nothing was allowed. A human must correct the policy. Do not retry.",
};
const PROTOCOL = [
    "0  One payment reference is one debt. A second obligation for the same reference is refused.",
    "0b An obligation past the point of no return is never re-entered; it is resolved by observation.",
    "1  Policy: payee, ceiling, fee, fee recipient, token decimals. Refused here costs no gas.",
    "1b The calldata is decoded and compared against the invoice the policy just cleared.",
    "2  The plan is hashed and stored. The hash covers the steps, so the bytes cannot change under it.",
    "3  Exactly one plan may hold an obligation. A rival plan is refused, not queued.",
    "4  A human approves that plan hash. No tool on any surface can write this decision.",
    "5  Re-checked at dispatch: the plan may have expired, the invoice may have changed.",
    "6  Simulation. Explicitly not a safety boundary — a dry run that returns a hash has executed.",
    "7  The attempt row and its job are committed in one transaction BEFORE anything is sent.",
    "8  Sent only if this attempt has never been sent. Local state, not the provider's cache.",
    "9  A receipt is read from a public RPC. A provider status string is never sufficient.",
    "10 The fee-proxy event for THAT transaction must carry this reference, token, payee and amount.",
    "   That is the query Request's own detection runs, run here -- not Request's word for it.",
];
/**
 * This project's own settled references, compiled in with the evidence: reference → the
 * transaction that paid it.
 *
 * The second corroboration source, and the one that needs no argument from the caller. Every
 * reference this project publishes is in the README, and a fee-proxy log carrying one can be
 * emitted by anyone for a nominal amount of a worthless token. When we already know which
 * transaction paid a reference, a sighting in a different transaction is not weak evidence of
 * payment — it is evidence of a forgery, and it is reported as a conflict rather than swallowed.
 */
const OWN_PAYMENTS = new Map();
for (const row of EVIDENCE.rows) {
    if (row.paymentReference && row.txHash) {
        OWN_PAYMENTS.set(row.paymentReference.toLowerCase(), row.txHash.toLowerCase());
    }
}
const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BASE_UNITS = /^[0-9]+$/;
/**
 * The caller's claim about what this invoice owes, validated before it reaches a chain read.
 *
 * Untrusted input from a public endpoint, so every field is checked rather than coerced: an
 * `amount` of "1e18" or a `to` of "0x0" would silently never match and report a real payment
 * as unseen, which is the same wrong answer in the other direction.
 */
function readExpectation(raw) {
    if (raw === undefined || raw === null)
        return undefined;
    if (typeof raw !== "object" || Array.isArray(raw))
        throw new Error("expect must be an object");
    const e = raw;
    const tokenAddress = String(e.tokenAddress ?? "");
    const to = String(e.to ?? "");
    const amount = String(e.amount ?? "");
    if (!HEX_ADDRESS.test(tokenAddress))
        throw new Error("expect.tokenAddress must be a 0x-prefixed 20-byte address");
    if (!HEX_ADDRESS.test(to))
        throw new Error("expect.to must be a 0x-prefixed 20-byte address");
    if (!BASE_UNITS.test(amount))
        throw new Error("expect.amount must be base units as a decimal string");
    return { tokenAddress, to, amount };
}
async function callTool(name, args, deps) {
    switch (name) {
        case "settlement_evidence": {
            const outcome = typeof args.outcome === "string" ? args.outcome.toUpperCase() : null;
            const limit = typeof args.limit === "number" ? Math.min(Math.max(1, args.limit), 200) : 25;
            const rows = EVIDENCE.rows
                .filter((r) => (outcome ? String(r.actual).toUpperCase() === outcome : true))
                .slice(0, limit);
            return { totals: EVIDENCE.totals, generatedAt: EVIDENCE.generatedAt, matched: rows.length, rows };
        }
        case "verify_payment": {
            const reference = String(args.paymentReference ?? "");
            if (!/^0x[0-9a-fA-F]+$/.test(reference)) {
                throw new Error("paymentReference must be 0x-prefixed hex");
            }
            // Passed down so the chain read matches emitter, token, payee and amount rather than the
            // reference alone. Without it this tool answered "found" for any log carrying the
            // reference — and a red-team pass forged exactly that: a fee-proxy log with a victim's
            // reference paying the attacker one unit of a worthless token. The money path already
            // refused it on the fields; this surface reported it as the payment.
            const expect = readExpectation(args.expect);
            const find = deps.findPayment ?? findPaymentByReference;
            const seen = await find(reference, {
                rpcUrl: deps.rpcUrl,
                lookbackBlocks: 300_000,
                ...(expect ? { expect } : {}),
            });
            // With an expectation, `found` already means the fields agreed (chain.ts refuses the log
            // otherwise). Without one, the only thing that can corroborate a sighting here is this
            // project's own record of which transaction paid that reference.
            const ourTx = OWN_PAYMENTS.get(reference.toLowerCase()) ?? null;
            const sameTx = ourTx !== null && seen.txHash?.toLowerCase() === ourTx;
            const corroboratedBy = seen.found ? (expect ? "expectation" : sameTx ? "project-evidence" : null) : null;
            const verdict = verdictFor(seen, { requireCorroboration: true });
            const conflicts = [
                ...(seen.conflicts ?? []),
                ...(ourTx !== null && seen.txHash !== undefined && !sameTx
                    ? [`${seen.txHash} carries this reference, but this project's evidence records ${ourTx} as the payment`]
                    : []),
            ];
            return {
                reference,
                // Only ever true on corroboration. A reference is derived from data anchored openly on
                // Sepolia and the ERC20FeeProxy is permissionless, so "a log carries this reference" is
                // a sighting, not a settlement, and must not be handed to an agent as one.
                // And never over a contradiction this reply itself reports: a sighting that disagrees with
                // the transaction this project recorded as the payment was affirmed as `paid` with the
                // refutation sitting two fields below it.
                paid: corroboratedBy !== null && conflicts.length === 0,
                corroboratedBy,
                referenceSeen: seen.found === true,
                txHash: seen.txHash ?? null,
                amountBaseUnits: seen.amount ?? null,
                tokenAddress: seen.tokenAddress ?? null,
                to: seen.to ?? null,
                conflicts: conflicts.length > 0 ? conflicts : null,
                scannedBlocks: seen.scannedBlocks ?? null,
                // A miss inside a bounded window is "not seen recently", never "unpaid".
                // Was `seen.found || seen.truncated !== true`, which called a scan conclusive whenever
                // the flag was merely absent -- the permissive inverse of the rule the money paths
                // use. One shared verdict answers it the same way everywhere, and the caveat is read off
                // the same verdict rather than off `seen.truncated`: this surface used to print "scanned
                // the whole window" for a scan that had never said it covered one, over the same absent
                // flag, to the same agents.
                conclusive: verdict.kind === "PAID" || verdict.kind === "NOT_PAID",
                caveat: caveatFor(verdict, corroboratedBy),
                source: "ERC20FeeProxy event log, read from a public Sepolia RPC with no credential",
            };
        }
        case "refusal_codes":
            return { codes: RETRY_GUIDANCE };
        case "how_it_works":
            return {
                order: PROTOCOL,
                note: "This hosted surface cannot propose or settle. Those tools are absent, not disabled: " +
                    "a public endpoint has no human beside it to approve, so it has no business holding " +
                    "a payment path. Run the stdio server from the repository for those.",
            };
        default:
            throw new Error(`unknown tool: ${name}`);
    }
}
/** One JSON-RPC request in, one response out. `null` means it was a notification. */
export async function handlePublic(req, deps = {}) {
    if (!req || typeof req !== "object" || Array.isArray(req)) {
        return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request: expected JSON object" } };
    }
    const r = req;
    const id = r.id ?? null;
    const reply = (result) => ({ jsonrpc: "2.0", id, result });
    const fail = (code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
    if (r.id === undefined && typeof r.method === "string" && r.method.startsWith("notifications/")) {
        return null;
    }
    switch (r.method) {
        case "initialize":
            return reply({
                protocolVersion: "2025-06-18",
                capabilities: { tools: {} },
                serverInfo: PUBLIC_SERVER_INFO,
                instructions: "Read-only evidence for ReqKeeper. There is no tool here that can move money, and " +
                    "that is the point: approval belongs next to a human, not behind a URL.",
            });
        case "tools/list":
            return reply({ tools: PUBLIC_TOOLS });
        case "tools/call": {
            const name = String(r.params?.name ?? "");
            const args = (r.params?.arguments ?? {});
            try {
                const out = await callTool(name, args, deps);
                return reply({ content: [{ type: "text", text: JSON.stringify(out, null, 2) }] });
            }
            catch (e) {
                return reply({
                    content: [{ type: "text", text: JSON.stringify({ error: e.message }, null, 2) }],
                    isError: true,
                });
            }
        }
        case "ping":
            return reply({});
        default:
            return fail(-32601, `method not found: ${r.method}`);
    }
}
/**
 * What an agent has to know about this answer before acting on it.
 *
 * Read off the verdict, never off the sighting's own fields. The version that read
 * `seen.truncated` directly printed "scanned the whole window; no payment carrying this reference
 * was found" whenever the flag was merely ABSENT -- the same absent-means-no reading that has
 * been found in this codebase more times than any other defect, here on the surface whose whole
 * job is to tell a stranger what is true.
 */
function caveatFor(verdict, corroboratedBy) {
    switch (verdict.kind) {
        case "PAID":
            return corroboratedBy === null
                ? "a log carries this reference, but nothing corroborates that it pays this invoice. " +
                    "Anyone can emit a fee-proxy log with a public reference: pass `expect` (token, to, " +
                    "amount) to have the payment itself checked."
                : null;
        case "NOT_PAID":
            return "scanned the whole window, and other endpoints agreed it was empty; no payment " +
                "carrying this reference was found";
        case "CONFLICT_OURS":
            return `${verdict.detail}. That is not a payment of this invoice and not an absence either: ` +
                "it needs a human.";
        case "UNKNOWN":
            return `${verdict.detail}; this is not proof the invoice is unpaid`;
        default: {
            const exhaustive = verdict;
            return exhaustive;
        }
    }
}
