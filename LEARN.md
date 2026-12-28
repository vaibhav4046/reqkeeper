# Learn: reserve once, send once

Each part has two explanations. The first is for an engineer. The second is for a five-year-old.
The battery is simulated everywhere.

## 1. The problem

**Engineer.** A send has three results: success, failure, and no answer. "No answer" is the hard
one. The action can have happened. A retry can do it twice. So the system records its intent
before it sends, and it never turns "no answer" into "send again".

**Five.** You post a letter with money in it. You do not know if it arrived. You do not post more
money. You ask first.

## 2. Reserve the id

**Engineer.** The command id gives one primary key: a hash with a length before each part. So
`("a", "b:c")` and `("a:b", "c")` cannot collide. A second insert changes nothing. A fingerprint of
battery, action and power rejects the same id with a different command (HTTP 409). The TypeScript
code does the same with the obligation id and the plan hash.

**Five.** Each job gets one ticket with a number. You cannot get a second ticket for the same job.

## 3. Claim the send

**Engineer.** `UPDATE ... SET state = 'SENDING' WHERE key = ? AND state = 'RESERVED'`. PostgreSQL
locks the row. The second updater waits, reads the new state, and changes no row. The statement
commits before the HTTP call. A crash after it leaves `SENDING`, which nothing sends again.

**Five.** Only one child can take the ball. When it is gone, the others cannot take it.

## 4. Unknown stays unknown

**Engineer.** Only two replies are verdicts: 2xx with `completed`, and 422 with `executed: false`.
All other results are `UNKNOWN`. A resolver reads the device journal. It has no path to send.

**Five.** If you did not hear "yes" or "no", you do not guess. You look.

## 5. When is "it did not happen" true?

**Engineer.** An empty journal is not proof. The request can still be in a queue. Two facts make it
proof. The device refuses a command after `validUntil`, and its clock is past that time. The
journal started before the send. The first fact is like the used nonce in the TypeScript code. The
second is like a chain scan that reaches the invoice block.

**Five.** "I did not see the pizza" is not "the pizza will not come". After the shop closes, and if
you watched the door all day, it is.

## 6. One store, two databases

**Engineer.** The TypeScript store is synchronous. The PostgreSQL adapter runs `pg` on a worker
thread and blocks with `Atomics.wait`. A few SQL spellings change. Each write transaction takes one
advisory lock, which keeps SQLite's single-writer rule. PostgreSQL only warns on a nested `BEGIN`,
so the adapter refuses it. Without that, an inner `COMMIT` ends the outer transaction.

**Five.** Same recipe, new oven. We checked the cake with the same tests.

## 7. Readings

**Engineer.** The sender keeps a reading until the service accepts it (at least once). The primary
key `(battery_id, taken_at)` stores it once. The buffer is in memory and holds about one hour.

**Five.** You tell Mum again until she says "I heard". She writes it down only one time.

## 8. "Started" is not "ready"

**Engineer.** `docker compose up --wait` waits for a health check. A service with no health check
counts as ready when its process starts. The demo script then called a port that did not listen yet,
and each call failed. The fix is a health check that asks the service a real question.

**Five.** The shop turned its sign to "open" while the door was still locked.

## 9. "I do not know" is not "there is none"

**Engineer.** A screen with no data has four states: loading, empty, not available, and full. The
dashboard showed "No readings yet" when the service was down. Keep "empty" and "not available"
apart, and test each one by faking the reply.

**Five.** You cannot open the fridge. Do not say that the fridge is empty.

## 10. A robot checks the page, but only the screens you show it

**Engineer.** axe reads the page as it is at one moment. A hidden view, an error state or a 320 px
phone width needs its own run. axe also did not find cards that only a mouse could open: they were
plain `div`s. The script now uses the keyboard and checks where the focus goes.

**Five.** A teacher can only mark the pages that you hand in.

## 11. Built files must be built

**Engineer.** `web/index.html` is generated from `tools/web/template.html`. A commit changed the
template only. CI builds again and compares with `git diff --exit-code`, so it failed.

**Five.** You changed the recipe. You did not bake the new cake.

## 12. A benchmark needs a rival and a price

**Engineer.** "0 duplicates" means little alone. The benchmark gives the same seeded faults to a
plain retry loop and to reserve-once. It counts on the device, not in the client. It also reports
what reserve-once loses: commands that never run, and time. A fixed seed makes the fault list repeat,
so a changed count means changed code.

**Five.** Two runners, the same road, the same puddles. We count who fell, and we also say who was
slower.

## 13. Why the middle time and the slow tail

**Engineer.** p50 is the middle time. p99 is the time that 1 call in 100 exceeds. An average hides
the slow calls, and a retrying agent meets them.

