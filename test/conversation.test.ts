import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ModelSource } from "../src/agents/models.js";
import { loadConfig } from "../src/core/config.js";
import { workPaths, mandrillPaths } from "../src/core/paths.js";
import { loadChat, printOf, saveChat } from "../src/chat/store.js";
import { askingIn, Conversation, type ConversationOptions, type ConversationState } from "../src/tui/conversation.js";
import { tempRepo } from "./helpers.js";

/** A stand-in for the CLI: answers each call by its first arguments, as the real one would print it. No model is called. */
function fakeCli(cases: string): string[] {
  const file = path.join(mkdtempSync(path.join(tmpdir(), "mandrill-cli-")), "cli.mjs");
  writeFileSync(file, `const args = process.argv.slice(2);\nconst has = (...a) => a.every((x) => args.includes(x));\nconst say = (o) => console.log(typeof o === "string" ? o : JSON.stringify(o));\n${cases}\n`);
  chmodSync(file, 0o755);
  return [file];
}

/** `mandrill chat` as the real one speaks over its channel; `body` gets the turn it was given. */
const chat = (body: string) => `
  const tell = (event) => process.send({ type: "chat", event });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  if (args[0] !== "chat") process.exit(3);
  process.on("message", async (m) => {
    if (m.type !== "start") return;
    const { turn } = m;
    await (async () => { ${body} })();
    if (process.connected) process.disconnect();
  });
  tell({ kind: "ready" });`;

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
    onDraft: () => {},
    ...over,
  });
}

