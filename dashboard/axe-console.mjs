// Accessibility check of the static console in web/, on every view and state, at 1280 px and
// 320 px: axe (WCAG 2.2 A and AA), no sideways scroll, no text under 11 px.
//   npm run axe:console                       against ../web/index.html
//   npm run axe:console -- ../docs/img       also writes one screenshot of each view there
import AxeBuilder from "@axe-core/playwright";
import { chromium } from "playwright";

const [shots] = process.argv.slice(2);
const url = new URL("../web/index.html", import.meta.url).href;
// AXE_CHANNEL=chrome or msedge uses an installed browser instead of Playwright's own.
const browser = await chromium.launch({ channel: process.env.AXE_CHANNEL });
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
  const context = await browser.newContext({ viewport, reducedMotion: "reduce" });
  const page = await context.newPage();
  page.on("pageerror", (e) => problems.push(`page error @${viewport.width}: ${e.message}`));
  await page.goto(url);
  const view = async (name) => {
    await page.evaluate((v) => { location.hash = v; }, name);
    await page.locator(`#v-${name}`).waitFor();
  };
  for (const name of ["landing", "proof", "dash", "obl", "flow", "surf", "verify"]) {
    await view(name);
    await check(page, `${name} @${viewport.width}`);
  }
  // States that a person reaches by a click.
  await view("obl");
  await page.locator("#rows tbody tr").first().click();
  await check(page, `obl row open @${viewport.width}`);
  await page.locator("#q").fill("no-row-has-this-text");
  await check(page, `obl no match @${viewport.width}`);
  await view("flow");
  await page.locator("#run").click();
  await page.waitForTimeout(6000);
  await check(page, `flow after run @${viewport.width}`);
  await view("landing");
  for (const tab of await page.locator("#term-nav button").all()) await tab.click();
  await check(page, `landing terminal @${viewport.width}`);
  await context.close();
}
await browser.close();

for (const problem of problems) console.log(problem);
console.log(`axe: ${screens} console screens checked, ${problems.length} problems.`);
process.exit(problems.length ? 1 : 0);