**Five.** Most days the bus takes 5 minutes. One day it takes 20. Plan for that day too.

## 14. A wake is not an answer

**Engineer.** A thread that sleeps on a flag must check the flag again after it wakes, in a loop. A
notify can be late, and belong to the call before. This project had one `Atomics.wait` with no loop.
CI found it once in many runs. A short pause in the right place made it happen each time, which is
how to prove a race. Then the fix and a test.

**Five.** You wait for the pizza and the doorbell rings. Open the door and look. It can be the
neighbour.

## 15. Test the tool with a real model, against a dumb baseline

**Engineer.** A scripted test shows that the code holds. It does not show what a model does. Give a
model the same tasks with a plain tool and with your tool, and count on the server side. Record its
tool calls. Replaying them in CI catches a code change that breaks the guard, at no model cost. The
replay does not test the model: a new model needs a new recording.

**Five.** You give a child two cookie jars. One has a lid. Count the cookies after, not what the
child says.

## 16. A search window that moves with time

**Engineer.** `verify:all` searched the last 300,000 blocks. It passed when written. The chain grew,
the payments left the window, and it could never pass again. Anchor a search to the data (the oldest
block the evidence names), not to "now". Public servers also delete old history, so ask one that
keeps it, and wait when it says "slow down".

**Five.** You look only in this week's mail for last year's letter.

## 17. Protect by method, not by path

**Engineer.** A guard that checks the path `/api/commands` can be passed with `//api/commands` if the
router reads both as one. This guard refuses every request that is not a read, so no second spelling
helps. The token is compared in constant time, so the reply time does not leak it.

**Five.** Do not guard one door by its name. Check everyone who carries something in.

## 18. A dead process that still answers

**Engineer.** A process that ended but was not reaped is a zombie. `kill(pid, 0)` says it exists.
Containers without an init process keep many. Read the state in `/proc/<pid>/stat`.

**Five.** The name is still on the door, but nobody is home. Look inside.

## 19. Do not block the process that must answer you

**Engineer.** A test ran a child with `spawnSync` while the same process served the fake chain the
child reads. Neither could go on. The child said "could not read", which was right, and not "holds".

**Five.** You cannot wait silently for an answer from yourself.

## 20. A shallow copy, and a number that counts itself

**Engineer.** `{ ...record }` copies the top level only. The `usage` object inside stayed shared, so
"the total before this run" was the total the last save wrote. Each save added the running sum again.
Copy all the way down (`structuredClone`), and test a resume: compare the counter with the calls the
server really answered.

**Five.** You count your coins, put them in the jar, count the jar, and add that to the jar.

## Interview questions

1. **Why not a Redis lock?** A lock expires. A slow holder then runs beside a new holder. A replica
   can lose the key at failover. A row with a unique key does not expire.
2. **Is this exactly once?** No. It is at most once from this service, then evidence. If no evidence
   exists, the command stays `UNKNOWN` and a person decides.
3. **The process dies between the claim and the send. What happens?** The row says `SENDING`. It
   becomes `UNKNOWN`. It is never sent. After `validUntil`, the journal proves `NOT_EXECUTED`.
4. **Why does the device not remove duplicates?** A real one can. The simulated one does not, so
   the tests prove the service's part. An idempotent device is a second defence, not the first.
5. **What would you change for more load?** Remove the single advisory lock in the TypeScript
   PostgreSQL store. Read open commands in batches with `FOR UPDATE SKIP LOCKED`. Put a queue in
   front of the readings only when one database cannot take the insert rate.

## 21. When the other side is down

**Five.** You want to check that your friend answers the phone. The phone company is broken. You do
not say "my friend does not answer", and you do not say "my friend answered". You say "the phone line
is broken", and you call again tomorrow.

**Engineer.** The live end-to-end run needs Request's Sepolia gateway, which this project does not
run. On 28 December 2026 it answered HTTP 522. The run then showed failures about the server, not
about the cause. Now [`scripts/gateway-probe.ts`](scripts/gateway-probe.ts) asks the gateway first.
No answer, an error status, a late answer or a page that is not JSON stops the run with the reason
and exit code 1. The live run has its own daily workflow, so its red result has its own name and
does not hide or block the other checks.

**Why this and not another way.**

- `continue-on-error` in GitHub Actions turns a failure into a green run. That is a false pass.
- Retries inside the old job do not help when a server is down for hours.
- A fake gateway only would never tell you that the real one changed. So both runs stay: the offline
  one on each push, the live one each day.

## 22. Safari in its own workflow

**Five.** One helper does not always come to work. Do not stop the whole class to wait for them.

**Engineer.** The Safari check needs a hosted macOS runner. GitHub sometimes cancels the job because
none takes it, and then the whole `ci` run shows as cancelled. A separate workflow keeps the same
check, with its own result.

