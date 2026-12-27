// Opens the built app on a throwaway repository and uses it as a person would. No model is called.
// MANDRILL_APP names a packaged program to try instead of the one in app/.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const packaged = process.env.MANDRILL_APP;
const app = await _electron.launch({
  executablePath: packaged ?? createRequire(import.meta.url)("electron"),
  args: [...(process.platform === "linux" ? ["--no-sandbox"] : []), `--user-data-dir=${path.join(temp, "user")}`, ...(packaged ? [] : [path.join(import.meta.dirname, "app")]), repo],
  env: { ...process.env, XDG_STATE_HOME: path.join(temp, "state"), TERM: "xterm" },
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

  // The bundled CLI, run by the app's own program.
  await say("/memory nothing-like-this");
  await page.locator(".end", { hasText: "done in" }).nth(1).waitFor();

  await input.fill("/pla");
  await page.getByRole("option", { name: /^\/plan / }).waitFor();
  await input.fill("");

  await page.locator(".row", { hasText: "Add a cart" }).click();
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

  await page.getByRole("button", { name: "New conversation" }).click();
  await page.getByText("What should happen in shop?").waitFor();
  await page.locator(".row", { hasText: "echo from-the-shell" }).click();
  await page.locator(".out", { hasText: "from-the-shell" }).waitFor();

  assert.deepEqual(errors, []);
  console.log("the app works");
} finally {
  await app.close();
  rmSync(temp, { recursive: true, force: true });
}
