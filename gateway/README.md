# once-gateway

**Put it in front of any HTTP API. A request that arrives twice acts once.**

A program sends a payment, an order or an email. No answer comes back. Did it happen? If the program
sends again, it can happen twice. AI agents do this often: the tool call fails, so the model calls it
again.

```mermaid
flowchart LR
  C[App, webhook sender or AI agent] -->|request with a key| G[once-gateway]
  G -->|sends at most one time| A[Your API]
  G --- D[(SQLite file)]
  H[Person] -->|resolves NOT KNOWN| G
  C -.->|asks: did I already do this? MCP| G
```

## Start

Node 24. No packages to install.

```bash
node gateway/once-gateway.ts --upstream https://api.example.com
```

Or with Docker:

```bash
UPSTREAM=https://api.example.com ONCE_ADMIN_TOKEN=change-me docker compose -f examples/compose.gateway.yaml up -d
```

Then send your requests to `http://127.0.0.1:8300` instead of the API, with a key:

```bash
curl -X POST http://127.0.0.1:8300/charges -H 'Idempotency-Key: order-1001' -d '{"amount":40}'
```

Run that two times. The API receives one request. The second answer has `idempotent-replayed: true`.

The page at `/_once/` shows the requests. The start-up log prints its address with the admin token.

## The rules

| What happens | What the gateway does |
|---|---|
| first request with a key | saves the key, then sends |
| the same request again | gives the stored answer; sends nothing |
| again while the first still runs | `409 in-progress` |
| the same key for another request or another caller | `422 key-reused` |
| no answer, a 5xx, or the gateway was killed | `NOT KNOWN`: held, never sent again by itself. A person resolves it |
| no connection was made | nothing was sent, so the key is free |
| `401`, `403`, `429` | nothing was done, so the key is free (`--release-on`) |
| a change without a key | `400` (`--allow-unkeyed` lets it pass) |

## For AI agents

A tool often makes a **new** key for each try. Then the key does not help. Two things do:

**The repeat guard.** `--duplicate-window 600` holds the same content from the same caller under a new
key for 10 minutes. A caller that means to do it two times sends `once-allow-duplicate: 1`.

**Look before you act.** Start the gateway with `--search` and give the agent the MCP server. It is
read-only: no tool can free a key.

```json
{ "mcpServers": { "once": { "command": "node", "args": ["gateway/mcp.ts"],
  "env": { "ONCE_GATEWAY_URL": "http://127.0.0.1:8300", "ONCE_ADMIN_TOKEN": "change-me" } } } }
```

Search uses BM25 (words). With `--embeddings <url>` it also searches by meaning, and joins the two
lists (hybrid search). Any OpenAI-compatible `/embeddings` address works.

## Webhooks

Senders deliver the same event more than one time. Use the event id as the key:

```bash
node gateway/once-gateway.ts --upstream http://localhost:3000 --key-from json:id
```

The gateway does **not** check webhook signatures. Your app must check them.

## Results

### Real language models, when the answer to a charge is lost

10 tasks. On each one, the payment server does the first charge and drops the connection. The tool
makes a new key for each call, as most tool code does. The payment server is a local test server that
only counts: no money exists. Model: `gemini-flash-lite-latest`, 2026-12-28.

| setup | tasks right | charged too often | not charged enough |
|---|---|---|---|
| no gateway | 0/10 | **10** | 0 |
| gateway | 4/10 | **6** | 0 |
| gateway + repeat guard | 9/10 | **0** | 1 |

- **A key alone is not enough** when the tool makes a new one for each try.
- With the gateway alone, the model stopped in 4 tasks because the error said "it may have happened".
- The one miss: the task needed two equal charges, and the guard held the second. The model then
  **said it had made both**. Do not trust an agent's "done": read the ledger.
- Three other models ran into free daily limits. Their runs are partial, and the command below shows
  them as NOT COMPLETE. With no gateway: `gpt-oss-120b` charged 11 times too often in 10 tasks,
  `qwen3.8-27b` 2 times in 10.

`npm run eval:gateway -- --report` prints every run. Every tool call is in
[`docs/evidence/gateway-agent.json`](../docs/evidence/gateway-agent.json).

### Search: does meaning-based search help?

30 invented records, 24 questions. A small set: it shows the direction only.

| search | question uses the same words | question uses other words |
|---|---|---|
| BM25 | 12/12 first | 3/12 first |
| hybrid, `text-embedding-3-small` | 12/12 first | 6/12 first, 8/12 in the first three |

`npm run eval:search` prints the BM25 rows. Set `ONCE_EMBEDDINGS_KEY` (and `ONCE_EMBEDDINGS_URL` for
another provider) for the hybrid rows.

### Speed

`npm run bench:gateway`, 3000 requests, 20 at a time, on a 4-core Linux cloud machine (not the
Windows laptop of the other numbers in this repository):

| path | p50 | p99 | requests each second |
|---|---|---|---|
| straight to a local API | 1.8 ms | 9.1 ms | 8460 |
| through the gateway, new key | 16.0 ms | 28.6 ms | 1216 |
| through the gateway, repeat | 4.0 ms | 10.6 ms | 5024 |

A new key costs most: the gateway writes it to disk before it sends.

## Limits

- It is **at most once**, not exactly once. No system can promise exactly once over a network.
- One gateway for each database file. There is no failover.
- Callers that send no identity header (`Authorization`, a cookie, an API key header) count as one
  caller. Name your own header with `--caller-header`.
- The database holds answers, and with `--search` request text, **not encrypted**. Secrets are removed
  by field name, so a secret in a field with another name stays.
- `--embeddings` sends request text to that provider.
- It does not do TLS itself. To open it to other machines, put a TLS proxy in front.
- The repeat guard can hold a second action that you meant, and it misses a retry that changes a word.
- A caller can use a key before another caller does, and the second one gets `422`.
- A forged webhook that makes your app fail holds that event id as NOT KNOWN.
- A keyed answer can be 5 MiB at most. WebSocket is not supported.
- A stored answer is kept 7 days (`--ttl-hours`). After that the key is new again. `NOT KNOWN` never expires.

## Commands

| Command | What it does |
|---|---|
| `npm run test:gateway` | the tests, with a local upstream that fails on purpose |
| `./gateway/smoke.sh` | the Docker image: send, repeat, restart, repeat |
| `npm run bench:gateway` | the time the gateway adds |
| `npm run eval:search` | BM25 against hybrid search |
| `npm run eval:gateway -- --report` | the model runs |
| `cd dashboard && npm run axe:gateway` | accessibility of the page, at 1280 and 320 px |
