import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ModelSource } from "../src/agents/models.js";
import { loadConfig } from "../src/core/config.js";
import { workPaths, mandrillPaths } from "../src/core/paths.js";
import { Conversation, type ConversationOptions, type ConversationState } from "../src/tui/conversation.js";
import { tempRepo } from "./helpers.js";

/** A stand-in for the CLI: answers each call by its first arguments, as the real one would print it. No model is called. */
function fakeCli(cases: string): string[] {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "mandrill-cli-")), "cli.mjs");
  writeFileSync(file, `const args = process.argv.slice(2);\nconst has = (...a) => a.every((x) => args.includes(x));\nconst say = (o) => console.log(typeof o === "string" ? o : JSON.stringify(o));\n${cases}\n`);
  chmodSync(file, 0o755);
  return [file];
}

function talkTo(cases: string, over: Partial<ConversationOptions> = {}): Conversation {
  return new Conversation({
    paths: mandrillPaths(tempRepo()),
    packageName: "mandrill-cli",
    version: "0.0.0",
    model: "m",
    cli: { command: process.execPath, args: fakeCli(cases) },
    ownInstaller: true, // asks npm nothing
    help: "HELP",
    onPanel: () => {},
    onProviders: () => {},
    onSettings: () => {},
    onQuit: () => {},
    ...over,
  });
}

const until = (talk: Conversation, when: (s: ConversationState) => boolean) =>
  new Promise<ConversationState>((resolve, reject) => {
    const late = setTimeout(() => reject(new Error(`still ${JSON.stringify(talk.state)}`)), 10_000);
    const check = () => {
      if (!when(talk.state)) return;
      clearTimeout(late);
      off();
      resolve(talk.state);
    };
    const off = talk.subscribe(check);
    check();
  });
const said = (s: ConversationState, kind: string) => s.entries.filter((e) => e.kind === kind).map((e) => e.text);

