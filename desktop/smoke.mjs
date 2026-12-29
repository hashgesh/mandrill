// Opens the built app on a throwaway repository and uses it as a person would. No model is called.
// MANDRILL_APP names a packaged program to try instead of the one in app/.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { _electron } from "playwright-core";

const temp = mkdtempSync(path.join(tmpdir(), "mandrill-desktop-"));
const repo = path.join(temp, "shop");
const plan = path.join(repo, ".mandrill", "graphs", "add-cart");
mkdirSync(plan, { recursive: true });
const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo });
git("init", "-q", "-b", "main");
writeFileSync(path.join(repo, "price.ts"), "export const price = 1;\n");
git("add", "-A");
git("commit", "-q", "-m", "initial");
const node = (id, dependsOn) => ({ id, kind: "work", goal: `Make ${id}`, dependsOn, writes: [`src/${id}.ts`], reads: [], gates: { commands: null, review: null } });
writeFileSync(
  path.join(plan, "graph.json"),
  JSON.stringify({ version: 1, id: "add-cart", goal: "Add a cart", summary: "", createdAt: new Date().toISOString(), model: "m", costUsd: 0, expansions: [], nodes: [node("store", []), node("page", ["store"])] }),
);

// Mandrill's model: a server here that streams what the test has it say. `hold` lets the test look before the reply ends.
const replies = [];
let release = () => {};
const provider = http.createServer((req, res) => {
  req.resume().on("end", async () => {
    const { text, calls, hold, thought } = replies.shift() ?? { text: "(nothing more to say)" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }] })}\n\n`);
    if (thought) {
      send({ reasoning_content: thought });
      await new Promise((r) => (release = r));
    }
    if (text) send({ content: text });
    if (hold) await new Promise((r) => (release = r));
    (calls ?? []).forEach(([name, input], index) => send({ tool_calls: [{ index, id: `c${index}`, type: "function", function: { name, arguments: JSON.stringify(input) } }] }));
    send({}, "stop");
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 12000, completion_tokens: 9 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
});
await new Promise((r) => provider.listen(0, "127.0.0.1", r));
mkdirSync(path.join(temp, "config", "mandrill"), { recursive: true });
writeFileSync(path.join(temp, "config", "mandrill", "config.json"), JSON.stringify({ model: "local/m", providers: { local: { baseUrl: `http://127.0.0.1:${provider.address().port}/v1`, key: false } } }));