const until = (talk: Conversation, when: (s: ConversationState) => boolean) =>
  new Promise<ConversationState>((resolve, reject) => {
    const late = setTimeout(() => reject(new Error(`still ${JSON.stringify(talk.state)}`)), 4_500);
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
  it("answers through Mandrill as it is written, tells its listeners, and keeps the conversation for later", async () => {
    const talk = talkTo(chat(`tell({ kind: "text", text: "It ", start: true }); tell({ kind: "text", text: "is" }); await sleep(100); tell({ kind: "said", text: "It is " + turn.text });`));
    talk.submit("what is this?");
    expect(talk.state.crew).toEqual(["Mandrill"]);
    await until(talk, (s) => s.writing === "It is");
    const s = await until(talk, (s) => !s.busy);
    expect(s.writing).toBe("");
    expect(s.entries.map((e) => [e.kind, e.text])).toEqual([["user", "what is this?"], ["answer", "It is what is this?"]]);
    const later = new Conversation({ ...talk.o, continueLast: true });
    expect(later.state.entries.slice(0, 2)).toEqual(s.entries);
    expect(later.history).toEqual(["what is this?"]);
  });

  it("says what Mandrill is at: waiting for the model, its thinking, the answer", async () => {
    const talk = talkTo(chat(`const at = (e) => (tell(e), sleep(80));
      await at({ kind: "text", text: "", start: true }); await at({ kind: "thought", text: "The price" }); await at({ kind: "text", text: "It" }); tell({ kind: "said", text: "It is" }); await sleep(80);`));
    const seen: string[] = [];
    talk.subscribe(() => {
      const { busy, thought, writing } = talk.state;
      const now = busy && [busy.label, thought, writing].join("|");
      if (now && now !== seen.at(-1)) seen.push(now);
    });
    talk.submit("x");
    await until(talk, (s) => !s.busy);
    const times = ["thinking it over||", "thinking|The price|", "answering||It"].map((s) => seen.indexOf(s));
    expect(times[0]).toBe(0);
    expect(times).toEqual([...times].sort((a, b) => a - b));
    expect(times).not.toContain(-1);
  });

  it("tells Mandrill what happened since its last turn, and whether it may change anything", async () => {
    const talk = talkTo(chat(`tell({ kind: "said", text: JSON.stringify(turn) });`));
    talk.submit("one");
    await until(talk, (s) => !s.busy);
    talk.submit("!echo from-shell");
    await until(talk, (s) => !s.busy);
    talk.submit("/mode");
    talk.submit("two");
    await until(talk, (s) => !s.busy);
    const [first, second] = said(talk.state, "answer").map((t) => JSON.parse(t));
    expect(first).toEqual({ text: "one", talk: "", since: "" });
    expect(second).toMatchObject({ text: "two", planMode: true, since: "User ran: echo from-shell\nOutput: from-shell" });
    expect(second.talk).toContain("User: one");
  });

  it("hands on what is typed while Mandrill works, and keeps what comes too late or is a command for afterwards", async () => {
    const talk = talkTo(chat(`
      if (turn.text !== "start") return tell({ kind: "said", text: "then " + turn.text });
      tell({ kind: "doing", text: "x" });
      process.on("message", async (m) => { if (m.text !== "left") return; tell({ kind: "heard", count: 1 }); });
      await sleep(500);`));
    talk.submit("start");
    await until(talk, (s) => s.busy?.label === "x");
    for (const t of ["left", "and more", "!echo cmd", "last"]) talk.submit(t);
    expect(talk.state.queued).toHaveLength(4);
    const s = await until(talk, (s) => !s.busy && said(s, "answer").includes("then last"));
    expect(s.entries.filter((e) => e.kind !== "ok").map((e) => e.text)).toEqual(["start", "left", "and more", "then and more", "echo cmd", "echo cmd", "cmd", "last", "then last"]);
    expect(s.queued).toEqual([]);
  });

  const working = `
      if (turn.aside) return tell({ kind: "said", text: JSON.stringify(turn) });
      if (turn.text !== "start") return tell({ kind: "said", text: "then " + turn.text });
      let heard = 0;
      process.on("message", (m) => { if (m.type === "say") heard++; if (m.type === "unsay") tell({ kind: "unsaid", count: heard }), (heard = 0); if (m.type === "interrupt") process.exit(130); });
      tell({ kind: "doing", text: "x" });
      await sleep(60_000);`;

  it("answers a side question while it works, and keeps it out of the conversation", async () => {
    const talk = talkTo(chat(working));
    talk.submit("start");
    await until(talk, (s) => s.busy?.label === "x");
    talk.submit("/btw which file was it?");
    let s = await until(talk, (s) => s.asides[0]?.state === "done");
    expect(JSON.parse(s.asides[0]!.answer)).toMatchObject({ text: "which file was it?", situation: "You are at work: x.", aside: [], talk: "User: start" });
    expect(s).toMatchObject({ aside: 0, queued: [], busy: { label: "x" } });
    expect(s.entries.map((e) => e.text)).toEqual(["start"]);
    talk.submit("/btw and the other?");
    s = await until(talk, (s) => s.asides[1]?.state === "done");
    expect(JSON.parse(s.asides[1]!.answer).aside).toEqual([{ question: "which file was it?", answer: s.asides[0]!.answer }]);
    talk.showAside(null);
    talk.submit("/btw");
    expect(talk.state.aside).toBe(1);
    talk.interrupt();
    await until(talk, (s) => !s.busy);
  });

  it("sends what waits at once when told to, without a word of having been stopped", async () => {
    const talk = talkTo(chat(working));
    talk.submit("start");
    await until(talk, (s) => s.busy?.label === "x");
    talk.sendNow(); // nothing waits
    talk.submit("now this");
    expect(talk.state.hurries).toBe(true);
    talk.sendNow();
    const s = await until(talk, (s) => !s.busy && said(s, "answer").length > 0);
    expect(s.entries.map((e) => e.text)).toEqual(["start", "now this", "then now this"]);
  });

  it("says where things stand to a user who was away, once, and only after a real conversation", async () => {
    const answers = chat(`tell({ kind: "said", text: turn.aside ? "We raise\\n the price; " + "x".repeat(900) : "ok" });`);
    const talk = talkTo(answers);
    vi.useFakeTimers({ toFake: ["Date"] });
    const later = vi.spyOn(globalThis, "setTimeout");
    /** Lets the wait for a user who is away pass; whether there was one. */
    const pass = () => {
      const wait = later.mock.calls.findLast(([, ms]) => ms! > 170_000 && ms! <= 180_000);
      later.mockClear();
      (wait?.[0] as undefined | (() => void))?.();
      return !!wait;
    };
    try {
      talk.submit("/recap");
      expect(talk.state.entries.at(-1)!.text).toBe("Nothing to sum up yet.");
      talk.away(true);
      expect(pass()).toBe(false); // nothing was done here yet
      for (const [i, t] of ["one", "two", "three"].entries()) {
        talk.submit(t);
        await until(talk, (s) => !s.busy);
        expect(pass()).toBe(true);
        expect(talk.state.recapping).toBe(i === 2);
      }
      const s = await until(talk, (s) => !s.recapping);
      const recap = s.entries.at(-1)!;
      expect(recap).toMatchObject({ kind: "recap", text: expect.stringMatching(/^We raise the price; x+…$/) });
      expect(recap.text).toHaveLength(400);
      talk.away(false);
      talk.away(true);
      pass();
      expect(talk.state.recapping).toBe(false); // it was said
    } finally {
      vi.useRealTimers();
      later.mockRestore();
    }
  });

  it("says how long a turn took when it took a while, and what the model thinks about meanwhile", async () => {
    const talk = talkTo(chat(`tell({ kind: "doing", text: "Bash npm test" }); await sleep(100); tell({ kind: "tool", tool: { title: "Bash(npm test)", detail: "", bad: true } }); await sleep(100); tell({ kind: "doing", text: "Edit a.ts" }); await sleep(100); tell({ kind: "text", text: "", start: true }); await sleep(100);`));
    const seen = new Set<string>();
    talk.subscribe(() => talk.state.busy && seen.add(talk.state.busy.label));
    const now = Date.now();
    talk.submit("go");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 66_000);
    const s = await until(talk, (s) => !s.busy).finally(() => clock.mockRestore());
    expect([...seen]).toEqual(["thinking it over", "Bash npm test", "looking at what failed", "Edit a.ts", "going over the change"]);
    expect(s.entries.at(-1)).toMatchObject({ kind: "took", text: expect.stringMatching(/^[A-Z][a-z]+ for 1m ?0?[56]s$/) });
  });

  it("drops its own steps when the user has it plan the work instead", async () => {
    const talk = talkTo(chat(`
      tell({ kind: "todo", items: [{ text: "a", status: "now" }, { text: "b", status: "open" }] });
      await new Promise((r) => process.on("message", (m) => m.type === "say" && r()));
      tell({ kind: "heard", count: 1 }); tell({ kind: "crew", args: ["plan", "--json", "--", "g"] }); await sleep(60_000);`));
    talk.submit("go");
    await until(talk, (s) => s.todo.length === 2);
    talk.submit("plan it instead");
    expect((await until(talk, (s) => s.busy?.label === "planning")).todo).toEqual([]);
    talk.stop();
  });

  it("drops the steps of a turn that is over once other work begins", async () => {
    const talk = talkTo(`if (args[0] === "plan") { console.log("{}"); process.exit(0); }` + chat(`tell({ kind: "todo", items: [{ text: "a", status: "now" }] });`));
    talk.submit("go");
    expect((await until(talk, (s) => !s.busy)).todo).toHaveLength(1);
    talk.submit("/plan add a cart");
    expect(talk.state.todo).toEqual([]);
    await until(talk, (s) => !s.busy);
  });

  it("gives back what waits, to be written anew", async () => {
    const drafts: string[] = [];
    const talk = talkTo(chat(working), { onDraft: (t) => drafts.push(t) });
    talk.submit("start");
    await until(talk, (s) => s.busy?.label === "x");
    talk.submit("one");
    talk.submit("two");
    talk.takeBack();
    await until(talk, (s) => !s.queued.length);
    for (const t of ["three", "!echo a"]) talk.submit(t);
    talk.takeBack();
    expect(talk.state.queued).toEqual(["three"]);
    talk.takeBack();
    await until(talk, (s) => !s.queued.length);
    expect(drafts).toEqual(["one\ntwo", "!echo a", "three"]);
    talk.interrupt();
    await until(talk, (s) => !s.busy);
  });

  it("puts Mandrill's question to the user, and stops its turn when asked to, but not the conversation", async () => {
    const talk = talkTo(chat(`
      process.on("message", (m) => { if (m.type === "answer") tell({ kind: "text", text: "you said " + m.answers.join("/") }); if (m.type === "interrupt") process.exit(130); });
      tell({ kind: "ask", id: 7, asked: { questions: [{ question: "Which?", options: ["a", "b"] }] } }); await sleep(60_000);`));
    talk.submit("go");
    await until(talk, (s) => s.question !== null);
    expect(askingIn(talk.state)?.questions[0]!.options).toEqual(["a", "b"]);
    talk.answer(["b"]);
    await until(talk, (s) => s.writing === "you said b");
    talk.interrupt();
    const s = await until(talk, (s) => !s.busy);
    expect(s.entries.map((e) => [e.kind, e.text]).slice(1)).toEqual([["ask", "Mandrill asked:\nWhich?\n  → b"], ["answer", "you said b"], ["info", expect.stringMatching(/^Stopped/)]]);
  });

  it("shows the crew at work for Mandrill, and what it changed itself", async () => {
    const talk = talkTo(chat(`
      tell({ kind: "todo", items: [{ text: "a", status: "now" }] });
      tell({ kind: "crew", args: ["do", "--", "add x"] }); tell({ kind: "line", text: "Capuchin is working…" }); tell({ kind: "working", working: [{ name: "Howler", job: "reviewing the change" }] }); await sleep(150); tell({ kind: "working", working: [] }); await sleep(100); tell({ kind: "crewDone" }); await sleep(100);
      tell({ kind: "tool", tool: { title: "Update(a.ts)", detail: "- 1\\n+ 2", diff: true } });
      tell({ kind: "perform", command: "/model other" }); tell({ kind: "perform", command: "/run x" });`));
    talk.submit("go");
    const during = await until(talk, (s) => !!s.working?.length);
    expect([during.fastDo, during.graphShown, during.working]).toMatchObject([{ task: "add x", steps: [{ text: "Capuchin is working" }] }, true, [{ name: "Howler" }]]);
    await until(talk, (s) => s.working?.length === 0); // between two agents nobody is shown
    const after = await until(talk, (s) => !s.fastDo);
    expect([after.working, after.crew]).toEqual([null, ["Mandrill"]]);
    const s = await until(talk, (s) => !s.busy);
    expect([s.fastDo, s.graphShown, s.model, s.todo.length]).toEqual([null, false, "other", 1]);
    expect(s.entries.find((e) => e.kind === "tool")).toMatchObject({ text: "Update(a.ts)", tool: { detail: "- 1\n+ 2", diff: true } });
  });

  it("takes the last message back: its edits, the conversation since, and the words into the input", async () => {
    const drafts: string[] = [];
    const talk = talkTo(chat(`tell({ kind: "said", text: "ok" });`), { onDraft: (t) => drafts.push(t) });
    const { root } = talk.o.paths;
    talk.submit("/undo");
    expect(said(talk.state, "info").at(-1)).toMatch(/nothing to take back/);
    for (const t of ["first", "second"]) {
      talk.submit(t);
      await until(talk, (s) => !s.busy);
    }
    const before = path.join(root, "copies");
    mkdirSync(before);
    writeFileSync(path.join(before, "app.ts"), "old\n");
    writeFileSync(path.join(root, "app.ts"), "new\n");
    writeFileSync(path.join(root, "made.ts"), "x");
    writeFileSync(path.join(root, "mine.ts"), "changed by hand since");
    const file = (p: string, was: boolean) => ({ path: p, was, left: printOf(path.join(root, p)) });
    saveChat(root, talk.state.session, { of: "claude", past: { session: "s", at: "u2" }, turns: [{ prompt: "second", past: { session: "s", at: "u1" }, before, files: [file("app.ts", true), file("made.ts", false), { path: "mine.ts", was: false, left: "other" }] }] });
    talk.submit("/undo");
    expect([readFileSync(path.join(root, "app.ts"), "utf8"), existsSync(path.join(root, "made.ts")), existsSync(path.join(root, "mine.ts"))]).toEqual(["old\n", false, true]);
    expect(drafts).toEqual(["second"]);
    expect(said(talk.state, "user")).toEqual(["/undo", "first"].slice(1));
    expect(said(talk.state, "info").at(-1)).toMatch(/app\.ts, made\.ts.*left alone: mine\.ts/);
    expect(loadChat(root, talk.state.session)?.past).toEqual({ session: "s", at: "u1", cut: true });
    expect(new Conversation({ ...talk.o, continueLast: true }).state.entries.some((e) => e.text === "second")).toBe(false);
  });

  it("does /setup and /do at once in the home folder or where there is no repository", async () => {
    const cli = `say(args.filter((a) => !a.startsWith("--conversation")).join(" "));`;
    const talk = talkTo(cli);
    talk.submit("/setup install docker");
    expect(said(await until(talk, (s) => said(s, "answer").length > 0), "answer")).toEqual(["do --home -- install docker"]);
    const plain = talkTo(cli, { paths: workPaths(mkdtempSync(path.join(tmpdir(), "mandrill-plain-"))) });
    plain.submit("/do set it up");
    expect(said(await until(plain, (s) => said(s, "answer").length > 0), "answer")).toEqual(["do -- set it up"]);
  });

  it("asks Silverback's questions before a change, follows its steps, then waits for what is next", async () => {
    const talk = talkTo(`
      if (has("--questions")) say({ questions: [{ question: "Which store?", options: ["redis"] }, { question: "TTL?", options: [] }] });
      else { say("Capuchin is working…"); say("gate: npm test"); say("task: " + args.at(-1)); }`);
    const steps: string[][] = [];
    talk.subscribe(() => talk.state.fastDo && steps.push(talk.state.fastDo.steps.map((x) => x.text)));
    talk.submit("/do add a cache");
    await until(talk, (s) => s.planning?.stage === "answering");
    expect(askingIn(talk.state)?.questions).toHaveLength(2);
    talk.answer(["redis", "-"]);
    expect(said(talk.state, "ask")).toEqual(["Silverback asked:\nWhich store?\n  → redis\nTTL?\n  → (left open)"]);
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
    expect(talk.state.queued).toEqual(["/memory"]); // it waits its turn
    talk.interrupt();
    await until(talk, (s) => !s.busy && said(s, "bad").length === 1);
    expect(said(talk.state, "info")[0]).toMatch(/^Stopped after/); // no failure
    await until(talk, (s) => !s.busy);
    expect(said(talk.state, "bad")[0]).toMatch(/^exited with 2 after/);
  });

  it("takes what was said while a plan is made into the plan, and does not start on it afterwards", async () => {
    const talk = talkTo(`
      setTimeout(() => {
        if (has("chat")) process.exit(3);
        else if (has("--questions")) say({ questions: [], brief: "b" });
        else if (has("--revise")) { console.error("revised with " + args.join(" ")); process.exitCode = 1; }
        else console.log(JSON.stringify({ version: 1, id: "p1", goal: "g", summary: "", createdAt: "", model: "m", costUsd: 0, nodes: [], expansions: [] }));
      }, 150);`);
    talk.submit("/plan g");
    expect(talk.state.steers).toBe(false);
    talk.submit("use postgres");
    await until(talk, (s) => !s.busy && s.planning?.stage === "confirming" && s.queued.length === 0);
    expect(said(talk.state, "user")).toEqual(["/plan g", "use postgres"]);
    talk.answer(["yes"]);
    talk.submit("and tests");
    const s = await until(talk, (s) => !s.busy && said(s, "out").some((t) => t.includes("revised with")));
    expect(said(s, "out").join("\n")).toMatch(/revised with .*and tests/);
    expect(s.queued).toEqual([]);
    expect(said(s, "bad").join()).not.toContain("exited with 3"); // Mandrill was not sent off with it
  });

  it("gives the CLI the picked model and its own environment, and a shell line neither", async () => {
    const talk = talkTo(`say([process.env.MANDRILL_MODEL, process.env.EXTRA].join());`);
    talk.o.cli.env = { EXTRA: "1" };
    talk.submit("/model other");
    talk.submit("/index");
    await until(talk, (s) => !s.busy);
    expect(said(talk.state, "out")).toEqual(["other,1"]);
    talk.submit('!node -p "typeof process.env.EXTRA"'); // the same in every system's shell
    await until(talk, (s) => !s.busy);
    expect(said(talk.state, "out")[1]).toBe("undefined");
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

  it("sets one effort for every project, also over what a project's file says where it was typed", () => {
    const talk = talkTo("");
    const { paths } = talk.o;
    const other = mandrillPaths(tempRepo());
    talk.submit("/effort");
    talk.submit("/effort lots");
    expect([said(talk.state, "info")[0], said(talk.state, "bad")[0]]).toEqual([expect.stringContaining("Effort: auto"), expect.stringContaining("/effort takes auto, low")]);
    talk.submit("/effort xhigh");
    expect([talk.state.effort, loadConfig(paths.config).effort, loadConfig(other.config).effort]).toEqual(["xhigh", "xhigh", "xhigh"]);
    mkdirSync(paths.dir, { recursive: true });
    writeFileSync(paths.config, JSON.stringify({ effort: "max" }));
    expect(loadConfig(paths.config).effort).toBe("max");
    talk.submit("/effort low");
    expect([loadConfig(paths.config).effort, loadConfig(other.config).effort]).toEqual(["low", "low"]);
    expect(talk.saveSetting("project", "effort", "medium").ok).toBe(true); // the settings screen goes over the pick
    expect([talk.state.effort, loadConfig(paths.config).effort]).toEqual(["medium", "medium"]);
    talk.submit("/effort auto");
    expect(loadConfig(paths.config).effort).toBe("auto");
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
      else if (args[0] === "chat") { process.on("message", (m) => process.send({ type: "chat", event: { kind: "said", text: m.turn.situation } }, () => process.disconnect())); process.send({ type: "chat", event: { kind: "ready" } }); }
      else say("[]");`);
    talk.submit("/do add it");
    await until(talk, (s) => s.planning?.stage === "following");
    expect(talk.state.planning).toMatchObject({ apart: "x1" });
    expect(said(talk.state, "info").join("\n")).toContain("/merge x1");
    talk.submit("and more");
    expect(said(await until(talk, (s) => said(s, "answer").length > 0), "answer")[0]).toMatch(/branch of its own, x1: add it.*delegate with on/);
  });
});
