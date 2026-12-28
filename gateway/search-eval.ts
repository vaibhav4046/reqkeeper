/**
 * Does search by meaning find more than BM25 alone? `npm run eval:search`.
 *
 *   NODE_USE_ENV_PROXY=1 ONCE_EMBEDDINGS_KEY=... npm run eval:search    BM25 and hybrid
 *   npm run eval:search                                                 BM25 only, no network
 *
 * 30 invented requests and 24 questions, each with one right answer. Half the questions use words
 * from the record ("same words") and half say it another way ("other words"). It is a small set:
 * it shows the direction, not a score to compare with other systems.
 */

import { DatabaseSync } from "node:sqlite";
import { openIndex, type Embedder } from "./search.ts";

const RECORDS: Array<[id: string, path: string, body: Record<string, unknown>]> = [
  ["r01", "/refunds", { customer: "Mira Shah", amount: 89, reason: "office chair arrived with a broken leg" }],
  ["r02", "/refunds", { customer: "Tom Becker", amount: 24, reason: "charged two times for the same subscription" }],
  ["r03", "/refunds", { customer: "Ana Costa", amount: 310, reason: "flight cancelled by the airline" }],
  ["r04", "/orders", { customer: "Northwind", item: "laser printer toner", quantity: 6 }],
  ["r05", "/orders", { customer: "Northwind", item: "standing desk", quantity: 1 }],
  ["r06", "/orders", { customer: "Ravi Iyer", item: "noise cancelling headphones", quantity: 1 }],
  ["r07", "/emails", { to: "finance@globex.test", subject: "Quarterly invoice is overdue" }],
  ["r08", "/emails", { to: "lee@initech.test", subject: "Your password was changed" }],
  ["r09", "/emails", { to: "team@hooli.test", subject: "Office closed on Monday for the holiday" }],
  ["r10", "/payouts", { supplier: "Kumar Catering", amount: 640, memo: "lunch for the conference" }],
  ["r11", "/payouts", { supplier: "BrightClean", amount: 180, memo: "monthly window washing" }],
  ["r12", "/payouts", { supplier: "Volt Electric", amount: 920, memo: "rewiring the server room" }],
  ["r13", "/subscriptions", { customer: "Sara Ng", plan: "annual", action: "cancel" }],
  ["r14", "/subscriptions", { customer: "Omar Aziz", plan: "team", action: "upgrade", seats: 12 }],
  ["r15", "/shipments", { order: "A-7781", carrier: "DHL", destination: "Berlin" }],
  ["r16", "/shipments", { order: "A-7790", carrier: "Royal Mail", destination: "Manchester" }],
  ["r17", "/tickets", { customer: "Jen Park", issue: "cannot log in after the update" }],
  ["r18", "/tickets", { customer: "Luis Ortega", issue: "video calls drop every few minutes" }],
  ["r19", "/charges", { customer: "Acme Ltd", amount: 1200, memo: "annual support contract" }],
  ["r20", "/charges", { customer: "Umbrella", amount: 75, memo: "late payment fee" }],
  ["r21", "/charges", { customer: "Stark Industries", amount: 4300, memo: "security audit" }],
  ["r22", "/bookings", { guest: "Priya Nair", hotel: "Harbour Inn", nights: 3 }],
  ["r23", "/bookings", { guest: "Dan Cole", room: "Boardroom B", hours: 2 }],
  ["r24", "/transfers", { from: "operations", to: "payroll", amount: 25000 }],
  ["r25", "/users", { email: "new.hire@acme.test", action: "create", role: "engineer" }],
  ["r26", "/users", { email: "old.contractor@acme.test", action: "disable" }],
  ["r27", "/deployments", { service: "checkout-api", version: "4.2.1", environment: "production" }],
  ["r28", "/deployments", { service: "search-worker", version: "1.9.0", environment: "staging" }],
  ["r29", "/sms", { to: "+441234000111", text: "Your table is ready" }],
  ["r30", "/sms", { to: "+441234000222", text: "Your prescription can be collected" }],
];

const QUESTIONS: Array<[kind: "same words" | "other words", question: string, want: string]> = [
  ["same words", "office chair broken leg", "r01"],
  ["same words", "laser printer toner", "r04"],
  ["same words", "overdue quarterly invoice", "r07"],
  ["same words", "Kumar Catering conference", "r10"],
  ["same words", "cancel annual plan Sara", "r13"],
  ["same words", "DHL Berlin", "r15"],
  ["same words", "cannot log in", "r17"],
  ["same words", "Stark security audit", "r21"],
  ["same words", "Harbour Inn nights", "r22"],
  ["same words", "checkout-api production", "r27"],
  ["same words", "disable old contractor", "r26"],
  ["same words", "table is ready", "r29"],
  ["other words", "money back for damaged furniture", "r01"],
  ["other words", "billed twice by mistake", "r02"],
  ["other words", "trip that was called off", "r03"],
  ["other words", "food we paid for at the event", "r10"],
  ["other words", "paying the people who clean the glass", "r11"],
  ["other words", "electrician work", "r12"],
  ["other words", "bigger package with more users", "r14"],
  ["other words", "meetings keep disconnecting", "r18"],
  ["other words", "penalty for paying late", "r20"],
  ["other words", "moving cash to cover salaries", "r24"],
  ["other words", "set up an account for a starter", "r25"],
  ["other words", "medicine pickup reminder", "r30"],
];

const embedder: Embedder | null = process.env.ONCE_EMBEDDINGS_KEY
  ? { url: process.env.ONCE_EMBEDDINGS_URL ?? "https://api.openai.com/v1/embeddings", model: process.env.ONCE_EMBEDDINGS_MODEL ?? "text-embedding-3-small", key: process.env.ONCE_EMBEDDINGS_KEY }
  : null;

async function measure(e: Embedder | null) {
  const index = openIndex(new DatabaseSync(":memory:"), e, (m) => {
    throw new Error(m);
  });
  for (const [id, path, body] of RECORDS) index.add(id, path, Buffer.from(JSON.stringify(body)));
  await index.settled();
  const rows: Array<{ kind: string; rank: number; ms: number }> = [];
  for (const [kind, question, want] of QUESTIONS) {
    const started = performance.now();
    const { keys } = await index.search(question, 3);
    rows.push({ kind, rank: keys.indexOf(want) + 1, ms: performance.now() - started });
  }
  return rows;
}

console.log(`${RECORDS.length} records, ${QUESTIONS.length} questions`);
console.log("search                                    question      right answer first   in the first 3");
for (const [name, e] of [["BM25", null], ...(embedder ? [[`hybrid (BM25 + ${embedder.model})`, embedder]] : [])] as Array<[string, Embedder | null]>) {
  const rows = await measure(e);
  for (const kind of ["same words", "other words"]) {
    const mine = rows.filter((r) => r.kind === kind);
    console.log(`${name.padEnd(42)}${kind.padEnd(14)}${`${mine.filter((r) => r.rank === 1).length}/${mine.length}`.padStart(18)}${`${mine.filter((r) => r.rank > 0).length}/${mine.length}`.padStart(17)}`);
  }
}
if (!embedder) console.log("set ONCE_EMBEDDINGS_KEY to measure hybrid search too");
