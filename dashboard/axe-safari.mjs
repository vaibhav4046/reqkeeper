// The accessibility check in Safari itself (not only its engine). macOS only:
//   sudo safaridriver --enable && npm run build && node axe-safari.mjs
// Safari ships a WebDriver server, so this needs no library: it speaks the protocol with fetch.
// A Safari window cannot be 320 px wide, so each page is loaded in a frame of the wanted width.
// The dashboard's service is a stand-in here (macOS runners have no Docker).
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const axe = readFileSync(join(here, "node_modules/axe-core/axe.min.js"));
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2" };

// What the stand-in service answers: "loading", "empty", "data", "error" or "token".
let service = "data";
const READINGS = Array.from({ length: 8 }, (_, i) => ({
  batteryId: "sim-battery-1", takenAt: new Date(Date.UTC(2026, 0, 1, 12, 0, 10 - i)).toISOString(),
  socPercent: 50, powerKw: i < 4 ? 5 : 0, temperatureC: 22,
}));
const COMMANDS = ["SUCCEEDED", "UNKNOWN", "REFUSED", "NOT_EXECUTED"].map((state, i) => ({
  commandId: `demo-${i}`, batteryId: "sim-battery-1", action: "CHARGE", powerKw: 5, state, updatedAt: READINGS[0].takenAt,
}));

function serve(root) {
  const server = createServer((req, res) => {
    const path = new URL(req.url, "http://x").pathname;
    const send = (status, type, body) => {
      res.writeHead(status, { "content-type": type });
      res.end(body);
    };
    if (path === "/axe.js") return send(200, "text/javascript", axe);
    if (path === "/frame") {
      const width = Number(new URL(req.url, "http://x").searchParams.get("w"));
      return send(200, "text/html", `<!doctype html><title>frame</title><body style="margin:0"><iframe title="page" style="width:${width}px;height:800px;border:0" src="/"></iframe>`);
    }
    if (path.startsWith("/api/")) {
      if (service === "loading") return; // never answered
      if (service === "error") return send(500, "application/json", "{}");
      if (req.method === "POST") return send(service === "token" ? 401 : 200, "application/json", JSON.stringify(COMMANDS[0]));
      const full = service === "data";
      return send(200, "application/json", JSON.stringify(full ? (path === "/api/readings" ? READINGS : COMMANDS) : []));
    }
    const file = join(root, normalize(path === "/" ? "/index.html" : path));
    if (!file.startsWith(root) || !existsSync(file)) return send(404, "text/plain", "not found");
    send(200, TYPES[extname(file)] ?? "application/octet-stream", readFileSync(file));
  });
  return new Promise((done) => server.listen(0, "127.0.0.1", () => done({ url: `http://127.0.0.1:${server.address().port}`, server })));
}

const driver = spawn("safaridriver", ["-p", "4545"], { stdio: "inherit" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function webdriver(method, path, body) {
  const res = await fetch(`http://127.0.0.1:4545${path}`, { method, headers: { "content-type": "application/json" }, body: body && JSON.stringify(body) });
  const { value } = await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${value?.error}: ${value?.message}`);
  return value;
}

const problems = [];
let screens = 0;
let session;

/** Runs `source` (the body of an async function) in the page inside the frame. */
async function inPage(source) {
  const script = `const done = arguments[arguments.length - 1];
    const frame = document.querySelector("iframe"), win = frame.contentWindow, doc = win.document;
    (async () => { ${source} })().then((v) => done({ ok: v ?? null }), (e) => done({ error: String(e) }));`;
  const out = await webdriver("POST", `${session}/execute/async`, { script, args: [] });
  if (out.error) throw new Error(out.error);
  return out.ok;
}

async function waitFor(name, condition) {
  for (let i = 0; i < 100; i++) {
    if (await inPage(`return !!(${condition});`)) return;
    await sleep(100);
  }
  problems.push(`${name}: never showed ${condition}`);
}

async function check(name) {
  screens += 1;
  const found = await inPage(`
    if (!win.axe) await new Promise((ok, no) => { const s = doc.createElement("script"); s.src = "/axe.js"; s.onload = ok; s.onerror = no; doc.head.appendChild(s); });
    const { violations } = await win.axe.run(doc, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"] } });
    const out = violations.map((v) => v.impact + " " + v.id + " (" + v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(", ") + ")");
    const wide = doc.documentElement.scrollWidth - doc.documentElement.clientWidth;
    if (wide > 0) out.push(wide + " px of sideways scroll");
    const tiny = [...doc.querySelectorAll("body *")].filter((e) => e.getClientRects().length && win.getComputedStyle(e).visibility !== "hidden"
      && [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim()) && parseFloat(win.getComputedStyle(e).fontSize) > 0 && parseFloat(win.getComputedStyle(e).fontSize) < 11);
    if (tiny.length) out.push(tiny.length + " texts under 11 px");
    return out;`);
  for (const problem of found) problems.push(`${name}: ${problem}`);
}

const consoleSite = await serve(join(here, "../web"));
const dashboard = await serve(join(here, "dist"));
let version = "?";
try {
  await sleep(2000);
  const created = await webdriver("POST", "/session", { capabilities: { alwaysMatch: { browserName: "safari" } } });
  session = `/session/${created.sessionId}`;
  version = created.capabilities.browserVersion;
  await webdriver("POST", `${session}/window/rect`, { width: 1400, height: 1000 });
  await webdriver("POST", `${session}/timeouts`, { script: 60_000 });

  for (const width of [1280, 320]) {
    const at = `@${width}`;
    await webdriver("POST", `${session}/url`, { url: `${consoleSite.url}/frame?w=${width}` });
    await waitFor(`console ${at}`, `doc.readyState === "complete" && doc.getElementById("rows")`);
    for (const view of ["landing", "proof", "dash", "obl", "flow", "surf", "verify"]) {
      await inPage(`win.location.hash = "${view}";`);
      await waitFor(`${view} ${at}`, `!doc.getElementById("v-${view}").hidden`);
      await sleep(400);
      await check(`${view} ${at}`);
    }
    await inPage(`win.location.hash = "obl";`);
    await sleep(300);
    await inPage(`doc.querySelector("#rows tbody tr").click();`);
    await check(`obl row open ${at}`);
    await inPage(`const q = doc.getElementById("q"); q.value = "no-row-has-this-text"; q.dispatchEvent(new win.Event("input"));`);
    await check(`obl no match ${at}`);
    await inPage(`win.location.hash = "flow"; await new Promise((r) => setTimeout(r, 300)); doc.getElementById("run").click();`);
    await sleep(2500);
    await check(`flow after run ${at}`);

    for (const state of ["loading", "empty", "error", "data", "token"]) {
      service = state;
      await webdriver("POST", `${session}/url`, { url: `${dashboard.url}/frame?w=${width}` });
      await waitFor(`dashboard ${state} ${at}`, `doc.querySelector("h1")`);
      await sleep(600);
      if (state === "token") {
        await inPage(`doc.querySelector("button[type=submit]").click();`);
        await waitFor(`dashboard ${state} ${at}`, `doc.querySelector("input[type=password]")`);
      }
      await check(`dashboard ${state} ${at}`);
    }
  }
} finally {
  if (session) await webdriver("DELETE", session).catch(() => {});
  driver.kill();
  consoleSite.server.closeAllConnections();
  consoleSite.server.close();
  dashboard.server.closeAllConnections();
  dashboard.server.close();
}

for (const problem of problems) console.log(problem);
console.log(`axe (Safari ${version}): ${screens} screens checked, ${problems.length} problems.`);
process.exit(problems.length || screens === 0 ? 1 : 0);