const packaged = process.env.MANDRILL_APP;
const app = await _electron.launch({
  executablePath: packaged ?? createRequire(import.meta.url)("electron"),
  args: [...(process.platform === "linux" ? ["--no-sandbox"] : []), `--user-data-dir=${path.join(temp, "user")}`, ...(packaged ? [] : [path.join(import.meta.dirname, "app")]), repo],
  env: { ...process.env, XDG_STATE_HOME: path.join(temp, "state"), XDG_CONFIG_HOME: path.join(temp, "config"), TERM: "xterm" },
});
try {
  const page = await app.firstWindow();
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const input = page.getByRole("textbox", { name: "Message" });
  const say = async (text) => {
    await input.fill(text);
    await input.press("Enter");
  };

  await page.getByText("What should happen in shop?").waitFor();
  assert.deepEqual(await page.evaluate(() => [typeof globalThis.require, typeof globalThis.process]), ["undefined", "undefined"], "the window has no Node");

  await say("!echo from-the-shell");
  await page.locator(".out", { hasText: "from-the-shell" }).waitFor();
  await page.locator(".end", { hasText: "done in" }).waitFor();

  // Talking with Mandrill: its words as they come, steering it meanwhile, its edits, its question, and taking it all back.
  replies.push(
    { text: "I look at **price.ts** first.", calls: [["Read", { file_path: "price.ts" }]], hold: true },
    { calls: [["mcp__mandrill__todo", { items: [{ text: "raise it", status: "now" }, { text: "tell them", status: "open" }] }], ["Edit", { file_path: "price.ts", old_string: "= 1;", new_string: "= 9;" }], ["mcp__mandrill__ask_user", { questions: [{ question: "Round it?", header: "Rounding", options: [{ label: "Yes", description: "To whole numbers" }, { label: "No" }] }, { question: "Which shops?", header: "Shops", multi_select: true, options: [{ label: "Berlin" }, { label: "Izmir" }, { label: "Lyon" }] }] }]] },
    { text: "Raised to 9." },
  );
  await say("Raise the price");
  await page.locator("[aria-live=polite] strong", { hasText: "price.ts" }).waitFor();
  await say("by a lot");
  await page.locator(".waits", { hasText: "by a lot" }).waitFor();
  await page.locator(".queued", { hasText: "Queued" }).getByRole("button", { name: "Send now" }).waitFor();
  release();
  await page.locator(".tool", { hasText: "Update(price.ts)" }).locator("[data-mark='+']", { hasText: "= 9;" }).waitFor();
  await page.locator(".todo [data-status=now]", { hasText: "raise it" }).waitFor();
  assert.equal(await page.locator(".waits").count(), 0);
  if (process.env.MANDRILL_CHAT_SHOT) await page.screenshot({ path: process.env.MANDRILL_CHAT_SHOT });
  // Two questions on tabs: one by a click, the other with keys and a word of one's own.
  await page.getByText("To whole numbers").waitFor();
  await page.waitForTimeout(600);
  await page.getByRole("button", { name: "No", exact: true }).click();
  await page.getByRole("button", { name: "Berlin" }).waitFor();
  for (const key of ["1", "3", "4"]) await page.keyboard.press(key);
  await page.keyboard.type("Ankara 2");
  if (process.env.MANDRILL_ASK_SHOT) await page.screenshot({ path: process.env.MANDRILL_ASK_SHOT });
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.getByText("Review your answers").waitFor();
  await page.keyboard.press("Enter");
  await page.getByText("→ Berlin, Lyon, Ankara 2").waitFor();
  await page.locator(".statusbar", { hasText: "⎇ main" }).filter({ hasText: "Context 12k" }).filter({ hasText: "+1 -1" }).waitFor();
  if (process.env.MANDRILL_BAR_SHOT) await page.screenshot({ path: process.env.MANDRILL_BAR_SHOT });
  await page.getByText("Raised to 9.").waitFor();
  await page.getByRole("button", { name: "Stop" }).waitFor({ state: "detached" });
  assert.match(readFileSync(path.join(repo, "price.ts"), "utf8"), /= 9;/);
  // Beside the work: a side question. And what waits is taken back, or sent at once.
  replies.push({ text: "Thinking it over.", hold: true }, { text: "It was **price.ts**." }, { text: "Now that." });
  await say("Look again");
  await page.locator("[aria-live=polite]", { hasText: "Thinking it over." }).waitFor();
  await say("/btw which file was it?");
  await page.locator(".aside[data-state=done] strong", { hasText: "price.ts" }).waitFor();
  await say("later");
  await page.locator(".waits", { hasText: "later" }).waitFor();
  if (process.env.MANDRILL_BTW_SHOT) await page.screenshot({ path: process.env.MANDRILL_BTW_SHOT });
  await page.locator(".aside").getByRole("button", { name: "Close" }).click();
  await input.press("ArrowUp");
  await page.locator(".waits").waitFor({ state: "detached" });
  assert.equal(await input.inputValue(), "later");
  await say("this first");
  await page.getByRole("button", { name: "Send now" }).click();
  await page.getByText("Now that.").waitFor();
  assert.equal(await page.getByText("which file was it?").count(), 0);
  await page.getByRole("button", { name: "Stop" }).waitFor({ state: "detached" });
  for (const back of ["this first", "Look again"]) {
    await say("/undo");
    await page.waitForFunction((t) => document.querySelector("textarea").value === t, back);
    await input.fill("");
  }
  await say("/undo");
  await page.getByText("as they were before: price.ts").waitFor();
  assert.equal(await input.inputValue(), "Raise the price");
  assert.match(readFileSync(path.join(repo, "price.ts"), "utf8"), /= 1;/);
  await input.fill("");
  await input.press("Shift+Tab");
  await page.getByRole("button", { name: "Plan", exact: true, pressed: true }).click();

  // The bundled CLI, run by the app's own program.
  await say("/memory nothing-like-this");
  await page.locator(".end", { hasText: "done in" }).nth(1).waitFor();

  await input.fill("/pla");
  await page.getByRole("option", { name: /^\/plan / }).waitFor();
  await input.fill("");

  await page.locator(".row", { hasText: "Add a cart" }).click();
  // Each node has its agent's portrait, and it is not a blank one.
  await page.locator(".node .mascot").nth(1).waitFor();
  assert.deepEqual(await page.locator(".node .mascot").evaluateAll((all) => all.map((c) => c.dataset.agent)), ["Capuchin", "Capuchin"]);
  // As a run goes on: another agent at a node is another picture, and when it is done the first one is back and stays.
  const picture = () => page.locator(".node .mascot").first().evaluate((c) => c.toDataURL());
  const pose = (status, phase) => app.evaluate(({ BrowserWindow }, [status, phase]) => {
    const { webContents } = BrowserWindow.getAllWindows()[0];
    const send = (globalThis.realSend ??= webContents.send.bind(webContents));
    const node = (s) => ({ status: s, reason: null, runRecord: null, commit: null, costUsd: 0, startedAt: null, finishedAt: null });
    const nodes = ["store", "page"].map((id, i) => ({ id, kind: "work", goal: id, dependsOn: i ? ["store"] : [], writes: [], reads: [], gates: { commands: null, review: null } }));
    send("project", {
      root: "/x", name: "shop", standIn: { model: null, chosen: false }, writing: "", bar: null, todo: [], queued: [], hurries: false, recapping: false, asides: [], aside: null, mode: "build", model: "m", verbose: false, busy: phase ? { label: "run", since: 0 } : null, working: phase ? [phase] : null, crew: [], steers: false, graphShown: true, permit: null, isRepo: true, session: "s", plans: [], sessions: [], asking: null, stage: null, branch: null,
      graph: { graph: { version: 1, id: "add-cart", goal: "Add a cart", summary: "", createdAt: "", model: "m", costUsd: 0, expansions: [], nodes }, state: { nodes: { store: node(status), page: node("pending") } }, steps: false, workers: {} },
    });
  }, [status, phase]);
  const before = await picture();
  await pose("running", { name: "Macaque", node: "store", job: "repairing (1 of 2)" });
  await page.locator(".node .mascot[data-agent=Macaque]").waitFor();
  assert.notEqual(await picture(), before);
  await pose("passed");
  await page.locator(".node[data-status=passed] .mascot[data-agent=Capuchin]").waitFor();
  await page.waitForTimeout(250);
  assert.equal(await picture(), before);
  await page.reload(); // back to what is really there
  await page.locator(".node", { hasText: "page" }).click();
  await page.locator(".details", { hasText: "src/page.ts" }).waitFor();
  await page.getByRole("button", { name: "Run plan" }).waitFor();
  // In a narrow window the plan lies over the conversation, which keeps its place.
  const wide = await app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]; const size = w.getSize(); w.setSize(800, 700); return size; });
  await page.waitForFunction(() => innerWidth < 1000);
  const top = (selector) => page.locator(selector).evaluate((el) => el.getBoundingClientRect().top);
  assert.deepEqual([await top(".talk"), await top(".plan")], [0, 0]);
  await app.evaluate(({ BrowserWindow }, [w, h]) => BrowserWindow.getAllWindows()[0].setSize(w, h), wide);

  // What changed is shown, and committed from there: a changed file and a new one.
  writeFileSync(path.join(repo, "price.ts"), "export const price = 2;\n");
  writeFileSync(path.join(repo, "new one.ts"), "export const fresh = true;\n");
  await say("!echo changed");
  await page.getByRole("button", { name: /^Changes 2$/ }).click();
  await page.locator(".file", { hasText: "price.ts" }).locator("[data-line=added]", { hasText: "price = 2" }).waitFor();
  await page.getByRole("textbox", { name: "Commit message" }).fill('Raise the "price"');
  await page.getByRole("button", { name: "Commit 2 files" }).click();
  await page.getByText("Nothing is uncommitted.").waitFor();
  assert.equal(git("log", "-1", "--format=%s", "--name-only").toString(), 'Raise the "price"\n\nnew one.ts\nprice.ts\n');
  await page.getByRole("button", { name: "Hide the changes" }).click();

  await say("/status");
  await page.locator(".panel .fact", { hasText: "Folder" }).waitFor();
  await page.keyboard.press("Escape");

  // A provider of the user's own: added, tried (nothing answers there), and its key never sent back to the window.
  await say("/providers");
  const providers = page.getByRole("dialog", { name: "Model providers" });
  await providers.getByRole("button", { name: "Add a provider" }).click();
  await providers.getByLabel("Name").fill("Srv 1");
  await providers.getByLabel("Address").fill("http://localhost:9/v1");
  await providers.getByLabel("API key", { exact: true }).fill("k-123");
  await providers.getByRole("button", { name: "Save" }).click();
  await providers.getByRole("alert").waitFor();
  await providers.getByLabel("Name").fill("srv");
  await providers.getByRole("button", { name: "Save" }).click();
  const row = providers.locator("li", { hasText: "srv" });
  await row.locator("em[data-ok=false]", { hasText: "does not answer" }).waitFor();
  assert.ok(!JSON.stringify(await page.evaluate(() => globalThis.mandrill.providers())).includes("k-123"));
  if (process.env.MANDRILL_SHOT) await page.screenshot({ path: process.env.MANDRILL_SHOT });
  await row.getByRole("button", { name: "Remove" }).click();
  await row.getByRole("button", { name: "Sure?" }).click();
  await row.waitFor({ state: "detached" });
  await page.keyboard.press("Escape");

  // The settings are a window of their own.
  const [settings] = await Promise.all([app.waitForEvent("window"), page.getByRole("button", { name: "Settings", exact: true }).click()]);
  settings.setDefaultTimeout(15_000);
  settings.on("pageerror", (e) => errors.push(e.message));
  // A theme goes on every window at once; one tried and not saved comes off again.
  const groundOf = (p) => p.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
  const wears = async (color) => {
    for (let i = 0; i < 50 && (await groundOf(page)) !== color; i++) await page.waitForTimeout(100);
    if ((await groundOf(page)) !== color || (await groundOf(settings)) !== color) throw new Error(`the windows wear ${await groundOf(page)} and ${await groundOf(settings)}, not ${color}`);
  };
  const usual = await groundOf(page);
  await settings.getByRole("button", { name: "Look" }).click();
  await settings.getByRole("radio", { name: "Nord" }).click();
  await wears("rgb(46, 52, 64)");
  if (process.env.MANDRILL_THEME_SHOT) await Promise.all([settings.screenshot({ path: `${process.env.MANDRILL_THEME_SHOT}-look.png` }), page.screenshot({ path: `${process.env.MANDRILL_THEME_SHOT}-nord.png` })]);
  await settings.getByRole("button", { name: "Make your own from Nord" }).click();
  await settings.getByLabel("Background").fill("#fdf6e3");
  await wears("rgb(253, 246, 227)");
  if (process.env.MANDRILL_THEME_SHOT) await Promise.all([settings.screenshot({ path: `${process.env.MANDRILL_THEME_SHOT}-own.png` }), page.screenshot({ path: `${process.env.MANDRILL_THEME_SHOT}-draft.png` })]);
  await settings.getByRole("button", { name: "Cancel" }).click();
  await wears("rgb(46, 52, 64)");
  await settings.getByRole("button", { name: "Make your own from Nord" }).click();
  await settings.getByRole("button", { name: "Save and use it" }).click();
  await settings.getByRole("radio", { name: "My Nord", checked: true }).waitFor();
  await settings.getByRole("button", { name: "Remove" }).click();
  await wears(usual);
  await settings.getByRole("button", { name: "Connection" }).click();
  await settings.getByLabel("Internet").selectOption("offline");
  await settings.getByLabel("Certificate file").fill("/no/such.pem");
  await settings.getByLabel("Certificate file").press("Enter");
  await settings.getByRole("alert").filter({ hasText: "no certificate file" }).waitFor();
  await settings.getByRole("button", { name: "Try the connection" }).click();
  await settings.getByRole("status").filter({ hasText: /^127\.0\.0\.1:\d+ answers/ }).waitFor();
  if (process.env.MANDRILL_SETTINGS_SHOT) await settings.screenshot({ path: process.env.MANDRILL_SETTINGS_SHOT });
  const own = JSON.parse(readFileSync(path.join(temp, "config", "mandrill", "config.json"), "utf8"));
  assert.equal(own.network.mode, "offline");
  await settings.getByLabel("Internet").selectOption("auto");
  await settings.getByRole("radio", { name: "For shop" }).click();
  await settings.getByRole("searchbox").fill("checks commands");
  await settings.getByLabel("Checks", { exact: true }).fill("npm test\nnpm run lint");
  await settings.getByRole("radio", { name: "For shop" }).focus();
  await settings.getByRole("button", { name: "Reset" }).waitFor();
  assert.deepEqual(JSON.parse(readFileSync(path.join(repo, ".mandrill", "config.json"), "utf8")), { work: { gates: ["npm test", "npm run lint"] } });
  await settings.close();

  await input.fill("/skill ");
  await page.getByRole("option", { name: /no skills yet/ }).waitFor();
  await input.fill("");

  // One row for what it reads, which changes in place; and one effort for all agents.
  await say("/effort high");
  await page.locator(".statusbar", { hasText: "high effort" }).waitFor();
  replies.push({ calls: [["Read", { file_path: "price.ts" }]] }, { hold: true, text: "", calls: [["Glob", { pattern: "*.ts" }]] }, { text: "Two files." });
  await say("Look around");
  const reads = page.locator(".out").last();
  await reads.filter({ hasText: /Reading 1 file…\s*⎿ price\.ts/ }).waitFor();
  if (process.env.MANDRILL_ROW_SHOT) await page.screenshot({ path: process.env.MANDRILL_ROW_SHOT });
  release();
  await reads.filter({ hasText: /Searched for \*\.ts, read price\.ts$/ }).waitFor();
  await page.locator(".answer", { hasText: "Two files." }).waitFor();

  // What it thinks is seen until it speaks.
  replies.push({ thought: "**Weighing** the two prices", text: "Take the lower one." });
  await say("Which one?");
  await page.locator(".thought", { hasText: "Weighing the two prices" }).waitFor();
  await page.locator(".work", { hasText: "thinking" }).waitFor();
  if (process.env.MANDRILL_THOUGHT_SHOT) await page.screenshot({ path: process.env.MANDRILL_THOUGHT_SHOT });
  release();
  await page.locator(".answer", { hasText: "Take the lower one." }).waitFor();
  assert.equal(await page.locator(".thought").count(), 0);

  await page.getByRole("button", { name: "New conversation" }).click();
  await page.getByText("What should happen in shop?").waitFor();
  await page.locator(".row", { hasText: "echo from-the-shell" }).click();
  await page.locator(".out", { hasText: "from-the-shell" }).waitFor();

  assert.deepEqual(errors, []);
  const stuck = setTimeout(() => {
    console.error("the app did not quit within 30 s");
    app.process().kill("SIGKILL");
    process.exit(1);
  }, 30_000);
  await app.close();
  clearTimeout(stuck);
  console.log("the app works");
} catch (e) {
  // Told first, and not closed as a person would: in the middle of a turn the app asks whether to stop it, and waits.
  console.error(e);
  console.error(await Promise.race([app.windows()[0]?.locator("body").innerText().catch(String), new Promise((r) => setTimeout(r, 5000))]));
  process.exitCode = 1;
  app.process().kill("SIGKILL");
} finally {
  provider.closeAllConnections();
  provider.close();
  rmSync(temp, { recursive: true, force: true });
}
