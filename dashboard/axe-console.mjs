// Accessibility check of the static console in web/, on every view and state, at 1280 px and
// 320 px: axe (WCAG 2.2 A and AA), no sideways scroll, no text under 11 px.
//   npm run axe:console                       against ../web/index.html
//   npm run axe:console -- ../docs/img       also writes one screenshot of each view there
import AxeBuilder from "@axe-core/playwright";
import { readFileSync } from "node:fs";
import { chromium, firefox, webkit } from "playwright";

const [shots] = process.argv.slice(2);
const url = new URL("../web/index.html", import.meta.url).href;
// AXE_CHANNEL=chrome or msedge uses an installed browser instead of Playwright's own.
// AXE_CHROMIUM=/path/to/chrome does the same with one browser binary.
// AXE_BROWSER=firefox or webkit runs the same check in that engine (WebKit is Safari's engine).
const engine = process.env.AXE_BROWSER ?? "chromium";
const browser = await { chromium, firefox, webkit }[engine].launch(
  engine === "chromium" ? { channel: process.env.AXE_CHANNEL, executablePath: process.env.AXE_CHROMIUM } : {},
);
const problems = [];
let screens = 0;

async function check(page, name) {
  screens += 1;
  if (shots) await page.screenshot({ path: `${shots}/console-${name.replace(/[^\w@-]+/g, "_")}.png`, fullPage: true });
  const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"]).analyze();
  for (const v of violations) problems.push(`${name}: ${v.impact} ${v.id} ${v.nodes.length}x (${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(", ")}) ${v.nodes[0].any[0]?.message ?? ""}`);
  const layout = await page.evaluate(() => {
    const limit = document.documentElement.clientWidth;
    const visible = [...document.querySelectorAll("body *")].filter((e) => e.getClientRects().length && getComputedStyle(e).visibility !== "hidden");
    const scrolls = (e) => { for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) if (/(auto|scroll)/.test(getComputedStyle(p).overflowX)) return true; return false; };
    const label = (e) => `${e.tagName}.${e.getAttribute("class") ?? ""} "${e.textContent.trim().slice(0, 20)}"`;
    return {
      cut: visible.filter((e) => e.matches("a, button, input, h1, h2, h3, p") && e.getBoundingClientRect().right > limit + 1 && !scrolls(e)).map(label),
      wide: document.documentElement.scrollWidth - limit,
      tiny: visible.filter((e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())
        && parseFloat(getComputedStyle(e).fontSize) > 0 && parseFloat(getComputedStyle(e).fontSize) < 11).map(label),
    };
  });
  if (layout.wide > 0) problems.push(`${name}: ${layout.wide} px of sideways scroll`);
  if (layout.cut.length) problems.push(`${name}: cut off ${layout.cut.slice(0, 3).join(" | ")}`);
  if (layout.tiny.length) problems.push(`${name}: ${layout.tiny.length} texts under 11 px: ${layout.tiny.slice(0, 3).join(" | ")}`);
}

