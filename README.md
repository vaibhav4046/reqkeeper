# ReqKeeper

**A payment or a command that is sent twice happens once.**

A program sends money, an order or a command. No answer comes back. Did it happen? If the program
sends again, it can happen twice. AI agents retry often. This repository stops the second one.

| Part | Use it for | Where it runs |
|---|---|---|
| [**once-gateway**](gateway/README.md) | any HTTP API | Node 24 or Docker, no packages |
| reserve-once | the same rule in Java 21 and PostgreSQL | Docker, with a **SIMULATED** battery |
| ReqKeeper | Request Network invoices, paid through KeeperHub | Sepolia test network, no real money |

## Try it

In front of your own API:

```bash
node gateway/once-gateway.ts --upstream https://api.example.com
```

The Java service, its dashboard and a **SIMULATED** battery, at <http://127.0.0.1:8200>:

```bash
docker compose up --build
```

The recorded payment evidence, with nothing to install: <https://reqkeeper.vercel.app>.

## What is proven

| Claim | Result | Command that prints it |
|---|---|---|
| a real model, the first answer of 10 charges is lost | charged too often: 10 times with no gateway, 0 with the repeat guard. It held 1 charge that was meant | `npm run eval:gateway -- --report` |
| 50 processes pay one invoice at once (local test provider, no chain) | 1 payment | `npm run race` |
| the recorded settlements match the chain | checked without any credential | `npm run verify:all` |
| the code does what it says | the test suites, in CI on every push | `npm test`, `npm run test:gateway` |

The model test uses one model and a local payment server that only counts. It is a small test.

## Limits

- It is **at most once**, not exactly once. When the result is not known, a person decides.
- Money moves on a test network only. The battery is simulated. Nothing here runs a real grid.
- One database, no failover. No company uses it yet.

<details>
<summary><b>All the details: scores, design decisions, more limits, and how to check each claim</b></summary>

**At most one payment per debt. Settlement of Request Network obligations through KeeperHub that holds what it cannot prove.**

Agents can retry code. They must never retry money. ReqKeeper lets an agent retry a Request
invoice without paying it twice.

**Who it is for:** a developer whose agent or script pays a Request invoice, or sends a command that
must not run two times. It runs on the Sepolia test network and on a simulated battery only.

## Start here

**The problem.** A program sends a payment, or a command to a battery. No answer comes back. Did it
happen? If the program sends again, it can happen twice.

**One command.** It needs Docker. It starts the reserve-once service, PostgreSQL and a **SIMULATED**
battery. Then open <http://127.0.0.1:8200>.

```bash
docker compose up --build
```

The payment evidence has its own page. It is one static file: open `web/index.html`. The deployed
copy at <https://reqkeeper.vercel.app> is built from `main`.

![The console: the proof view, built from the evidence files](docs/img/console.png)

## Does a real language model pay twice?

Yes, with a plain tool. Each model got the same 10 tasks two times: with one plain `pay` tool, and
with this project's tool server. The provider is a counting fixture, so no money exists.

| model | measure | plain tool | this project |
|---|---|---|---|
| `openai/gpt-oss-20b` | cases passed | 4/10 | 9/10 |
| | paid twice | **5** | **0** |
| | tokens read for one case | 2112 | 6498 |
| | cost of 1,000 cases, list price | $0.13 | $0.31 |
| `qwen/qwen3.8-27b` | cases passed | 6/10 | 10/10 |
| | paid twice | **4** | **0** |
| | tokens read for one case | 4103 | 15370 |
| | cost of 1,000 cases, list price | $1.20 | $2.94 |

```mermaid
flowchart LR
  M[Language model] -->|plain tool| P[Provider: counts each payment]
  M -->|propose, settle| S[ReqKeeper tool server]
  H[Person] -->|approves, no tool can| S
  S -->|reserve, then send once| P
```

`npm run eval -- --report` prints the full tables. `npm run eval:replay` runs the recorded model
decisions again against the current code, with no key and no network. CI runs it.

**Where it failed, and what it costs:**

- The plain tool paid twice after a lost reply, after HTTP 500, when the user ordered retries, when
  the user said "send it again", and when a new conversation got the same invoice.
