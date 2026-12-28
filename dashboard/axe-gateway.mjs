/**
 * axe on every state of the once-gateway page, at desktop and 320 px. `npm run axe:gateway`.
 * It starts its own gateway and a small local upstream, so it needs no other service.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import AxeBuilder from "@axe-core/playwright";
import { chromium, firefox, webkit } from "playwright";

const upstream = createServer((req, res) => {
  req.resume();
  req.on("end", () => (req.url === "/lost" ? req.socket.destroy() : res.writeHead(201, { "content-type": "application/json" }).end('{"ok":true}')));
});
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
const dir = mkdtempSync(join(tmpdir(), "once-axe-"));
const child = spawn(
  process.execPath,
  [fileURLToPath(new URL("../gateway/once-gateway.ts", import.meta.url)), "--upstream", `http://127.0.0.1:${upstream.address().port}`, "--listen", "127.0.0.1:0", "--db", join(dir, "a.db"), "--search"],
  { env: { ...process.env, ONCE_ADMIN_TOKEN: "axe-token", NODE_NO_WARNINGS: "1" } },
);
const base = await new Promise((resolve, reject) => {
  let log = "";
  child.stderr.on("data", (c) => {
    const found = /on (http:\/\/127\.0\.0\.1:\d+)/.exec((log += c));
    if (found) resolve(found[1]);
  });
  child.on("exit", () => reject(new Error(log)));
});
const send = (path, key, body) => fetch(`${base}${path}`, { method: "POST", headers: { "idempotency-key": key, "content-type": "application/json" }, body }).catch(() => {});

const engine = process.env.AXE_BROWSER ?? "chromium";
const browser = await { chromium, firefox, webkit }[engine].launch(engine === "chromium" ? { channel: process.env.AXE_CHANNEL, executablePath: process.env.AXE_CHROMIUM } : {});
let screens = 0;
const problems = [];

async function check(page, name) {
  const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"]).analyze();
  screens++;
  for (const v of violations) problems.push(`${name}: ${v.id} (${v.nodes.length}) ${v.help}`);
  const sideways = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  if (sideways > 0) problems.push(`${name}: the page scrolls ${sideways} px sideways`);
}

try {
  for (const viewport of [{ width: 1280, height: 800 }, { width: 320, height: 800 }]) {
    const page = await (await browser.newContext({ viewport })).newPage();
    const at = `${viewport.width}px`;
    await page.goto(`${base}/_once/`);
    await page.getByText("Enter the admin token").waitFor();
    await check(page, `${at} asks for the token`);
    await page.getByLabel("Admin token").fill("axe-token");
    if (viewport.width === 1280) {
      await page.getByText("No requests yet.").waitFor();
      await check(page, `${at} no requests`);
      await send("/refunds", "page-key-with-a-rather-long-name-0000000000000000001", '{"customer":"Acme","reason":"broken chair"}');
      await send("/lost", "page-lost", '{"customer":"Globex"}');
    }
    await page.getByText(/not known\./).waitFor();
    await check(page, `${at} done and not known`);
    await page.getByLabel("Find a request").fill("acme chair");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await page.getByText(/found for/).waitFor();
    await check(page, `${at} search results`);
    await page.getByLabel("Find a request").fill("zebra");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await page.getByText(/Nothing found/).waitFor();
    await check(page, `${at} nothing found`);
    // Keyboard only: clear the search, reach the button and resolve.
    await page.getByLabel("Find a request").fill("");
    await page.getByText(/found for/).waitFor({ state: "detached" }).catch(() => {});
    await page.waitForFunction(() => document.querySelector("#found").textContent === "" && document.querySelectorAll("#list li").length >= 2);
    await page.getByLabel("Find a request").focus();
    let ring = "not reached";
    for (let i = 0; i < 12 && ring === "not reached"; i++) {
      await page.keyboard.press("Tab");
      ring = await page.evaluate(() => (document.activeElement?.textContent === "It happened" ? getComputedStyle(document.activeElement).outlineStyle : "not reached"));
    }
    if (ring === "not reached") problems.push(`${at}: Tab does not reach "It happened"`);
    if (ring === "none") problems.push(`${at}: no focus ring on a button`);
    // New traffic rebuilds the list. The keyboard user must stay where they were.
    const before = await page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
    await send("/orders", `page-new-${viewport.width}`, `{"n":${viewport.width}}`);
    await page.getByText(`key page-new-${viewport.width}`).waitFor();
    const after = await page.evaluate(() => document.activeElement?.getAttribute("aria-label"));
    if (!before || after !== before) problems.push(`${at}: a new request moved the keyboard focus away (${before} -> ${after})`);
    if (viewport.width === 320) {
      await page.keyboard.press("Enter");
      await page.getByText(/ 0 not known/).waitFor();
      await check(page, `${at} after a person resolved it`);
    }
    await page.context().close();
  }
  // The gateway stops: the page says so and keeps trying.
  const page = await (await browser.newContext({ viewport: { width: 320, height: 800 } })).newPage();
  await page.goto(`${base}/_once/#token=axe-token`);
  await page.getByText(/done,/).waitFor();
  if (page.url().includes("axe-token")) problems.push("the token stays in the address bar");
  child.kill("SIGKILL");
  await page.getByText("The gateway does not answer.").waitFor({ timeout: 10_000 });
  await check(page, "320px gateway stopped");
} finally {
  await browser.close();
  child.kill("SIGKILL");
  upstream.closeAllConnections();
  upstream.close();
  rmSync(dir, { recursive: true, force: true });
}

for (const p of problems) console.error(p);
console.log(`axe (${engine}): ${screens} gateway screens checked, ${problems.length} problems.`);
process.exit(problems.length ? 1 : 0);
