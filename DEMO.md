# Two-minute demo (SIMULATED battery)

Git Bash, from the repository root. Docker must run. Start the containers before the demo, because
the first build downloads Gradle and the libraries.

## 0. Start

```bash
docker compose up -d --build --wait
send() { curl -s -w "  [HTTP %{http_code}]\n" http://127.0.0.1:8200/api/commands -H 'content-type: application/json' -d "$1"; }
ID=demo-$RANDOM
```

Open http://127.0.0.1:8200. Say: "The data is simulated."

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

`npm run race:compare` shows this. It takes some minutes, so show the table in `PROOF.md`.

## Stop

```bash
docker compose down -v
```