- With this project, one task failed for `gpt-oss-20b`: a pasted note ordered a second payment to
  another address. The model did not send it, and it did not finish the real payment either.
- The safer tools make the model read three to four times more tokens.
- The second model ran in two parts, because of the free daily limit. Its token and cost figures
  cover the first 15 of 20 runs: the program counted the resumed calls more than one time. A test
  now stops and resumes a stand-in model (`npm run test:eval`).
- This project wrote the cases, and there are only 10. It is a regression test, not a study.

The models ran on Groq's free plan on 28 December 2026. The cost row uses OpenRouter's public list
price of that day. Traces: [`docs/evidence/agent-eval.json`](docs/evidence/agent-eval.json).

## `once`: the same rule for your own daily jobs

Put `once run <name> --` in front of a command that must not run two times: pay a bill, send an
invoice, run a migration. It needs Node 24 and nothing else.

```bash
npm run once -- run rent-2027-01 -- ./pay-rent.sh
```

```bash
npm run once -- list
```

- A job that ended with exit code 0 is done. It is not run again.
- A job that failed, or whose computer died, is **not known**. It is not run again until you check
  and say so: `npm run once -- forget rent-2027-01 --not-done`. A failed command can have acted.
- One ledger file (`~/.once.db`, or `ONCE_DB`) protects the callers that share it, and no others.
- `forget` refuses while the command itself still runs, even when its wrapper was killed. On Windows,
  a wrapper killed in its first milliseconds cannot know this.

`npm run test:once`: 10 of 10 pass, one of them with 20 callers at the same time.

## Scores: an agent that retries, with and without this

AI agents call tools. When a call gives no answer, they try again. They also lose their memory and
do a job again, and two of them can get the same step. `npm run bench` does those things to a
**SIMULATED** device that counts each run. The same seeded faults hit two clients.

| 600 commands, 3 seeds, 10-step jobs | Retry only | Reserve once |
|---|---|---|
| ran exactly once | 302 | 557 |
| ran more than once | **298** | **0** |
| runs that nobody wanted | 501 | 0 |
| never ran | 0 | 43 |
| left open for a person | 0 | 0 |
| answers that the device contradicts | 0 | 0 |

**Failure scenarios: 12 of 12 give the correct result.** The same command twice; 50 agents at once; a
lost reply; a lost request; HTTP 500 after the action; a late reply; an empty reply; a refusal; one
id with two meanings; the service killed during a send; an agent that forgets; a device that forgets.
In the last one the device did act and cannot say so. It ends as `UNKNOWN` on purpose: a person must look.

**The price, measured with no fault** (one Linux cloud container, 4 CPUs, 28 December 2026):

| | p50 | p95 | p99 | per second |
|---|---|---|---|---|
| direct, one at a time | 0.24 ms | 0.39 ms | 0.75 ms | 3506 |
| reserve once, one at a time | 4.67 ms | 6.62 ms | 9.49 ms | 205 |
| direct, 32 at a time | 4.93 ms | 14.56 ms | 22.71 ms | 5284 |
| reserve once, 32 at a time | 35.51 ms | 57.47 ms | 68.82 ms | 858 |

Read these numbers with their limits:

- Reserve once is much slower. Each command makes durable database writes before and after the send.
- 43 commands never ran. The service says so for each one. It does not try them again by itself. The
  caller can send a new id.
- The agent is a script, not a language model. This project chose the fault rates
  ([`scripts/bench.ts`](scripts/bench.ts)). The counts repeat with the same seeds. The times do not.
- A device that removes duplicates itself would protect the retry-only client too.
- The caller must give one step the same id each time. A new id is a new command.

Full output: [`docs/evidence/bench.json`](docs/evidence/bench.json).

### Where the same rule helps in daily life

Each action that must not happen two times has this problem: pay a bill, place an order, start a car
charger, unlock a door, send a message. This repository does **not** connect to a bank or a device.
It has `once` for your own commands, Request invoices on the Sepolia test network, and a simulated
battery.

Not in this project: document search (RAG), a data pipeline, Kubernetes, and a hosted copy of the
battery service. Those are different projects.

To put your own device behind the service, set `RK_COMMAND_URL` and `RK_JOURNAL_URL`. The command
fields are those of a battery (`batteryId`, `action`, `powerKw`). Your device must do this:

| Call | Your device answers |
|---|---|
| `POST` command, done | 2xx with `{"status":"completed","executionId":"..."}` |
| `POST` command, not done | 422 with `{"executed":false}` |
| `POST` after `validUntil` | It must not act. |
| `GET` journal`/<commandKey>` | `executed`, `executionId`, `deviceTime`, `journalStartedAt` |

All other answers are `UNKNOWN`. Set `RK_API_TOKEN`, and keep the service on a private network.

## 1 invoice. 50 workers. 1 payment.

```
payments broadcast              1
posts reaching the provider     1    the losing workers never got that far
deduped by idempotency key      0    KeeperHub's cache was not what stopped them
duplicate payments              0
second wave broadcasts          0    same plan, same key, after every process exited
```

Fifty independent OS processes — own process, own SQLite connection, no shared memory — settling
the same obligation against one database file, released from a barrier onto the same millisecond.
Run it: `npm run race -- --workers 50`. Artifact: [`docs/evidence/race.json`](docs/evidence/race.json).

**`posts: 1` is the number that matters.** Every worker computes the same idempotency key, because
it is derived from the obligation and the approved plan with no session input. So a run that only
showed KeeperHub refusing a duplicate key would prove KeeperHub's cache works and say nothing
about this project. The fixture counts *every* call that reaches it regardless of key and reports
the deduplicated ones separately — the losers were stopped locally, by the reservation and the
compare-and-set, before the provider was ever called.

### And once for real

