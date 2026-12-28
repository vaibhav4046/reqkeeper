// Accessibility check of the running dashboard, on every screen state, at 1280 px and 320 px:
// axe (WCAG 2.2 A and AA), no sideways scroll, no text under 11 px, and what each state says.
//   npm run axe                                   against http://127.0.0.1:8200
//   npm run axe -- http://127.0.0.1:8200 ../docs/img/dashboard.png
import AxeBuilder from "@axe-core/playwright";
import { chromium, firefox, webkit } from "playwright";

const [url = "http://127.0.0.1:8200", screenshot] = process.argv.slice(2);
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
  const { violations } = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"]).analyze();
  for (const v of violations) problems.push(`${name}: ${v.impact} ${v.id}: ${v.help} (${v.nodes.map((n) => n.target.join(" ")).join(", ")})`);
  const layout = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    tiny: [...document.querySelectorAll("body *")].filter((e) => [...e.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())
      && e.getClientRects().length && parseFloat(getComputedStyle(e).fontSize) < 11).length,
  }));
  if (layout.overflow > 0) problems.push(`${name}: ${layout.overflow} px of sideways scroll`);
  if (layout.tiny) problems.push(`${name}: ${layout.tiny} texts under 11 px`);
}

async function expectText(page, name, pattern) {
  await page.getByText(pattern).first().waitFor({ timeout: 5000 }).catch(() => problems.push(`${name}: the screen does not say ${pattern}`));
}

const json = (body, status = 200) => ({ status, contentType: "application/json", body: JSON.stringify(body) });

for (const viewport of [{ width: 1280, height: 900 }, { width: 320, height: 800 }]) {
  const at = `@${viewport.width}`;
  const open = async (api) => {
    // A screenshot is for a person, so it is taken at twice the density.
    const context = await browser.newContext({ viewport, deviceScaleFactor: screenshot && viewport.width === 1280 ? 2 : 1 });
    const page = await context.newPage();
    page.on("pageerror", (e) => problems.push(`page error ${at}: ${e.message}`));
    if (api) await page.route("**/api/**", api);
    await page.goto(url);
    return page;
  };

  // The service has not answered yet.
  let page = await open(() => {});
  await expectText(page, `loading ${at}`, /Loading readings/);
  await check(page, `loading ${at}`);
  await page.context().close();

  // A new install: no reading and no command.
  page = await open((route) => route.fulfill(json([])));
  await expectText(page, `empty ${at}`, "No readings yet");
  await expectText(page, `empty ${at}`, "No commands yet");
  if (await page.getByText(/last 0 readings/).count()) problems.push(`empty ${at}: it draws a chart of 0 readings`);
  await check(page, `empty ${at}`);
  await page.context().close();

  // The service is down.
  page = await open((route) => route.fulfill(json({}, 500)));
  await page.getByRole("alert").waitFor();
  await expectText(page, `service error ${at}`, /readings are not available/);
  if (await page.getByText(/No (readings|commands) yet/).count()) problems.push(`service error ${at}: it says there is no data, but it cannot know`);
  await check(page, `service error ${at}`);
  await page.context().close();

  // A send with no reply: the button waits, then the screen says what is safe to do.
  let release;
  const held = new Promise((done) => { release = done; });
  page = await open(async (route) => {
    if (route.request().method() !== "POST") return route.fulfill(json([]));
    await held;
    return route.fulfill(json({}, 500));
  });
  await page.getByRole("button", { name: "Send command" }).click();
  const busy = page.getByRole("button", { name: "Sending…" });
  if (!(await busy.isDisabled({ timeout: 2000 }).catch(() => false))) problems.push(`sending ${at}: the button does not wait for the reply`);
  await check(page, `sending ${at}`);
  release();
  await expectText(page, `no reply ${at}`, /Send the same command again to find out/);
  await check(page, `no reply ${at}`);
  await page.context().close();

  // The service asks for a token, then says there are too many commands.
  for (const [status, name, said] of [[401, "needs token", /needs a token/], [429, "too many", /too many commands/]]) {
    page = await open((route) => route.fulfill(route.request().method() === "POST" ? json({}, status) : json([])));
    await page.getByRole("button", { name: "Send command" }).click();
    await expectText(page, `${name} ${at}`, said);
    if (status === 401) await page.getByLabel("Access token").waitFor();
    await check(page, `${name} ${at}`);
    await page.context().close();
  }

  // The real service: send one command, send it again, wait for a reading.
  page = await open();
  await page.getByRole("button", { name: "Send command" }).click();
  await page.getByRole("status").filter({ hasText: "Command" }).waitFor();
  await page.getByRole("button", { name: "Send the same command again" }).click();
  await page.locator("tbody code").first().waitFor();
  await page.locator("dl").waitFor({ timeout: 15_000 });
  await page.waitForTimeout(4000); // a few more readings, so the trace has a shape
  if (screenshot && viewport.width === 1280) await page.screenshot({ path: screenshot, fullPage: true });
  await check(page, `with data ${at}`);
  await page.context().close();
}
await browser.close();

for (const problem of problems) console.log(problem);
console.log(`axe (${engine}): ${screens} screens checked, ${problems.length} problems.`);
process.exit(problems.length ? 1 : 0);
