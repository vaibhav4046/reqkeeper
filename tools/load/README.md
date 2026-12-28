# Load test: reserve-once with a simulated battery

It uses [k6](https://k6.io) in a container, so there is nothing to install but Docker. All traffic
stays on your machine.

## Result, 28 December 2026

| Requests | Requests/s | p95 | Failed | Commands in the database at the end |
|---|---|---|---|---|
| 41,960 | 699 | 58.5 ms | 0 | 20,980 |

20 callers for 60 seconds, every check passed (each retry named the same device record), rate limit
off. One 4-CPU Xeon 2.1 GHz virtual machine with 15.7 GiB ran k6, the service (512 MB limit, 293 MB
used after the run), PostgreSQL (256 MB) and the simulated battery (160 MB). The image held a jar and
dashboard built from this branch on the host, on the same runtime base as `reserve-once/Dockerfile`.

Run these from the root of the repository, in bash or in PowerShell.

```bash
# 1. Start the service with no rate limit (compose sets 20 commands each second by default).
#    bash:        RK_RATE_LIMIT=0 docker compose up -d --build --wait
#    PowerShell:  $env:RK_RATE_LIMIT=0; docker compose up -d --build --wait

# 2. Run for 60 seconds with 20 callers. Docker Desktop (Windows, macOS):
docker run --rm -v "${PWD}/tools/load:/load" -e BASE_URL=http://host.docker.internal:8200 grafana/k6 run /load/commands.k6.js

#    Linux:
docker run --rm --network host -v "${PWD}/tools/load:/load" grafana/k6 run /load/commands.k6.js

# 3. Write down the machine size and the data size next to the result.
docker info --format "{{.NCPU}} CPUs, {{.MemTotal}} bytes of memory"
docker exec rk-db psql -U postgres -d reserve_once -tAc "select count(*) from commands"

# 4. Stop.
docker compose down
```

## What to report

| Number | Where k6 prints it |
|---|---|
| Requests per second | `http_reqs`, the second value |
| p95 latency | `http_req_duration`, `p(95)` |
| Error rate | `http_req_failed` |
| Machine size, data size | step 3 |

`VUS` and `DURATION` change the load: add `-e VUS=50 -e DURATION=5m` before `grafana/k6`.

The result describes one machine, where k6, the service, PostgreSQL and the battery share the same
CPUs. The container limits in `compose.yaml` (512 MB for the service, 256 MB for PostgreSQL) apply.
It does not show what a deployed service would do.
