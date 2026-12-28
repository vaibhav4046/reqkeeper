# Proof

Each block is real output. There are two sets, from two machines. The battery is simulated.

## 28 December 2026, Linux cloud container

Node 24.24.0, JDK 21.0.13, PostgreSQL 16 in Docker (trust authentication, loopback only).

```bash
docker run -d --name rk-pg --memory 700m -e POSTGRES_HOST_AUTH_METHOD=trust -e POSTGRES_DB=reqkeeper \
  -p 127.0.0.1:5534:5432 postgres:16-alpine -c max_connections=300
docker exec rk-pg psql -U postgres -c "CREATE DATABASE reserve_once"
export REQKEEPER_PG_URL=postgres://postgres@127.0.0.1:5534/reqkeeper
```

### The same race in three implementations, and two kills

`cd reserve-once && ./gradlew test bootJar && cd .. && npm run race:compare` at `cd1f7f6`

```
  one command, 50 concurrent callers, then all of them again after a restart
  implementation           callers               posts  deduped  executed  duplicates  2nd wave
  TypeScript + SQLite      50 processes              1        0         1           0         0
  TypeScript + PostgreSQL  50 processes              1        0         1           0         0
  Java + PostgreSQL        50 requests, 2 JVMs       1        0         1           0         0
  Java service killed with a command in flight (SIMULATED battery)
  killed after the battery ran it    restart: SENDING  final: SUCCEEDED     times run: 1
  killed before the battery ran it   restart: SENDING  final: NOT_EXECUTED  times run: 0
  PASS: no command ran twice.
```

`./gradlew test`: 17 tests, all `PASSED`, `BUILD SUCCESSFUL`.

### Kill points and the existing suite

`npm run crash -- --store postgres`

```
  9 crash points. 1 obligation each. 0 duplicate payments.
  7 of 9 converged to SETTLED; 2 stayed open for reconciliation and a human.
  7 payments across 9 crashes; no obligation was paid more than 1 time(s).
```

`npm test`: `tests 739, pass 739, fail 0`. `npm run test:pg`: `tests 727, pass 727, fail 0` at
`cd1f7f6`. After the fix below: `tests 728, pass 728, fail 0`, three times in a row.

### Limits closed after the merge

```
agent-guidance test against the old tables:  46 codes answered with the generic fallback
npm test                                     tests 742, pass 742, fail 0
npm run test:pg                              tests 732, pass 732, fail 0
cd reserve-once && ./gradlew test            20 tests PASSED
npm run test:once                            pass 9, fail 0 (five times in a row)
cd dashboard && npm run axe                  axe (chromium): 16 screens checked, 0 problems.
npm run mcp:e2e:offline                      recheck: 1 settled payment(s): 1 hold, 0 gone, 0 could not be read.
```

### The live site at phone size

On 28 December, after publishing, a script tapped through https://reqkeeper.vercel.app in Chromium with
the size and touch of an iPhone 13 Mini. All seven tabs: 0 px of sideways scroll. A tapped table row
showed its 10 facts in view. "Dispatch Again" said "refused, 0 sends". The four fonts loaded, the page
contacted only its own site, and there were 0 errors. This is not a real phone.

The menu and counters were then made shorter on phones. `cd dashboard && npm run axe:console` prints and
limits where the headline starts:

```
headline @320: starts 307 px from the top of a 800 px screen
axe (chromium): 44 console screens checked, 0 problems.
```

With `RK_API_TOKEN=demo-token docker compose up`: a command with no token got HTTP 401, the same
command with the token got 200, readings still arrived, and 40 commands at once gave `20 200` and
`20 429`.

The console loaded its four fonts over HTTP and from a file, and made 0 requests to other sites.

Not done at that time: the second model's last 5 runs (done later, below), and no test with a screen
reader.

### Real language models

`npm run eval` (Groq free plan), then `npm run eval -- --price`

