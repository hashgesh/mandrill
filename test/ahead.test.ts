import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mandrillPaths } from "../src/core/paths.js";
import { Conversation } from "../src/tui/conversation.js";
import { tempRepo } from "./helpers.js";

/** A stand-in for`mandrill chat`: logs how it was started and that it ended, and answers its turn. */
const CLI =`const { appendFileSync } = require("node:fs");
const log = (t) => appendFileSync(process.env.AHEAD_LOG, t + "\\n");
log(("start " + process.argv.slice(1).filter((a) => a.startsWith("--") && a !== "--session").join(" ")).trim());
process.stderr.write("a word nobody has read yet\\n");
if (process.env.AHEAD_BREAKS && process.argv.includes("--ahead")) process.exit(2);
const tell = (event) => process.send({ type: "chat", event });
process.on("disconnect", () => { log("end"); process.exit(); });
process.on("message", (m) => { if (m.type === "start") { tell({ kind: "said", text: "re: " + m.turn.text }); log("turn"); process.exit(); } });
tell({ kind: "ready" });`;

let talk: Conversation;
let file: string;
const log = () => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []);
const logged = (...lines: string[]) => vi.waitFor(() => expect(log()).toEqual(lines), { timeout: 8000 });
const answered = (n: number) => vi.waitFor(() => expect(talk.state.busy === null && talk.state.entries.filter((e) => e.kind === "answer").length).toBe(n), { timeout: 8000 });

beforeEach(() => {
  vi.stubEnv("XDG_STATE_HOME", mkdtempSync(path.join(tmpdir(), "mandrill-state-")));
  file = path.join(mkdtempSync(path.join(tmpdir(), "mandrill-ahead-")), "log");
  vi.stubEnv("AHEAD_LOG", file);
  talk = new Conversation({ paths: mandrillPaths(tempRepo()), packageName: "p", version: "1", model: "m", cli: { command: process.execPath, args: ["-e", CLI, "--"] }, help: [] } as never);
  talk.start();
});
afterEach(() => talk.stop());

it("gets a turn ready while a message is typed, once, and uses it", async () => {
  for (const t of ["h", "he", "hel"]) talk.typing(t);
  await logged("start --ahead");
  talk.submit("hello");
  await answered(1);
  expect(talk.state.entries.at(-1)).toMatchObject({ text: "re: hello" });
  expect(log()).toEqual(["start --ahead", "turn"]);
  talk.submit("again"); // nothing typed before, as for a queued one
  await answered(2);
  expect(log().slice(2)).toEqual(["start", "turn"]);
}, 20_000);

it("gets nothing ready for a command or a shell line", async () => {
  for (const t of ["", "  ", "/plan x", "!ls", " /undo"]) talk.typing(t);
  talk.submit("x");
  await answered(1);
  expect(log()).toEqual(["start", "turn"]);
}, 20_000);

it("ends what no longer fits, and what is left when the screen goes", async () => {
  talk.typing("a");
  await logged("start --ahead");
  talk.setMode("plan");
  talk.typing("ab");
  await vi.waitFor(() => expect(log().sort()).toEqual(["end", "start --ahead", "start --ahead --plan-mode"]), { timeout: 8000 });
  talk.stop();
  await vi.waitFor(() => expect(log().filter((l) => l === "end")).toHaveLength(2), { timeout: 8000 });
}, 20_000);

it("starts one the usual way when the one made ready has ended, without trying at every key", async () => {
  vi.stubEnv("AHEAD_BREAKS", "1");
  talk.typing("a");
  await logged("start --ahead");
  await new Promise((r) => setTimeout(r, 300));
  talk.typing("ab");
  talk.submit("abc");
  await answered(1);
  expect(log()).toEqual(["start --ahead", "start", "turn"]);
}, 20_000);
