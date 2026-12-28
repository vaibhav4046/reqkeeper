#!/bin/sh
# Builds the image and checks the main promise in Docker: one send, the same answer, also after a restart.
set -eu
cd "$(dirname "$0")"
net=once-smoke
cleanup() { docker rm -f once-smoke-gw once-smoke-up >/dev/null 2>&1 || true; docker network rm $net >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup
docker build -q -t once-gateway . >/dev/null
docker network create $net >/dev/null
docker run -d --name once-smoke-up --network $net node:24-alpine node -e 'require("http").createServer((q,s)=>{q.resume();q.on("end",()=>{s.writeHead(201);s.end(String(Math.random()))})}).listen(80)' >/dev/null
docker run -d --name once-smoke-gw --network $net -p 127.0.0.1:8300:8300 -e ONCE_ADMIN_TOKEN=smoke once-gateway --upstream http://once-smoke-up >/dev/null
send() { curl -fs --noproxy '*' --retry 20 --retry-delay 1 --retry-all-errors -X POST http://127.0.0.1:8300/pay -H 'idempotency-key: smoke-1' -d '{"a":1}'; }
first=$(send)
[ "$(send)" = "$first" ] || { echo "FAIL: the repeat got another answer"; exit 1; }
docker restart once-smoke-gw >/dev/null
[ "$(send)" = "$first" ] || { echo "FAIL: after a restart the answer changed"; exit 1; }
echo "ok: one send, the same answer on repeat and after a restart"
