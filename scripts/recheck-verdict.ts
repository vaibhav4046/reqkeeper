/** The judgement of `recheck.ts`, apart from it so that it can be tested without a chain. */

export interface Seen {
  receiptStatus: "success" | "reverted" | "not_found" | "timeout";
  logs?: ReadonlyArray<{ address?: string; topics?: string[] }>;
}

export interface Wanted {
  emitter: string;
  event: string;
  reference: string;
}

export interface Verdict {
  verdict: "HOLDS" | "GONE" | "CANNOT_CHECK";
  why: string;
}

const same = (a: string | undefined, b: string) => a?.toLowerCase() === b.toLowerCase();

/** "I could not read" is never "it holds", and never "it is gone". */
export function verdictOf(receipt: Seen | null, wanted: Wanted | null): Verdict {
  if (!receipt || !wanted) return { verdict: "CANNOT_CHECK", why: "the row has no transaction hash or no payment reference" };
  if (receipt.receiptStatus === "timeout") return { verdict: "CANNOT_CHECK", why: "the chain endpoint did not answer" };
  if (receipt.receiptStatus === "not_found") return { verdict: "GONE", why: "no endpoint knows this transaction any more" };
  if (receipt.receiptStatus === "reverted") return { verdict: "GONE", why: "the transaction is reverted" };
  if (!receipt.logs) return { verdict: "CANNOT_CHECK", why: "the receipt came without its events" };
  const paid = receipt.logs.some((l) => same(l.address, wanted.emitter) && same(l.topics?.[0], wanted.event) && same(l.topics?.[1], wanted.reference));
  return paid ? { verdict: "HOLDS", why: "" } : { verdict: "GONE", why: "the transaction no longer carries this payment" };
}
