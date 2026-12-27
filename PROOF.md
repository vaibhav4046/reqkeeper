# Proof

Each block is real output. Date: 27 December 2026. Machine: Windows 11, Node 24.22.3, JDK 21.0.13,
PostgreSQL 16 in Docker. The battery is simulated. Nothing was pushed, and CI did not run on this
branch.

Set for the PostgreSQL commands:

```bash
docker run -d --name rk-pg --memory 700m -e POSTGRES_PASSWORD=<local-password> -e POSTGRES_DB=reqkeeper \
  -p 127.0.0.1:5534:5432 postgres:16-alpine -c max_connections=300
export REQKEEPER_PG_URL=postgres://postgres:<local-password>@127.0.0.1:5534/reqkeeper
export RK_DB_PASSWORD=<local-password>      # for ./gradlew test
```

## The same race in three implementations, and two kills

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

## Nine kill points on PostgreSQL

`npm run crash -- --store postgres` at `21dd90f`

```
  9 crash points. 1 obligation each. 0 duplicate payments.
  7 of 9 converged to SETTLED; 2 stayed open for reconciliation and a human.
  7 payments across 9 crashes; no obligation was paid more than 1 time(s).
```

## The existing suite, on SQLite and on PostgreSQL

`npm test` at `21dd90f` (baseline on `main` before the change: the same 739 of 739)

```
ℹ tests 739
ℹ suites 142
ℹ pass 739
ℹ fail 0
```

`npm run test:pg` at `1b696f5` plus the changes of `21dd90f` in the working tree. 723 existing tests
and 4 PostgreSQL tests. The run had `fsync` off.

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

## Java tests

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

## Accessibility

`cd dashboard && AXE_CHANNEL=chrome npm run axe` against `docker compose up`, at `21dd90f`

```
axe: 0 violations, 26 rules passed. Overflow at 320 px: 0 px. Page errors: 0.
```

## Terraform

`terraform fmt -check` and `terraform validate` in `infra/`: `Success! The configuration is valid.`
No apply.

## Not clean

`npm run verify:all` reports `18 ok · 0 failed · 7 blocked` on this branch **and on `main`**: the
public Sepolia endpoints did not answer the chain reads from this machine.