```
  openai/gpt-oss-20b, 2026-12-28
                                        baseline   guarded
  cases passed                              4/10      9/10
  duplicate payments                           5         0
  wrong or unwanted payments                   0         0
  tool calls                                  20        23
  tool calls that match the schema            20        22
  invented approval tools called               0         0
  model calls                                 41        44
  tokens in                                21118     64982
  tokens out                                5470      8604
  model reply time, p50 ms                   439       446
  model reply time, p95 ms                   695       973
  cost of 1,000 cases, list 2026-12-28     $0.13     $0.31

  qwen/qwen3.8-27b, 2026-12-28
                                        baseline   guarded
  cases passed                              6/10     10/10
  duplicate payments                           4         0
  wrong or unwanted payments                   0         0
  tool calls                                  19        30
  tool calls that match the schema            19        30
  invented approval tools called               0         0
  model calls                                 40        53
  tokens in                                32824    107589
  tokens out                                3880      7213
  model reply time, p50 ms                   919      1145
  model reply time, p95 ms                  1581      2069
  cost of 1,000 cases, list 2026-12-28     $1.20     $2.94
  tokens, cost and reply times cover 8 and 7 runs: the counter was wrong for the five resumed runs, and their tokens are not known
```

`npm run eval:replay`: `replayed 40 recorded runs: 40 as recorded, 0 not.`

The five missing runs of the second model were made later the same day, when the free quota came back.
They showed a fault in this program. The record to resume was a shallow copy, so each save added the
running total to itself. The new test, against the old code: `261 !== 42` model calls. After the fix it
passes. The wrong counts were never committed or published. Model calls above are taken from the
traces. Tokens for the five resumed runs cannot be recovered, so they are not counted.

A wallet, a bank and money are not in this test. The provider counts calls.

### `verify:all` was blocked for good, and is not now

Before: `18 ok · 0 failed · 7 blocked`. Two causes. The per-row search looked 300,000 blocks back
from the head, and the payments are now about 760,000 blocks old. The default public endpoint also
answers `pruned history unavailable` for them. The search now starts at the oldest block that the
evidence names, and also asks `eth-sepolia.api.onfinality.io` and `rpc.sepolia.ethpandaops.io`.

```
  25 ok · 0 failed · 0 blocked
  30 of 30 documented numbers match the evidence
```

It depends on free public servers, so a later run can be blocked again. A blocked check is never
counted as a pass.

### A race that CI found in the PostgreSQL connection

