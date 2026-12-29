import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { renderToString, Text } from "ink";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mandrillPaths } from "../src/core/paths.js";
import { Conversation } from "../src/tui/conversation.js";
import { Held, type SessionRow } from "../src/tui/held.js";
import { appendEntry, listSessions, loadSession, markSession } from "../src/tui/session.js";
import { openSessions, Sessions, sessionsKey, shownRows, type SessionsKey, type SessionsState, type SessionsWish } from "../src/tui/sessions.js";
import { tempRepo } from "./helpers.js";

const row = (id: string, over: Partial<SessionRow> = {}): SessionRow => ({ id, title: `about ${id}`, group: "done", state: "done", says: `${id} is done`, full: `${id} is done`, at: 0, pinned: false, fresh: false, here: false, ...over });

describe("the list of conversations", () => {
  const rows = [row("w", { group: "needs", state: "asks", says: "Which one?", full: "Which one?\n  1. A\n  2. B" }), row("b", { group: "working", state: "working" }), row("c")];
  /** Types one key after the other; the last wish counts. */
  const press = (keys: (string | [string, SessionsKey])[], from: SessionsState = openSessions(null), of = rows) => {
    let state = from;
    let wish: SessionsWish | undefined;
    for (const k of keys) ({ state, wish } = typeof k === "string" ? sessionsKey(state, of, k, {}) : sessionsKey(state, of, ...k));
    return { state, wish };
  };
  const enter: [string, SessionsKey] = ["", { return: true }];
  const down: [string, SessionsKey] = ["", { downArrow: true }];
  const esc: [string, SessionsKey] = ["", { escape: true }];
  const ctrl = (ch: string): [string, SessionsKey] => [ch, { ctrl: true }];

  it("opens the picked one, and starts a new one from what is typed", () => {
    expect(press([down, enter]).wish).toEqual({ kind: "open", id: "b" });
    expect(press([down, down, down, ["", { rightArrow: true }]]).wish).toEqual({ kind: "open", id: "c" });
    expect(press(["fix it", enter]).wish).toEqual({ kind: "begin", text: "fix it" });
    expect(press(["fix it\r"]).wish).toEqual({ kind: "begin", text: "fix it" });
    expect(press([esc]).wish).toEqual({ kind: "back" });
    expect(press(["fix", esc])).toMatchObject({ state: { editor: { text: "" } }, wish: undefined });
  });

  it("looks at one without opening it, and sends what is typed there to it", () => {
    const { state } = press([" "]);
    expect(state.peek).toBe(true);
    expect(press(["2", enter], state).wish).toEqual({ kind: "say", id: "w", text: "2" });
    expect(press([" "], state).state.peek).toBe(false);
    expect(press(["a b"], state).state.editor.text).toBe("a b");
  });

  it("stops one at work at once, and takes a finished one off only when asked twice", () => {
    expect(press([down, ctrl("x")]).wish).toEqual({ kind: "end", id: "b" });
    const once = press([down, down, ctrl("x")]);
    expect(once).toMatchObject({ wish: undefined, state: { armed: "c" } });
    expect(press([ctrl("x")], once.state).wish).toEqual({ kind: "end", id: "c" });
    expect(press([["", { upArrow: true }], down, ctrl("x")], once.state).wish).toBeUndefined();
  });

  it("finds by name and state, renames and pins", () => {
    expect(shownRows(press([ctrl("f"), "t C"]).state, rows).rows).toEqual([rows[2]]);
    expect(press([ctrl("f"), "t c", enter]).wish).toEqual({ kind: "open", id: "c" });
    expect(shownRows(press(["s:work"]).state, rows).rows).toEqual([rows[1]]);
    expect(press([ctrl("r"), "!", enter]).wish).toEqual({ kind: "name", id: "w", text: "about w!" });
    expect(press([ctrl("t")]).wish).toEqual({ kind: "pin", id: "w" });
  });

  it("folds the finished ones, and draws within its size", () => {
    const many = [rows[0]!, rows[1]!, ...Array.from({ length: 30 }, (_, i) => row(`d${i}`, { title: "long ".repeat(30), says: "said ".repeat(40) }))];
    const folded = shownRows(openSessions(null), many);
    expect([folded.rows.length, folded.more]).toEqual([10, 22]);
    const end = press([["", { end: true }], enter], openSessions(null), many);
    expect(end.state).toMatchObject({ all: true, picked: "d8" });
    for (const state of [openSessions(null), end.state, press([" "], undefined, many).state, press(["?"], undefined, many).state])
      for (const [width, height] of [[50, 16], [80, 24], [160, 50]] as const) {
        const text = renderToString(createElement(Sessions, { state, rows: many, input: () => createElement(Text, null, "INPUT"), now: 60_000, frame: 0, width, height }), { columns: width });
        const lines = text.split("\n");
        expect(lines.length).toBeLessThanOrEqual(height);
        expect(Math.max(...lines.map((l) => l.length))).toBeLessThanOrEqual(width);
        expect(text).toContain("INPUT");
        if (height > 20) expect(text).toContain("❯");
      }
    const text = renderToString(createElement(Sessions, { state: openSessions(null), rows, input: () => null, now: 120_000, frame: 0, width: 80, height: 24 }), { columns: 80 });
    expect(text).toMatch(/1 needs you · 1 working · 1 finished[\s\S]*Needs you\n *❯ ✻ about w +Which one\? +2m\n[\s\S]*Working\n[\s\S]*Finished\n/);
  });
});

