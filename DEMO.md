# Two-minute demo (SIMULATED battery)

A bash shell (on Windows, Git Bash), from the repository root. Docker must run. Start the containers
before the demo, because the first build downloads Gradle and the libraries.

## 0. Start

```bash
docker compose up -d --build --wait
send() { curl -s -w "  [HTTP %{http_code}]\n" http://127.0.0.1:8200/api/commands -H 'content-type: application/json' -d "$1"; }
ID=demo-$RANDOM
```

`--wait` returns when the service answers. Open http://127.0.0.1:8200. Say: "The data is
simulated." The command table fills while you do the steps.

## 1. One command, sent twice, runs once (30 s)

```bash
send "{\"commandId\":\"$ID\",\"batteryId\":\"sim-battery-1\",\"action\":\"CHARGE\",\"powerKw\":5}"
send "{\"commandId\":\"$ID\",\"batteryId\":\"sim-battery-1\",\"action\":\"CHARGE\",\"powerKw\":5}"
```

Both replies show `SUCCEEDED` and the same `deviceRef`.

## 2. Same id, different command (15 s)

```bash
send "{\"commandId\":\"$ID\",\"batteryId\":\"sim-battery-1\",\"action\":\"CHARGE\",\"powerKw\":9}"
```

HTTP 409.

## 3. No answer is not "send again" (45 s)

```bash
docker compose stop battery
send "{\"commandId\":\"off-$ID\",\"batteryId\":\"sim-battery-1\",\"action\":\"DISCHARGE\",\"powerKw\":3}"
docker compose start battery
curl -s -X POST http://127.0.0.1:8200/api/commands/resolve; echo
send "{\"commandId\":\"off-$ID\",\"batteryId\":\"sim-battery-1\",\"action\":\"DISCHARGE\",\"powerKw\":3}"
```

The command stays `UNKNOWN`. Say: "The restarted battery forgot its journal. It cannot prove that
the command did not run. So the service does not send it again. A person decides."

## 4. Kill the service mid-send (30 s)

`npm run race:compare` shows this. It took 90 seconds in the cloud container, so show its table in
`PROOF.md`. Say: "The restarted service does not send again. It reads the battery's journal."

## 5. The score (optional, about 70 s)

```bash
cd reserve-once && ./gradlew bootJar && cd ..
REQKEEPER_PG_URL=postgres://user:password@127.0.0.1:5534/reqkeeper npm run bench -- --no-write
```

It needs PostgreSQL on that port, Node 24 and Java 21. Say: "A plain retry loop ran about half of
the commands more than once. Reserve once ran none twice, and it is slower."

## 6. A real model, and your own job (optional, 30 s)

```bash
npm run eval -- --report
```

Say: "With a plain tool the model paid twice. With the gate it did not. It costs more tokens."

```bash
ONCE_DB=./demo-once.db npm run once -- run hello -- echo "paid"
ONCE_DB=./demo-once.db npm run once -- run hello -- echo "paid"
```

The second call prints no "paid". It says that the job is already done.

## 7. Limits, shown (optional, 30 s)

```bash
RK_API_TOKEN=demo-token docker compose up -d --wait
send "{\"commandId\":\"no-token-$ID\",\"batteryId\":\"sim-battery-1\",\"action\":\"CHARGE\",\"powerKw\":1}"
```

HTTP 401: with a token set, a change without it is refused.

## Stop

```bash
docker compose down -v
```