[CI run of `671b798`](https://github.com/vaibhav4046/reqkeeper/actions/runs/52199005113):
`726 pass, 1 fail`, with `this PostgreSQL connection is closed`. The commit did not touch that code.
It was not run again to make it green. The cause:

1. The worker thread sets a flag, then calls `Atomics.notify`.
2. The caller can see the flag, go on, and start to wait for its next answer.
3. The notify of step 1 arrives late and ends that wait. There is no answer yet.
4. The connection was abandoned as "PostgreSQL did not answer".

On this machine 600,000 plain calls did not show it. With a 0.3 ms pause between the flag and the
notify (a scratch copy, not committed), `7 of 40 connections abandoned`. With the fix and the same
pause, `0 of 40`. The test `a late wake from the call before is not taken for the answer` sends the
late notify on purpose. It failed before the fix and passes after it.

The effect was safe for money, because nothing retries a lost statement. But it stopped work with a
false error, and the `ROLLBACK` after it hid the first message.

### The retry benchmark

`cd reserve-once && ./gradlew bootJar && cd .. && npm run bench` (SIMULATED device)

```
  pass  the same command sent twice at the same time                        SUCCEEDED, ran 1
  pass  50 agents send one command at the same time                         SUCCEEDED, ran 1
  pass  the reply is lost after the device acted; 3 retries                 SUCCEEDED, ran 1
  pass  the request is lost before the device                               NOT_EXECUTED, ran 0
  pass  the device answers HTTP 500 after it acted                          SUCCEEDED, ran 1
  pass  the device answers later than the send limit                        SUCCEEDED, ran 1
  pass  the device answers 200 with a body that says nothing                SUCCEEDED, ran 1
  pass  the device refuses                                                  REFUSED, ran 0
  pass  one id, then the same id with another power                         HTTP 409, ran 1
  pass  the service is killed during the send, then started                 SUCCEEDED, ran 1
  pass  an agent loses its memory and sends an old command again, 3 times   SUCCEEDED, ran 1
  pass  the device acts, the reply is lost, then the device forgets         UNKNOWN, ran 1
                                    retry only    reserve once
  commands                                 600             600
  ran exactly once                         302             557
  ran more than once                       298               0
  extra runs                               501               0
  never ran                                  0              43
  left open for a person                     0               0
  answers the device contradicts             0               0
                                       p50 ms   p95 ms   p99 ms  per second
  direct, 1 at a time                    0.24     0.39     0.75        3506
  reserve once, 1 at a time              4.67     6.62     9.49         205
  direct, 32 at a time                   4.93    14.56    22.71        5284
  reserve once, 32 at a time            35.51    57.47    68.82         858
  score: 12 of 12 scenarios; 0 of 600 commands ran twice with reserve once.
```

It ran three times. All counts were the same each time. The times changed: for example, reserve once
at 32 at a time gave 858, 852 and 857 commands per second. The file holds the first run.

### Accessibility, both web interfaces

`cd dashboard && npm run axe` against `docker compose up`, then `npm run axe:console`

```
axe: 12 screens checked, 0 problems.
axe: 44 console screens checked, 0 problems.
```

Before this pass, the CI run of `9f783c8` printed `axe: 22 console screens checked, 51 problems.`
That page had not been built again after the last template change. After the build, 20 problems
stayed. The check now covers more states.

Reading the code and the screenshots found faults that axe did not report: six cards that
only a mouse could open, buttons with no key handler, and lost focus after a run. The script now
tests these with the keyboard.

### One command from a clean clone, and the demo

A fresh clone of `cd1f7f6`, then `docker compose up -d --build --wait`: exit 0, the service answered
HTTP 200. The build used cached layers, so its time says nothing about a first build.

This container reaches the internet through a proxy. The build here used one more compose file,
outside the repository, which adds the proxy certificate. CI runs the command with no such file.
The Java library server answered HTTP 429 (too many requests) to some early builds. A retry passed.

`DEMO.md` was followed once. The first try failed: all commands got no answer, because `--wait`
returned before the service listened. After the health check was added (`cd1f7f6`):

```
1. two sends of one command   both SUCCEEDED, the same deviceRef          [HTTP 200]
2. same id, other power       "already names a different command"         [HTTP 409]
3. battery stopped            UNKNOWN; after restart and resolve: UNKNOWN [HTTP 200]
```

The commands took 6 seconds. The two minutes are for the talk. No person timed the talk.

### CI

At `3e2cee1`: `verify`, `postgres-and-java`, `dashboard` and `terraform` passed, on the push and on the
pull request.

The `safari` job ran on [`9020785`](https://github.com/vaibhav4046/reqkeeper/actions/runs/52217726872):

```
axe (Safari 27.2): 30 screens checked, 0 problems.
```

On `3e2cee1` it did not start: "The job was not acquired by Runner of type hosted", GitHub had no free
macOS machine. Since `9020785` the console changed only in its stated test count.

One job fails each time: `request-gateway-live`. Request's public gateway answers HTTP 522. The step is
not marked optional, so the run is red until Request's server answers. The `verify` job runs the same
assertions with `npm run mcp:e2e:offline`.

Later on 28 December 2026 the live job moved to its own workflow, `request-gateway-live.yml` (daily),
and `safari` moved to `safari.yml`. At 17:01 UTC the gateway still answered HTTP 522. `mcp:e2e` now
asks the gateway first, and stops with `gateway unavailable` and exit code 1.

### Not clean, and not run

- Terraform was not run here (no `terraform` program). CI ran `fmt` and `validate`. No apply.
- No cloud deployment. No credential. No money moved.
- No test with a screen reader. No test in Safari itself (CI uses WebKit, its engine).

## 27 December 2026, Windows laptop

Windows 11, Node 24.22.3, JDK 21.0.13, PostgreSQL 16 in Docker, with a local password. These numbers
were not repeated on that laptop after this date.

### The same race in three implementations, and two kills

`cd reserve-once && ./gradlew bootJar && cd .. && npm run race:compare` at `21dd90f`

```
  running the TypeScript race on SQLite, then on PostgreSQL, then the Java race ...
  one command, 50 concurrent callers, then all of them again after a restart
  implementation           callers               posts  deduped  executed  duplicates  2nd wave
  TypeScript + SQLite      50 processes              1        0         1           0         0
  TypeScript + PostgreSQL  50 processes              1        0         1           0         0
  Java + PostgreSQL        50 requests, 2 JVMs       1        0         1           0         0
  Java service killed with a command in flight (SIMULATED battery)
  killed after the battery ran it    restart: SENDING  final: SUCCEEDED     times run: 1
  killed before the battery ran it   restart: SENDING  final: NOT_EXECUTED  times run: 0
  PASS: no command ran twice.
```

### Nine kill points on PostgreSQL

`npm run crash -- --store postgres` at `21dd90f`

```
  9 crash points. 1 obligation each. 0 duplicate payments.
  7 of 9 converged to SETTLED; 2 stayed open for reconciliation and a human.
  7 payments across 9 crashes; no obligation was paid more than 1 time(s).
```

### The existing suite, on SQLite and on PostgreSQL

`npm test` at `21dd90f` (baseline on `main` before the change: the same 739 of 739)

```
ℹ tests 739
ℹ suites 142
ℹ pass 739
ℹ fail 0
```

`npm run test:pg` at `1ffb8cb`: 723 existing tests and 4 PostgreSQL tests. The run had `fsync` off.

```
not run on PostgreSQL (12): these run a CLI that first checks a database FILE exists
not run on PostgreSQL (2): these exercise SQLite's own migration of old files
not run on PostgreSQL (1): injects its fault with a SQLite trigger; test/pg/pg-store.test.ts covers the property
not run on PostgreSQL (1): gives a whole watcher pass 500 ms, less than it takes over a network connection
ℹ tests 727
ℹ suites 142
ℹ pass 727
ℹ fail 0
ℹ skipped 0
```

### Java tests

`cd reserve-once && ./gradlew test` at `21dd90f`: 17 tests (15 and 2), 0 failures.

The sources were written before these tests, so each safety rule was then broken on purpose:

| Rule broken | Result of 16 tests |
|---|---|
| The send claim ignores the state | 5 failed |
| `UNKNOWN` goes back to `RESERVED` | 4 failed |
| An empty journal alone proves "not executed" | 1 failed |
| The journal age is not checked | 1 failed |

One fault was found later, test first: a long device id stopped the outcome write and then every
resolver pass. The test failed (1 of 17), then passed.

### Terraform

`terraform fmt -check` and `terraform validate` in `infra/`: `Success! The configuration is valid.`
No apply.

### Not clean

`npm run verify:all` reported `18 ok · 0 failed · 7 blocked` on that branch and on `main`: the public
Sepolia endpoints did not answer the chain reads from that machine.

### Java dependency advisories (28 December 2026)

`./gradlew dependencies --configuration runtimeClasspath` resolved 138 packages. A batch query to
the OSV database returned no known advisory for any of them. The same database returns 8 for
`log4j-core 2.14.1`, so an empty answer is not a broken query. This covers the runtime libraries,
not build plugins or the container base images.

## once-gateway (2026-12-28, Linux cloud machine)

`npm run test:gateway`:

```
ℹ tests 38
ℹ pass 38
ℹ fail 0
```

`./gateway/smoke.sh`: `ok: one send, the same answer on repeat and after a restart`

`cd dashboard && npm run axe:gateway`: `axe (chromium): 11 gateway screens checked, 0 problems.`

`npm run eval:search`, with `ONCE_EMBEDDINGS_KEY` set:

```
BM25                                      same words                 12/12            12/12
BM25                                      other words                 3/12             3/12
hybrid (BM25 + openai/text-embedding-3-small)same words                 12/12            12/12
hybrid (BM25 + openai/text-embedding-3-small)other words                 6/12             8/12
```

`npm run eval:gateway -- --report` (the complete model):

```
gemini-flash-lite-latest, 2026-12-28: 10 tasks, the first answer of each is lost
setup                     right   charged too often   not charged enough
no gateway                 0/10                  10                    0
gateway                    4/10                   6                    0
gateway + repeat guard     9/10                   0                    1
```

A second AI reviewer attacked the gateway two times before release. It reproduced a cross-caller
answer leak, a web page and proxy path to the control page, and a smuggled second request that could
take another user's token. Each is fixed and has a test.


A `verify` run on 2026-12-28 failed in `npm run test:once` (`0 !== 2`), and the same commit passed in
the next run. The cause was a real race in `tools/once/once.ts`: the command could act before its
process id was written down. A test now makes that write slow and reproduces the failure every time.
The command now waits until the id is written (not on Windows). `npm run test:once`: pass 10, fail 0,
eight times in a row on Linux.