## 23. Why these tools

| Part | Tool | Why this one, here | Why not the other |
|---|---|---|---|
| Tests | `node --test` | It is part of Node, so `npm test` needs no install | Jest or Vitest add packages and a build step |
| Store | SQLite, then PostgreSQL | A primary key and a unique index are the whole duplicate defence, and both databases have them | Redis locks expire. See question 1 |
| Agent surface | MCP over stdin/stdout | Agent programs already speak it, and the list of tools is the list of powers | A custom REST API needs a custom client for each agent |
| Load test | k6 in a container | It prints requests per second, p95 and error rate, and installs nothing | A loop with `curl` measures mostly `curl`. autocannon is also good, but its scripts for "send, then send again" are less direct |
| Scheduled checks | GitHub Actions `schedule` | It is already here and costs nothing for a public repository | A server of your own to watch a server is one more thing to run |

## 24. once-gateway, explained simply

**The problem, like you are 5.** You post a letter with money. No reply comes. Do you post a second
letter? If the first one arrived, your friend now has the money two times. A guard at the post box
remembers each letter number. The same number goes out one time only.

| Word an engineer says | What a child hears | Where it is |
|---|---|---|
| reverse proxy | a guard who stands in front of the door | `gateway/once-gateway.ts` |
| idempotency key | the number written on the letter | the `Idempotency-Key` header |
| atomic claim | only one child can grab the same number | `INSERT OR IGNORE`, then check `changes` |
| UNKNOWN state | "I do not know if it arrived, so I will not guess" | `state = 'UNKNOWN'` |
| fingerprint | a drawing of the letter, to see if it changed | SHA-256 of method, path, caller, body |
| request smuggling | a second letter hidden inside the first | `passThrough`: keep the length on the body |
| BM25 | find pages with your words; rare words count more | SQLite FTS5, `gateway/search.ts` |
| embeddings | find pages that mean the same, with other words | `--embeddings` |
| hybrid search, rank fusion | ask both friends, trust what both rank high | `fuse()`: 1 / (60 + rank) |
| MCP tool | a button an AI may press | `gateway/mcp.ts`, read-only |
| eval | a test with the real AI, counted | `gateway/agent-eval.ts` |

**What to learn from the review.** 24 tests passed, and a second reader still found a hole that let
one user steal another user's token. Tests show what you thought of. Ask someone to attack your work.

**Questions an interviewer can ask you**

1. Why save the key *before* sending? (If you save after, a crash between them sends again.)
2. Why is a timeout not a failure? (The other side may have done it.)
3. Why does a new key on each retry break idempotency, and what did you add?
4. Why can no system promise exactly once?

## Interview questions on the payment code

6. **What is the identity of a payment here?** A hash of the namespace and Request's request id
   ([`src/identity.ts`](src/identity.ts)). The obligation is the primary key, so one debt has one row.
7. **Why is each part of that hash written with its length?** Without it, `("a", "b:c")` and
   `("a:b", "c")` give the same text, so two debts could share one key.
8. **Why is there no time or random number in the idempotency key?** A retry must make the same key.
   It is a hash of the obligation, the approved plan and the step number.
9. **The provider has idempotency keys. Why is that not enough?** A new session can use a new key,
   and the code notes that KeeperHub's replay window is 24 hours. The unique row does not expire.
10. **Can the agent approve its own payment?** No tool does that. A person writes the approval with
    the command line, and `settle_obligation` reads it from the store. It depends on the agent not
    having a shell or write access to that database.
11. **The provider call times out. What do you do?** Record `UNKNOWN` and do not send again. Look
    for evidence on the chain. If there is none, a person decides.
12. **Why ask two RPC servers before you say "not paid"?** "Not paid" is the answer that lets money
    move. One server can return nothing and no error.
13. **An agent sends the same payment reference in capital letters. What happens?** The reference is
    changed to one spelling, with small letters, before it meets the unique index.
14. **How do you know 50 callers paid only once?** `npm run race` starts 50 operating system
    processes. A counting fixture counts each call that reaches the provider: one.
15. **CI was red. Did you make it green by skipping the test?** No. The live test still fails when
    the gateway is down. It moved to its own workflow, and a local test proves that a dead gateway
    ends with exit code 1.

## Your turn: one change to make yourself

Make the probe try one more time. In `probeGateway`, when the status is 502, 503, 504 or 522, wait two
seconds and ask again, one time only. Write the test first in `tools/probe/gateway-probe.test.ts`: a
local server that fails on the first request and answers on the second. Then add a second test: a
server that always fails is asked exactly two times. Run `npm run test:probe` and
`npm run typecheck`.

Be ready to answer: why is it safe to retry this request, when this project says never retry a
payment? (This request only reads.)