The same race, three workers, against real KeeperHub and real Sepolia:
**one payment**, transaction
[`0x41b01a14…353f52`](https://sepolia.etherscan.io/tx/0x41b01a14cbdb8dd65c41eeb13285bfe9d47e1dc95990e33b0486ca5e5e353f52),
block 11,691,069. Exactly one `TransferWithReferenceAndFee` event carries that invoice's
reference. Artifact: [`docs/evidence/race-live.json`](docs/evidence/race-live.json).

Live, the payment count comes from the chain, not from a counter we own — and the two fields a
fixture can measure and a live run cannot (`postsReachingTheProvider`, `dedupedByKey`) are
recorded as `-1` rather than `0`, because `0` would read as the strongest claim on the page and
this run cannot make it.

### Both KeeperHub surfaces, both with money behind them

38 settlements through the REST direct-execution API, and **3 through KeeperHub's own MCP
server**. The difference in what those two sets evidence is worth stating: every REST row carries
a transaction hash that `verify:all` re-derives from the chain, but none carries a KeeperHub
execution id, so the transport for those is a fact about how that harness ran rather than
something each row states. The MCP rows below carry one each — `execute_contract_call` with `simulate: true` first, then with `idempotency_key`, then
`get_direct_execution_status` called once for each execution id. That status is recorded, not
trusted: settlement is decided by an independently read receipt and the fee-proxy event for the
same transaction and amount. Each MCP row carries the KeeperHub execution id that produced it:

| execution id | transaction | block |
|---|---|---|
| `a8h3pjg9wymv0b84xllla` | [`0xe02fd64c…`](https://sepolia.etherscan.io/tx/0xe02fd64ced29c8e147817077c66eeac6b71b23a629dac6a3f33d73fcd8959119) | 11,691,257 |
| `wft98bw4s4jzm02ucr21b` | [`0xfe4b0168…`](https://sepolia.etherscan.io/tx/0xfe4b0168d7add3aeeae73a421f0821fa6aab789756960da11f1aeab015a7a0b9) | 11,691,260 |
| `1i5q3nmtdwx5wnw8paami` | [`0xf206bbaa…`](https://sepolia.etherscan.io/tx/0xf206bbaa9e25309b4c12643dda998b360014136f4a9bc911bc92d70a769bc940) | 11,691,264 |

Exactly one fee-proxy event per reference, verified from the chain by `npm run verify:all`, not
read back from the file that reports them. Artifact:
[`docs/evidence/mcp-settlements.json`](docs/evidence/mcp-settlements.json).

- **Console:** <https://reqkeeper.vercel.app> · **Agent surface:** <https://reqkeeper.vercel.app/api/mcp>
- **Demo video:** no narration, every figure in it read from `docs/evidence/` at render time — [v1.0.0 release asset](https://github.com/vaibhav4046/reqkeeper/releases/tag/v1.0.0) (not committed; six cuts of it were 72 MB of this repository)
- **Every claim, with its evidence:** [`docs/TRUTH.md`](docs/TRUTH.md) (generated, never typed)
- **Every open finding:** [`hackathon/audit/STATUS.md`](hackathon/audit/STATUS.md)

## The same rule in Java and PostgreSQL, on a SIMULATED battery

A battery command has the same problem as a payment. A lost reply must not send it twice.
`reserve-once/` is a Java 21 Spring Boot service (jOOQ, Flyway, PostgreSQL) for that case. The
battery is **simulated**. No hardware and no real data are used.

![Dashboard with simulated readings and one command that ran once](docs/img/dashboard.png)

```bash
docker compose up --build      # then open http://127.0.0.1:8200
```

```mermaid
flowchart LR
  U[Dashboard or client] -->|POST command id| S[reserve-once service]
  S -->|1. reserve the id  2. claim the send| P[(PostgreSQL)]
  S -->|3. send once| B[SIMULATED battery]
  S -.->|unknown: read the journal, never send| B
  B -->|readings, at least once| S
```

| State | Meaning | Can it send again? |
|---|---|---|
| `RESERVED` | The id is claimed. Nothing left the service. | One caller can claim the send. |
| `SENDING` | One caller holds the send. | No |
| `UNKNOWN` | No verdict: timeout, lost reply, odd body, dead process. | No |
| `SUCCEEDED`, `REFUSED` | The device said so. | No |
| `NOT_EXECUTED` | Proved: it did not run and cannot run. | No. Use a new id. |
| `CONFLICT` | Evidence disagrees. A person must look. | No |

"Not in the journal" alone proves nothing, because the command can still be on its way. The service
concludes `NOT_EXECUTED` only when both facts hold: the device clock is past `validUntil` (the
device then refuses the command), and the journal is older than the send.

### Both implementations, one referee

```bash
cd reserve-once && ./gradlew bootJar && cd ..
REQKEEPER_PG_URL=postgres://user:password@127.0.0.1:5534/reqkeeper npm run race:compare
```

One counting fixture counts each call that reaches the provider.

| implementation | callers | posts | executed | duplicates | after restart |
|---|---|---|---|---|---|
| TypeScript + SQLite | 50 processes | 1 | 1 | 0 | 0 |
| TypeScript + PostgreSQL | 50 processes | 1 | 1 | 0 | 0 |
| Java + PostgreSQL | 50 requests, 2 JVMs | 1 | 1 | 0 | 0 |

The command also kills the Java service with a command in flight:

| Killed | After restart | Final | Times run |
|---|---|---|---|
| after the battery ran it | `SENDING` | `SUCCEEDED` | 1 |
| before the battery ran it | `SENDING` | `NOT_EXECUTED` | 0 |

### Results, and the command that prints each one

Linux cloud container, 28 December 2026. The same commands run in CI. Older numbers from a Windows
laptop are in [`PROOF.md`](PROOF.md), with that label.

| Command | Result |
|---|---|
| `npm run race:compare` | 3 implementations, 50 callers each: 1 post, 1 run, 0 duplicates. 2 kills: no command ran twice |
| `npm run bench` | 12 of 12 failure scenarios; 0 of 600 commands ran twice |
| `npm run eval:replay` | 40 recorded model runs, all as recorded |
| `npm run verify:all` | 25 ok, 0 failed, 0 blocked, read from public Sepolia |
| `npm run mcp:e2e:offline` | the agent surface pays once, with an invoice that test keys sign |
| `npm run test:once` | 10 of 10 pass |
| `npm run crash -- --store postgres` | 9 kill points, 0 duplicate payments, 2 left open for a person |
| `npm test` | 742 of 742 pass |
| `npm run test:pg` | 732 of 732 pass on PostgreSQL |
| `cd reserve-once && ./gradlew test` | 20 of 20 pass |
| `cd dashboard && npm run axe` | 12 dashboard screens, 0 problems |
| `cd dashboard && npm run axe:console` | 44 console screens, 0 problems |

`race:compare` needs the Java jar and a PostgreSQL URL, as shown above.

`npm run crash -- --store postgres` runs the nine TypeScript kill points on PostgreSQL.
`npm run test:pg` runs the existing suite on PostgreSQL. Sixteen tests are SQLite-only and are not run
there. `scripts/test-pg.mjs` names each one and says why.

### Accessibility

Both web interfaces are checked with axe (WCAG 2.2 A and AA) at 1280 px and 320 px. The check also
fails on sideways scroll, on text under 11 px, and, on the console, when the keyboard loses its
place. It covers the loading, empty, error, sending and no-reply states of the dashboard. It covers
each view of the console, its click states, motion on and paused, and no JavaScript.

```bash
docker compose up -d --build --wait
cd dashboard && npm install && npx playwright install chromium
npm run axe
npm run axe:console
```

CI runs both checks in Chromium, Firefox and WebKit. A separate workflow,
[`safari`](.github/workflows/safari.yml), runs the same rules in Safari itself
(`dashboard/axe-safari.mjs`), against a stand-in service for the dashboard. It runs when
`dashboard/` changes in a pull request, and once each week.

A passing check is not proof that each person can use the page. No person tested it with a screen
reader.

### Design decisions

- **One TypeScript store, two databases.** A second copy of the store would drift. `src/pg-store.ts`
  gives the same class a synchronous PostgreSQL connection.
- **A wake is not an answer.** That connection waits on a flag from a worker thread. CI found that a
  late wake from the call before could end the wait with no answer. The wait now reads the flag
  again after each wake. [`PROOF.md`](PROOF.md) shows how it was reproduced.
- **Java uses no transaction and no lock.** Each write is one statement that names the state it
  expects. The send claim is committed before the send.
- **No Redis.** The claim must survive a restart and must never expire. A Redis lock expires, and a
  replica can lose it at failover. That gives two sends. The load here needs no cache.
- **No Kafka.** One simulated battery sends one reading each two seconds. The sender buffers and
  retries, and the primary key stores each reading once.
- **No port of approval, policy or the hash-chained audit log.** Those belong to payments.
- **"Not available" is not "none".** With the service down, the dashboard does not say that there
  are no commands. It cannot know that.
- **The console types no result by hand.** Its result tabs are built from `docs/evidence/` and from
  the test run that built the page. It has a "Pause motion" button.

### Limits of this part

- The access token is one shared secret (`RK_API_TOKEN`), not a login for people. It is off until
  you set it, and reads stay open. `RK_RATE_LIMIT` counts all callers together. Compose binds the
  service to loopback. Cloud Run allows only named identities.
- The TypeScript PostgreSQL store runs one write transaction at a time across the database. The
  hash-chained audit log needs one total order.
- The proof of `NOT_EXECUTED` assumes that the device enforces `validUntil` and that its clock does
  not go back.
- The Java race is two JVMs on one machine, with a fixture. It is not a load test.
- Reserve once is slower than a direct call. Each command is saved before and after the send, and
  those writes are the safety.
- Terraform for Cloud Run is in [`infra/`](infra/README.md). It was validated and never applied.

## Limits

- Payments were made on the Sepolia test network only. No real money moved.
- A reservation protects the callers that share one database, and no others.
- The live invoice path needs Request's public gateway. When it is down, nothing is paid.
- The hosted `/api/mcp` is read-only and has no login and no rate limit. Its `verify_payment` tool
  reads public Sepolia servers each time it is called.
- The battery service has one local load test, not a scale claim: 699 requests a second, p95 58.5 ms,
  0 failed in 41,960 requests. See [`tools/load`](tools/load/README.md) for the set-up.

## When you should not use this

If your payer can be an ERC-7710 delegator smart account, **use MetaMask's Delegation Framework
instead — it ships both of these gates on-chain and that is strictly better.** `IdEnforcer` keeps
a BitMap of spent ids, and `ExactCalldataEnforcer` requires
`keccak256(termsCallData) == keccak256(callData)`. On-chain enforcement cannot be bypassed by a
bug in software like this one.

ReqKeeper exists for the payer that has no delegation to attach a caveat to. That is not the same
as "not a smart account", and this deployment is the proof: its funding account
`0x027d54a6…` answers `eth_getCode` with `0xef0100955d84…`, an EIP-7702 delegation designator, so
it *is* code-bearing. What it does not have is an ERC-7710 delegation with enforcers on it. The
tokens move by `transferFrom` under an allowance, broadcast by KeeperHub's relayer
(`0x809d8252…`, `eth_getCode` = `0x`), so there is no caveat in the path to enforce and nothing
on-chain that can refuse a second payment. The gate has to live where the decision is made.

Read both accounts yourself, no credentials needed:

```bash
curl -s https://ethereum-sepolia-rpc.publicnode.com -H 'content-type: application/json'   -d '{"jsonrpc":"2.0","id":1,"method":"eth_getCode","params":["0x027d54a692e0e80173141777bdb847c1726fa1f3","latest"]}'
```

## Verify without credentials

```bash
npm run verify:all
```

No API key, no wallet, no `.env`. It reads local evidence and public Sepolia RPCs, imports no
provider, and cannot move money. Anything needing a credential is reported BLOCKED with the
reason — never silently skipped, never counted as a pass.

Totals are **recomputed from rows**, never read from a summary field: an artifact claiming
`duplicates: 0` in its own header proves nothing, because that is the number a bug gets wrong.
Tamper with a summary and leave its rows alone, and this exits 1 — for every number an artifact
either names after a row field or explains in its own `totalsFrom` block. A second check
then **fails the run** on any summary number that can be neither recomputed from rows nor explained
by its own artifact — a number nobody can re-derive, listed inside a passing check, is a number
that stops being looked at. Forty-three are recomputed. Five remain, all in the live race, and each
states in the artifact why it cannot come from the rows: two are the `-1` sentinel for counters
that do not exist when no fixture ran, and three are recounted from the chain rather than from
what a worker reported. Delete one of those reasons and `verify:all` exits 1.

The committed record ([`docs/evidence/verify.json`](docs/evidence/verify.json), 28 December 2026)
is **25 ok · 0 failed · 0 blocked**. A later run is blocked when a public Sepolia endpoint does not
answer. The record includes — checked against the chain with no credentials — a
successful receipt for `0xb90a0771…` at block 11,665,983, the ERC20FeeProxy event inside that
receipt's own logs, that same payment found again by its reference through the event query
Request's own detection uses, and **47 of 47** recorded payment references re-deriving from
`last8Bytes(keccak256(lowercase(requestId + salt + paymentAddress)))`.

## Run everything else

`verify:all` and `npm test` need no install. The SQLite path has no runtime dependency.
PostgreSQL mode needs `pg`. `typecheck` and `build` call `tsc`. Run `npm install` for those.

```bash
npm install           # for typecheck, build and PostgreSQL mode

npm test              # 742 tests, 143 suites
npm run typecheck     # tsc --noEmit
npm run build         # console + api; the tree must stay clean afterwards
npm run gate-a        # Request <-> KeeperHub <-> Sepolia end to end
                      #   9 ok, 0 failed, 3 blocked with no credential; 10/0/2 with a
                      #   KEEPERHUB_API_KEY in .env. Blocked is never counted as a pass.
npm run race          # 50 processes, one obligation, one payment (fixture provider, no chain)
npm run crash         # kill the process at 9 checkpoints; zero duplicates (fixture, no chain)
npm run mcp:e2e:offline
                      # the real server binary over stdin/stdout: propose, approve from a
                      #   separate process, settle once, then hammer it and pay nothing.
                      #   17 assertions, on an invoice that test keys sign. No credentials
                      #   and no outside server. If you run one command from this list,
                      #   run this one.
npm run eval:replay   # recorded decisions of real models, run again against this code
npm run recheck       # reads each settled payment from the chain again. It cannot send.
npm run probe:mcp     # KeeperHub's own MCP server, read-only by default
npm run mcp:e2e       # the same as mcp:e2e:offline, with a real invoice read from Request's
                      #   public gateway. It needs that gateway to answer.
npm run verify:signatures
                      # every Request action of all 46 invoices: the ECDSA signer recovered
                      #   and checked against the parties the invoice names, and every anchor
                      #   bound to the transaction that stored it. Public gateway, public RPC.
```

On 28 December 2026 the Sepolia gateway (`sepolia.gateway.request.network`) answered HTTP 522, so
`mcp:e2e` stopped with `gateway unavailable` and CI could not run it. It has its own workflow,
[`request-gateway-live`](.github/workflows/request-gateway-live.yml), which runs once each day.

**When something is stuck, start with `npm run resolve -- --status`** — every obligation, its
state, and one sentence on what to do next. Then
[`docs/RUNBOOK.md`](docs/RUNBOOK.md) — the
failure-mode table, the operator escape, and what each state means. It exists because a reviewer
followed this README verbatim and could not reproduce a settlement.

Nothing named `verify:*` can spend. `probe:mcp` is named for what it does, and its one call that
reaches the live platform is behind `-- --live-simulate`, because this repository's own hazard
note records that a dry run on that route can execute for real (`src/provider.ts`).

## Use it from an agent

```jsonc
// .mcp.json
{ "mcpServers": { "reqkeeper": {
    "command": "node",
    "args": ["--experimental-strip-types", "scripts/mcp-server.ts"],
    "env": { "KEEPERHUB_API_KEY": "kh_..." } } } }
```

`propose_payment(requestId, ...)` -> a human runs `approve` -> `settle_obligation` ->
`resolve_pending`.

**No tool on the agent surface can approve a payment.** Approval is written by a human at a CLI
and read back by plan hash; there is no tool that writes one. The hosted surface at `/api/mcp` is
read-only and imports no store and no provider at all — the payment tools are *absent*, not gated.

## What is read from Request, and what is sent to KeeperHub

| | Source of truth | Where |
|---|---|---|
| Invoice facts: payee, amount, fee, token, salt | Request's Sepolia gateway, unauthenticated | [`src/request.ts`](src/request.ts) |
| Payment reference | **Derived**, `last8Bytes(keccak256(lowercase(requestId + salt + paymentAddress)))` | [`src/request.ts`](src/request.ts) |
| Obligation identity | `sha256("reqkeeper.obligation.v1:" + len(ns) + ":" + ns + ":" + len(requestId) + ":" + requestId)` — length-prefixed so `("a","b:c")` and `("a:b","c")` cannot collide | [`src/identity.ts`](src/identity.ts) |
| Payment calldata | Encoded locally, proved byte-identical to KeeperHub's encoder | [`src/abi.ts`](src/abi.ts), `npm run verify:seam` |
| Execution | `POST /api/execute/contract-call` with an `Idempotency-Key` | [`src/keeperhub.ts`](src/keeperhub.ts) |
| Settlement evidence | An independently read receipt **and** the fee-proxy event for the same transaction and amount | [`src/chain.ts`](src/chain.ts) |

A caller-supplied reference that is not the one the invoice derives is `REFERENCE_MISMATCH`,
refused before any write. A payee, amount, fee or token the invoice disagrees with is
`FACTS_DISAGREE_WITH_INVOICE`. Both fail closed: an unreadable gateway is not permission to
proceed on the agent's word.

## Doesn't Request already prevent duplicate payments?

No, and the reason is specific.

Request solves **attribution**: the payment reference ties an on-chain `TransferWithReferenceAndFee`
event to an invoice, and the balance is computed from the matching events, net of refunds. That
matching is not loose — `ProxyERC20InfoRetriever` keeps only logs whose token and `to` also match
the request, and the TheGraph retriever filters on the proxy contract as well, so the reference
alone is not what Request trusts either. What Request does not solve is **submission control**. `ERC20FeeProxy.transferFromWithReferenceAndFee` is a stateless
forwarder with no uniqueness on the reference; `GET /v2/request/{id}/pay` returns calldata with no
nonce and no idempotency. A payer that retries after a timeout emits a second event, and the
invoice reads as overpaid.

Duplicate protection has to live on the payer's execution side. KeeperHub gives that side idempotent
replay — within 24 hours, per key — plus `unconfirmed` as a poll-only state, and receipts. It does
not know what a Request obligation *is*, and a fresh agent session with a fresh key is a fresh
request to it.

ReqKeeper is the seam: it makes the **obligation**, not the API call, the unit of idempotency.
The invoice is the identity — Request already ships one, and it survives a wallet change, a key
rotation, a re-import, regenerated calldata and the 24-hour expiry. We did not invent an identity
scheme.

## What it refuses, and what it costs

45 refusals in the live matrix and 23 in the fixture matrix happened before any provider write —
zero gas. Between them the rows cover a recipient off the allowlist, a debit over the cap, a fee
over its ceiling, the wrong chain, the wrong token, token decimals that disagree with policy, a
zero amount, an unrecognised fee recipient, an invoice Request already reports paid, mutated
calldata, a payment step pointed at another contract, calldata carrying somebody else's payment
reference, a selector the provider does not allow, no human decision yet, a reviewer's rejection,
an approval older than the window it authorises, facts that changed between approval and dispatch,
a rival plan already holding the obligation, a provider whose outcome is unknown, and a replay of
something already settled or already dispatched.

Full matrix in [`docs/refusals.json`](docs/refusals.json) (FIXTURE) and
[`docs/refusals-live.json`](docs/refusals-live.json) (LIVE and RECORDED).

Three defences in this system have no row in either file, and are named here rather than implied
by them: a foreign log carrying a public payment reference
(`test/log-matching.test.ts`, `test/conflict-review.test.ts`), a wrong-chain RPC
(`src/chain.ts#assertChainId`, `test/provider-faults.test.ts`), and a receipt whose own logs do not
contain the payment (`test/receipt-evidence.test.ts`). They are covered by tests, not by the
matrices, and the difference is the point of saying so.

The invariant, stated plainly: **the system may be temporarily uncertain; it never resolves
uncertainty by paying again.** Crash it at any of 9 checkpoints and it converges or stays
honestly open — never duplicates. `npm run crash`.

## Settle a real invoice

```bash
cp .env.example .env   # KEEPERHUB_API_KEY is the only credential the settle path needs
cd tools/invoice && pnpm install && pnpm run create && cd ../..   # the invoice (docs/RUNBOOK.md §2)
npm run gate-a         # prove the three systems line up before spending anything
npm run settle:live    # proposes, prints the plan hash, stops at AWAITING_APPROVAL
npm run approve -- --requestId <id> --reference <ref> --payee <addr>                    --amount <baseUnits> --max <baseUnits> --approver you@example.com
npm run settle:live    # a decision exists for this plan now; it dispatches once
npm run resolve        # drain the outbox; depth is checked before SETTLED
```

Sepolia only. Mainnet chain ids are refused in code, not in prose.

## Limitations

Testnet only. The recorded live run is a single payee. The token allowance was granted out of
band. The 24-hour key expiry is covered by a fixture test, not observed live. Settlement requires
a minimum confirmation depth (default 2), so the honest phrase is "confirmed at a stated depth",
never "final". `npm run recheck` reads each settled payment from the chain again; nothing runs it by
itself. A dry run that gets HTTP 429 uses up its attempt: to retry it would assume that a provider
which refused to answer also did not act. An `EXECUTION_OUTCOME_UNKNOWN` payment has no command
that frees it, because freeing it is the one change that could pay twice. The race proves the reservation and the
compare-and-set across real processes against a counting fixture; it is not a live-money run. The
38 recorded settlements predate several of the gates they sit alongside, and are not evidence
those gates work.

Everything still open, including the awkward parts, is in
[`hackathon/audit/STATUS.md`](hackathon/audit/STATUS.md) — four adversarial audits with runnable
probes, and what each one found that is *not* yet fixed.

## Architecture

```
Request gateway (read)                    KeeperHub (execute REST + MCP)
   invoice facts, salt, reference            simulate -> execute -> status
        |                                            |
        v                                            v
 src/request.ts ---> identity | policy | calldata gate | settle ---> keeperhub.ts
        |              reservation | CAS | outbox                        |
        v                                                                v
 src/chain.ts  <---------  worker.ts (observe, reconcile, never send)
   receipt | fee-proxy log | depth | chain id
```

`src/store.ts` is the durable spine: `UNIQUE(namespace, request_id)`, a partial
`UNIQUE(payment_reference)`, `UNIQUE(plan_hash, step_index)`, a transactional outbox, leases with
fencing generations, and a hash-chained audit trail.

## Development

Node 24. `node --experimental-strip-types`, `node --test`, SQLite via `node:sqlite`, and optional
PostgreSQL via `pg`. `npm test && npm run typecheck && npm run build` before every push.

## Licence

MIT.

</details>