describe("several conversations at once", () => {
  const none = () => {};
  let held: Held;
  /** Turns that say what they were asked, take their time for "slow", and ask first for "ask". */
  const cli = `process.on("message", (m) => {
    const tell = (event) => process.send({ type: "chat", event });
    const end = (text) => { tell({ kind: "said", text }); process.disconnect(); };
    if (m.type === "interrupt") process.exit(130);
    if (m.type === "answer") return end("so it is " + m.answers[0]);
    if (m.type !== "start") return;
    const { text } = m.turn;
    if (text.includes("ask")) return tell({ kind: "ask", id: 1, asked: { questions: [{ question: "Which?", options: ["red", "blue"] }] } });
    if (!text.includes("slow")) end("did " + text);
  }); process.send({ type: "chat", event: { kind: "ready" } });`;
  beforeEach(() => {
    vi.stubEnv("XDG_STATE_HOME", mkdtempSync(path.join(tmpdir(), "mandrill-state-")));
    const paths = mandrillPaths(tempRepo());
    held = new Held((session) => new Conversation({
      paths, packageName: "m", version: "0.0.0", model: "m", cli: { command: process.execPath, args: ["-e", cli, "--"] }, ownInstaller: true, help: "", session,
      onOpen: (id) => held.open(id), onPanel: none, onProviders: none, onSettings: none, onQuit: none, onDraft: none,
    }));
    held.start();
  });
  afterEach(() => held.stop());
  const row = (title: string) => held.rows().find((r) => r.title === title);
  const until = (title: string, state: SessionRow["state"]) => vi.waitFor(() => expect(row(title)?.state).toBe(state), { timeout: 6_000, interval: 20 });

  it("goes on with one while another is on screen, and tells how they stand", async () => {
    held.talk.submit("slow work");
    const first = held.talk;
    held.look();
    expect(held.begin("quick thing")).toHaveProperty("id");
    held.begin("ask me");
    await until("ask me", "asks");
    await until("quick thing", "done");
    expect(held.rows().map((r) => [r.group, r.title, r.fresh])).toEqual([["needs", "ask me", false], ["working", "slow work", false], ["done", "quick thing", true]]);
    expect(held.others).toEqual({ waiting: 1, working: 0, done: 1 });
    expect(held.mayQuit()).toMatch(/1 other conversation is/);
    expect(held.mayQuit()).toBeNull();
    held.open(row("quick thing")!.id);
    expect(held.talk.state.entries.at(-1)).toMatchObject({ kind: "answer", text: "did quick thing" });
    expect(held.others).toEqual({ waiting: 1, working: 1, done: 0 });
    expect(held.say(row("ask me")!.id, "2")).toBeNull();
    await until("ask me", "done");
    expect(row("ask me")!.says).toBe("so it is blue");
    held.end(row("slow work")!.id);
    await vi.waitFor(() => expect(first.working).toBe(false), { timeout: 6_000 });
    expect(row("slow work")!.says).toMatch(/^Stopped/);
  }, 20_000);

  it("takes up one from the disk, once, and drops one in which nothing was said", async () => {
    const { dir } = held.talk;
    appendEntry(dir, "old", { kind: "user", text: "an old one" });
    appendEntry(dir, "old", { kind: "bad", text: "it broke" });
    expect(held.rows()).toMatchObject([{ id: "old", state: "failed", says: "it broke" }]);
    held.open("old");
    const { talk } = held;
    expect(talk.state.entries).toHaveLength(2);
    talk.submit("/resume old");
    expect(held.talk).toBe(talk);
    held.open(null);
    held.open("old");
    expect(held.talk).toBe(talk);
    expect(loadSession(dir, "old")).toHaveLength(2);
    expect(held.say("old", "/settings")).toMatch(/open one/);
    expect(held.begin("/nonsense")).toHaveProperty("problem");
  });

  it("takes one off the list but not off the disk, and brings it back when it is opened", () => {
    const { dir } = held.talk;
    appendEntry(dir, "x", { kind: "user", text: "x" });
    held.mark("x", { name: "better", pinned: true });
    expect(held.rows()).toMatchObject([{ title: "better", group: "pinned" }]);
    held.end("x");
    expect(held.rows()).toEqual([]);
    expect(listSessions(dir)).toMatchObject([{ id: "x", title: "better", hidden: true }]);
    held.open("x");
    expect(held.rows()).toHaveLength(1);
    markSession(dir, "x", { name: undefined });
    expect(listSessions(dir)[0]!.title).toBe("x");
  });
});
