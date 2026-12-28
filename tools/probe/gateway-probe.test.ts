/**
 * The gateway probe: each way Request's gateway can fail gives a reason, and the end-to-end script
 * stops with that reason and a non-zero exit code. All servers here are local.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer, type RequestListener, type Server } from "node:http";
import { after, describe, it } from "node:test";

import { probeGateway } from "../../scripts/gateway-probe.ts";

const servers: Server[] = [];
after(() => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
});

async function serve(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

const answer = (status: number, body: string): RequestListener => (_req, res) => {
  res.writeHead(status);
  res.end(body);
};

describe("gateway probe", () => {
  it("hands back the body of a good answer, and asks for the channel it was given", async () => {
    let asked = "";
    const url = await serve((req, res) => {
      asked = req.url ?? "";
      res.end('{"meta":{}}');
    });
    assert.deepEqual(await probeGateway(`${url}/`, "01ab"), { ok: true, body: { meta: {} } });
    assert.equal(asked, "/getTransactionsByChannelId?channelId=01ab");
  });

  it("names the status of an error answer", async () => {
    const url = await serve(answer(522, "connection timed out"));
    assert.deepEqual(await probeGateway(url, "01ab"), { ok: false, why: "answered HTTP 522" });
  });

  it("does not take a web page for a gateway", async () => {
    const url = await serve(answer(200, "<html>maintenance</html>"));
    assert.deepEqual(await probeGateway(url, "01ab"), { ok: false, why: "answered HTTP 200 with a body that is not JSON" });
  });

  it("gives up on a gateway that never answers", async () => {
    const url = await serve(() => {});
    assert.deepEqual(await probeGateway(url, "01ab", 200), { ok: false, why: "did not answer in 200 ms" });
  });

  it("says so when nothing listens", async () => {
    // Port 1 needs root to bind, and nothing in a test run listens there.
    const result = await probeGateway("http://127.0.0.1:1", "01ab");
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.why, /^could not be reached/);
  });

  it("stops the end-to-end script with exit code 1 and the reason", async () => {
    const url = await serve(answer(522, ""));
    const child = spawn(process.execPath, ["--experimental-strip-types", "scripts/mcp-e2e.ts"], {
      env: { ...process.env, REQUEST_GATEWAY_URL: url, NODE_NO_WARNINGS: "1" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    const status = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(status, 1);
    assert.match(stderr, /gateway unavailable: .* answered HTTP 522\./);
    assert.match(stderr, /npm run mcp:e2e:offline/);
    assert.doesNotMatch(stdout, /holds/);
  });
});