for (const viewport of [{ width: 1280, height: 900 }, { width: 320, height: 800 }]) {
  const at = `@${viewport.width}`;
  const open = async (options = {}, hash = "") => {
    const context = await browser.newContext({ viewport, reducedMotion: "reduce", ...options });
    const page = await context.newPage();
    page.on("pageerror", (e) => problems.push(`page error ${at}: ${e.message}`));
    await page.goto(url + hash);
    return page;
  };

  let page = await open();
  // On a phone the headline must be near the top, not under a screen of menu.
  if (viewport.width < 500) {
    const top = await page.locator(".hero-title").evaluate((h) => Math.round(h.getBoundingClientRect().top));
    console.log(`headline ${at}: starts ${top} px from the top of a ${viewport.height} px screen`);
    if (top > 340) problems.push(`headline ${at}: starts ${top} px down, more than 340`);
  }
  const view = async (name) => {
    await page.evaluate((v) => { location.hash = v; }, name);
    await page.locator(`#v-${name}`).waitFor();
  };
  for (const name of ["landing", "proof", "dash", "obl", "flow", "surf", "verify"]) {
    await view(name);
    await check(page, `${name} ${at}`);
  }
  // States that a person reaches by a click or a key.
  await view("obl");
  await page.locator("#rows tbody tr").first().click();
  await check(page, `obl row open ${at}`);
  await page.locator("#chips button", { hasText: "all" }).click();
  await page.locator("#rows tbody tr").last().click();
  await check(page, `obl test row, all filter ${at}`);
  await page.locator("#q").fill("no-row-has-this-text");
  await check(page, `obl no match ${at}`);
  await view("flow");
  await page.locator("#run").click();
  await check(page, `flow after run ${at}`);
  await page.locator("#again").click();
  await check(page, `flow after second dispatch ${at}`);
  await view("landing");
  for (const tab of await page.locator("#term-nav button").all()) {
    await tab.click();
    await check(page, `landing tab ${await tab.textContent()} ${at}`);
  }
  for (const mode of await page.locator("#vault-modes button[data-mode]").all()) await mode.click();
  await check(page, `landing diagram modes ${at}`);
  await page.locator("#skip").focus();
  await check(page, `skip link focused ${at}`);
  await page.context().close();

  // With motion on, and then paused by the button.
  page = await open({ reducedMotion: "no-preference" });
  await page.waitForTimeout(3000);
  await check(page, `motion on ${at}`);
  await page.locator("#motion").click();
  await page.getByRole("button", { name: "Play motion" }).waitFor();
  await check(page, `motion paused ${at}`);
  await page.context().close();

  // No JavaScript: the page must say why it is empty. axe cannot run in a page with scripts
  // turned off, so this is the same document with its scripts removed and <noscript> opened.
  page = await open();
  await page.setContent(readFileSync(new URL(url), "utf8").replace(/<script[\s\S]*?<\/script>/g, "").replace(/<(\/?)noscript>/g, "<$1div>"));
  await page.getByText("This console needs JavaScript").waitFor();
  await check(page, `no javascript ${at}`);
  await page.context().close();

  // The keyboard alone: every view, the portal cards, a table row and the flow buttons.
  page = await open();
  const press = async (selector, key = "Enter") => { await page.locator(selector).focus(); await page.keyboard.press(key); };
  const must = async (what, fn) => { if (!(await page.evaluate(fn))) problems.push(`keyboard ${at}: ${what}`); };
  await press('a.portal-card[data-goto="obl"]');
  await must("a portal card does not open its view and focus the heading", () => !document.getElementById("v-obl").hidden && document.activeElement.tagName === "H1");
  await press('#rows tbody tr[tabindex="0"]');
  await must("Enter on a row does not fill the inspector", () => !!document.querySelector("#detail-body dl"));
  await press('nav button[data-v="flow"]');
  await press("#run");
  await must("focus is lost after Run Settle", () => document.activeElement.id === "again");
  await page.keyboard.press("Enter");
  await must("focus is lost after Dispatch Again", () => document.activeElement.id === "reset");
  await press('nav button[data-v="landing"]');
  await press("#skip");
  await must("the skip link does not reach the heading", () => document.activeElement.tagName === "H1");
  // Tab through the whole landing view: each stop must be visible.
  for (let i = 0; i < 60; i++) {
    await page.keyboard.press("Tab");
    const hidden = await page.evaluate(() => {
      const e = document.activeElement;
      if (!e || e === document.body) return "";
      const r = e.getBoundingClientRect();
      return r.width && r.height && getComputedStyle(e).visibility !== "hidden" ? "" : e.outerHTML.slice(0, 80);
    });
    if (hidden) problems.push(`keyboard ${at}: focus on a hidden element ${hidden}`);
  }
  await page.context().close();
}
await browser.close();

for (const problem of problems) console.log(problem);
console.log(`axe (${engine}): ${screens} console screens checked, ${problems.length} problems.`);
process.exit(problems.length ? 1 : 0);