describe("Conversation", () => {
  it("answers plain text through Bonobo, tells its listeners, and keeps the conversation for later", async () => {
    const talk = talkTo(`say({ intent: "answer", answer: "It is " + args.at(-1), context: "" });`);
    talk.submit("what is this?");
    expect(talk.state.busy?.label).toBe("reading your message");
    expect(talk.state.crew).toEqual(["Bonobo"]);
    const s = await until(talk, (s) => !s.busy && s.entries.length === 2);
    expect(s.entries.map((e) => [e.kind, e.text])).toEqual([["user", "what is this?"], ["answer", "It is what is this?"]]);
    const later = new Conversation({ ...talk.o, continueLast: true });
    expect(later.state.entries.slice(0, 2)).toEqual(s.entries);
    expect(later.history).toEqual(["what is this?"]);
  });

  it("changes a setting said in plain words, once the user says yes", async () => {
    const talk = talkTo(`
      if (has("ask")) say({ intent: "settings", answer: "", context: null, command: args.at(-1).includes("bad") ? "/run x" : "/skills add a/b" });
      else say(args.join(" "));`);
    talk.submit("I want to add the skills of a/b");
    await until(talk, (s) => s.planning?.stage === "setting");
    expect(said(talk.state, "out")).toEqual([]);
    talk.submit("no");
    expect(talk.state.planning).toBeNull();
    talk.submit("add them after all");
    await until(talk, (s) => s.planning?.stage === "setting");
    talk.submit("yes, do it");
    const s = await until(talk, (s) => !s.busy && said(s, "out").length > 0);
    expect(said(s, "out")).toEqual(["skill add -- a/b"]);
    talk.submit("bad");
    expect(said(await until(talk, (s) => !s.busy && said(s, "bad").length > 0), "bad")[0]).toMatch(/which setting/);
  });

  it("does work apart from a project at once, in the home folder or where there is no repository", async () => {
    const talk = talkTo(`say(has("ask") ? { intent: "setup", answer: "", context: null } : args.filter((a) => !a.startsWith("--conversation")).join(" "));`);
    talk.submit("install docker");
    expect(said(await until(talk, (s) => said(s, "answer").length > 0), "answer")).toEqual(["do --home -- install docker"]);
    const plain = talkTo(`say(has("ask") ? { intent: "do", answer: "", context: null } : args.filter((a) => !a.startsWith("--conversation")).join(" "));`, { paths: workPaths(mkdtempSync(path.join(tmpdir(), "mandrill-plain-"))) });
    plain.submit("set it up");
    expect(said(await until(plain, (s) => said(s, "answer").length > 0), "answer")).toEqual(["do -- set it up"]);
  });

  it("asks Silverback's questions one at a time before a change, follows its steps, then waits for what is next", async () => {
    const talk = talkTo(`
      if (has("--questions")) say({ questions: [{ question: "Which store?", options: ["redis"] }, { question: "TTL?", options: [] }] });
      else { say("Capuchin is working…"); say("gate: npm test"); say("task: " + args.at(-1)); }`);
    const steps: string[][] = [];
    talk.subscribe(() => talk.state.fastDo && steps.push(talk.state.fastDo.steps.map((x) => x.text)));
    talk.submit("/do add a cache");
    await until(talk, (s) => s.planning?.stage === "answering");
    talk.submit("redis");
    expect(said(talk.state, "ask")).toEqual(["Silverback asks (1/2): Which store?", "Silverback asks (2/2): TTL?"]);
    talk.submit("-");
    const s = await until(talk, (s) => s.planning?.stage === "following");
    expect(steps.at(-1)).toEqual(["Capuchin is working", "gate: npm test"]);
    expect(said(s, "out").join("\n")).toContain("→ redis");
    expect(s.graphShown).toBe(false);
    talk.leave();
    expect(talk.state.planning).toBeNull();
  });

  it("puts an agent's command to the user and hands the answer back", async () => {
    const talk = talkTo(`
      process.send({ type: "permission", id: 1, question: { agent: "Capuchin", command: "npm install x", rules: ["npm install *"] } });
      process.on("message", (m) => { say(JSON.stringify(m.answer)); process.disconnect(); });`);
    talk.submit("/index");
    await until(talk, (s) => s.permit !== null);
    talk.settlePermit({ allow: false, note: "use the lockfile" });
    const s = await until(talk, (s) => !s.busy);
    expect(s.permit).toBeNull();
    expect(said(s, "out")).toEqual(['{"allow":false,"note":"use the lockfile"}']);
    expect(said(s, "info")).toEqual(["Not allowed: npm install x\nInstead: use the lockfile"]);
  });

  it("runs one command at a time, and says how a stopped or failed one ended", async () => {
    const talk = talkTo(`if (has("index")) setInterval(() => {}, 1000); else { console.error("no"); process.exitCode = 2; }`);
    talk.submit("/index");
    talk.submit("/memory");
    expect(said(talk.state, "info")).toEqual(["Busy with the last command; esc interrupts it."]);
    talk.interrupt();
    await until(talk, (s) => !s.busy);
    expect(said(talk.state, "bad")[0]).toMatch(/^interrupted after/);
    talk.submit("/memory");
    await until(talk, (s) => !s.busy);
    expect(said(talk.state, "bad")[1]).toMatch(/^exited with 2 after/);
  });

  it("gives the CLI the picked model and its own environment, and a shell line neither", async () => {
    const talk = talkTo(`say([process.env.MANDRILL_MODEL, process.env.EXTRA].join());`);
    talk.o.cli.env = { EXTRA: "1" };
    talk.submit("/model other");
    talk.submit("/index");
    await until(talk, (s) => !s.busy);
    expect(said(talk.state, "out")).toEqual(["other,1"]);
    talk.submit('!echo "[$EXTRA]"');
    await until(talk, (s) => !s.busy);
    expect(said(talk.state, "out")[1]).toBe("[]");
  });

  it("keeps the picked model for the plain CLI and for projects that choose none, and says when it cannot be used", () => {
    const talk = talkTo("");
    const elsewhere = tempRepo();
    talk.submit("/model ollama/x");
    talk.submit("/model openai/x");
    expect(said(talk.state, "bad").join()).toMatch(/OPENAI_API_KEY/);
    expect([loadConfig(talk.o.paths.config).model, loadConfig(mandrillPaths(elsewhere).config).model]).toEqual(["openai/x", "ollama/x"]);
    mkdirSync(path.join(elsewhere, ".mandrill"));
    writeFileSync(mandrillPaths(elsewhere).config, JSON.stringify({ model: "theirs" }));
    expect(loadConfig(mandrillPaths(elsewhere).config).model).toBe("theirs");
  });

  it("lists each source's models as it answers, and why one has none", async () => {
    let answer = (_: { value: string; displayName: string; description: string }[]) => {};
    const source = (name: string, list: ModelSource["list"], missing: string | null = null): ModelSource => ({ name, list, missing });
    const asked = vi.fn(async () => [{ value: "b/1", displayName: "b/1", description: "" }]);
    const talk = talkTo("", { sources: () => [source("claude", () => new Promise((r) => (answer = r))), source("b", asked), source("c", () => Promise.reject(new Error("no server"))), source("d", asked, "set D_KEY")] });
    const all = talk.loadModels();
    const s = await until(talk, (s) => s.models?.[1]?.models.length === 1 && s.models[2]!.problem !== null);
    expect(s.models!.map((g) => [g.name, g.loading, g.models.length, g.problem])).toEqual([["claude", true, 0, null], ["b", false, 1, null], ["c", false, 0, "no server"], ["d", false, 0, "set D_KEY"]]);
    answer([{ value: "sonnet", displayName: "Sonnet", description: "" }]);
    await all;
    await talk.loadModels();
    expect([talk.state.models![0]!.models.length, asked.mock.calls.length]).toEqual([1, 1]); // not asked again at once
    void talk.loadModels(false);
    expect(talk.state.models![0]!.problem).toMatch(/Claude Code/);
  });

  it("starts and resumes conversations, opens panels and quits without running anything", () => {
    const panels: string[] = [];
    let quit = false;
    const talk = talkTo("", { onPanel: (t) => panels.push(t), onQuit: () => (quit = true) });
    talk.submit("/help");
    const first = talk.state.session;
    talk.submit("/clear");
    expect(talk.state.entries).toEqual([]);
    expect(talk.state.session).not.toBe(first);
    talk.submit(`/resume ${first}`);
    expect(talk.state.entries.map((e) => e.text).slice(0, 2)).toEqual(["/help", "HELP"]);
    expect(talk.sessions().map((s) => s.title)).toEqual(["/help"]); // going back leaves no conversation of its own behind
    talk.submit("/usage");
    expect(panels).toEqual(["Usage"]);
    talk.submit("/update");
    expect(said(talk.state, "info").at(-1)).toContain("its own installer");
    talk.submit("/quit");
    expect(quit).toBe(true);
    expect(talk.working).toBe(false);
  });
});

describe("a change made beside other work", () => {
  it("is gone on with on its own branch, and named for the merge", async () => {
    const talk = talkTo(`
      if (args[0] === "do" && !args.includes("--questions")) { say(args.join(" ")); process.send({ type: "apart", id: "x1" }, () => process.disconnect()); }
      else if (args[0] === "ask") say(JSON.stringify({ intent: "continue", reply: "" }));
      else say("[]");`);
    talk.submit("/do add it");
    await until(talk, (s) => s.planning?.stage === "following");
    expect(talk.state.planning).toMatchObject({ apart: "x1" });
    expect(said(talk.state, "info").join("\n")).toContain("/merge x1");
    talk.submit("and more");
    await until(talk, (s) => said(s, "out").some((l) => l.includes("do --on x1 --")));
  });
});
