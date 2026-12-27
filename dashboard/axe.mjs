// Accessibility check of the running dashboard: axe (WCAG 2.2 A and AA) and no sideways scroll at 320 px.
//   npm run axe                                   against http://127.0.0.1:8200
//   npm run axe -- http://127.0.0.1:8200 ../docs/img/dashboard.png
import AxeBuilder from "@axe-core/playwright";
import { chromium } from "playwright";

const [url = "http://127.0.0.1:8200", screenshot] = process.argv.slice(2);
// AXE_CHANNEL=chrome or msedge uses an installed browser instead of Playwright's own.
const browser = await chromium.launch({ channel: process.env.AXE_CHANNEL });
const context = await browser.newContext({ viewport: { width: 1024, height: 900 } });
const page = await context.newPage();
const pageErrors = [];
page.on("pageerror", (e) => pageErrors.push(e.message));

await page.goto(url);
// Check the page with content on it: send one command, send it again, wait for a reading.
await page.getByRole("button", { name: "Send command" }).click();
await page.getByRole("status").filter({ hasText: "Command" }).waitFor();
await page.getByRole("button", { name: "Send the same command again" }).click();
await page.locator("tbody code").first().waitFor();
await page.locator("dl").waitFor({ timeout: 15_000 });
await page.waitForTimeout(4000); // a few more readings, so the trace has a shape

const { violations, passes } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]).analyze();
if (screenshot) await page.screenshot({ path: screenshot, fullPage: true });
await page.setViewportSize({ width: 320, height: 800 });
const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
await browser.close();

for (const v of violations) console.log(`${v.impact} ${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(" ")).join(", ")})`);
console.log(`axe: ${violations.length} violations, ${passes.length} rules passed. Overflow at 320 px: ${overflow} px. Page errors: ${pageErrors.length}.`);
process.exit(violations.length || overflow > 0 || pageErrors.length ? 1 : 0);
