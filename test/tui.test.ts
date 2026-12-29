import { renderToString } from "ink";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import type { Graph, GraphState, TaskNode } from "../src/graph/schema.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { loadConfig } from "../src/core/config.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { openLines, searchHistory, View, type ViewProps } from "../src/tui/app.js";
import { agentsIn, atWork, sayWorking, shortPhase } from "../src/tui/agents.js";
import { parseStep, planFacts, stepLabel } from "../src/tui/conversation.js";
import { menuItems as realMenu, picksModel } from "../src/tui/commands.js";
import { argHint, atToken, ghostFor, menuItems as menuFor, parseInput, settingOf, suggest, talkOf, withAnswers, type MenuContext } from "../src/tui/commands.js";
import { duration, planTime, usd, wrapRow, type PlanRow } from "../src/tui/data.js";
import { at as textAt, edit, EMPTY, inputView, insert, rowsOf, verticalMove } from "../src/tui/editor.js";
import { headerRows } from "../src/tui/banner.js";
import { doSnapshot, FAST_DO_ID, graphLines, graphText, type Segment } from "../src/tui/graph.js";
import { answerOf, Permit, permitHeight } from "../src/tui/permit.js";
import { condense, quietLabel } from "../src/tui/condense.js";
import { CARD, gradient, LINE } from "../src/tui/theme.js";
import { appendEntry, appendHistory, listSessions, loadHistory, loadSession, loadSettings, saveSettings, sessionsDir } from "../src/tui/session.js";

const node = (id: string, dependsOn: string[] = [], kind: TaskNode["kind"] = "work"): TaskNode => ({
  id,
  kind,
  goal: `do ${id}`,
  dependsOn,
  writes: [`src/${id}/**`],
  reads: [],
  gates: { commands: null, review: null },
});

const graphOf = (nodes: TaskNode[]): Graph => ({
  version: 1,
  id: "add-rate-limit",
  goal: "add rate limiting",
  summary: "",
  createdAt: "2026-11-18T00:00:00.000Z",
  model: "m",
  costUsd: 0.1,
  nodes,
  expansions: [],
});

const fresh = { reason: null, runRecord: null, commit: null, costUsd: 0, startedAt: null, finishedAt: null };
const at = (s: number) => new Date(Date.UTC(2026, 10, 18, 12, 0, s)).toISOString();

describe("formatting", () => {
  it("formats durations, money and plan times", () => {
    expect([duration(40_000), duration(194_000), duration(3_725_000)]).toEqual(["40s", "3m14s", "1h02m"]);
    expect([usd(0), usd(0.2), usd(0.0041)]).toEqual(["$0.00", "$0.20", "$0.0041"]);
    expect(planTime("2026-11-18T13:21:02.579Z")).toBe("11-18 13:21");
  });
});

describe("wrapRow", () => {
  it("breaks at spaces, hangs the rest under the list mark, and cuts a word that is too long", () => {
    expect(wrapRow("short", 10)).toEqual(["short"]);
    expect(wrapRow("  - keep the token in memory", 14)).toEqual(["  - keep the", "    token in", "    memory"]);
    expect(wrapRow("abcdefghijklmnop", 6)).toEqual(["abcdef", "ghijkl", "mnop"]);
    expect(wrapRow(`${" ".repeat(30)}x`, 10).at(-1)?.trim()).toBe("x");
    expect(wrapRow("\x1b[31mred and long\x1b[0m", 6)).toHaveLength(1); // colour codes stay whole
  });
});

describe("graphLines", () => {
  const graph = graphOf([node("routes"), node("wire", ["routes"]), node("docs", ["routes"]), node("notes", ["routes", "wire"])]);
  const state: GraphState = {
    version: 1,
    graphId: graph.id,
    branch: "b",
    baseCommit: "c",
    updatedAt: at(0),
    nodes: {
      routes: { ...fresh, status: "passed", costUsd: 0.22, startedAt: at(0), finishedAt: at(71) },
      wire: { ...fresh, status: "running", startedAt: at(72) },
      docs: { ...fresh, status: "failed", costUsd: 0.1, startedAt: at(72), finishedAt: at(80), reason: "gate failed" },
      notes: { ...fresh, status: "pending" },
    },
  };

  const rowsOf = (...a: Parameters<typeof graphLines>) => graphText(graphLines(...a).lines).split("\n");
  /** The style of the cell at a row and column. */
  const cellAt = (lines: Segment[][], row: number, col: number): Segment | undefined => {
    let x = 0;
    for (const s of lines[row]!) {
      if (col < x + s.text.length) return s;
      x += s.text.length;
    }
  };

  it("lays the plan out in steps, top to bottom: a card per node, what runs side by side in one row", () => {
    const view = graphLines(graph, state, Date.parse(at(90)), 0, [{ name: "Capuchin", node: "wire", job: "working" }], 48, 1);
    expect(graphText(view.lines).split("\n").map((l) => l.trimEnd())).toEqual([
      "             ▐ ✔ routes     1m11s",
      "             ▐   Capuchin   $0.22",
      "╭────────────┬─────────┴────────────╮",
      "│            ▼                      ▼",
      "│  ▐ ✘ docs          8s   ▐ ⠋ wire         18s",
      "│  ▐   gate failed        ▐   Capuchin working",
      "╰──────────────────────┬────────────╯",
      "                       ▼",
      "             ▐ · notes",
      "             ▐   Capuchin",
    ]);
    expect(view.focusRow).toBe(4); // the running card
    expect(view.hidden).toBe(0);
  });

  it("draws roomier cards when the rows allow, never more rows than there are when a tighter way fits", () => {
    const height = (room?: number) => graphLines(graph, state, 0, 0, null, 48, room).lines.length;
    expect([height(), height(17), height(15), height(5)]).toEqual([18, 16, 10, 10]);
  });

  it("puts a node in the row after the last it waits for, so a row is what can run together", () => {
    // By its reader alone "look" could wait until just before "docs"; it can start with core.
    const rows = rowsOf(graphOf([node("base"), node("core", ["base"]), node("look", ["base"]), node("api", ["core"]), node("docs", ["api", "look"])]), null, 0, 0, null, 60, 1);
    const row = (id: string) => rows.findIndex((l) => l.includes(`· ${id}`));
    expect(row("look")).toBe(row("core"));
    expect(row("docs")).toBeGreaterThan(row("api"));
  });

  it("keeps cards that could swap in plan order, and takes an edge that skips a row around the cards", () => {
    const fan = rowsOf(graphOf([node("plan"), node("a", ["plan"]), node("b", ["plan"]), node("c", ["plan"]), node("merge", ["a", "b", "c"])]), null, 0, 0, null, 64, 1);
    expect(fan[4]).toMatch(/· a .*· b .*· c /);
    const skip = rowsOf(graphOf([node("setup"), node("core", ["setup"]), node("api", ["core"]), node("e2e", ["api", "setup"])]), null, 0, 0, null, 56, 1);
    for (const id of ["core", "api"]) expect(skip.find((l) => l.includes(`· ${id}`))!.trimStart()).toMatch(/^│ {2}▐/);
    // core and api stand right under what they wait for: straight arrows, no jog.
    expect(skip.filter((l) => l.includes("▼")).map((l) => l.indexOf("▼"))).toEqual(Array(3).fill(27));
  });

  it("gives lines that do not join tracks of their own, and passes one over the other where they cross", () => {
    const x = graphOf([node("a"), node("b"), node("c", ["a"]), node("d", ["a", "b"]), node("e", ["b"]), node("f", ["c", "e"]), node("g", ["d", "a"])]);
    const rows = rowsOf(x, null, 0, 0, null, 70, 1);
    const between = rows.slice(2, rows.findIndex((l) => l.includes("▼")));
    expect(between).toHaveLength(2); // a's lines and b's
    expect(between[0]).toContain("─│─"); // b's line comes down through a's, not into it
    expect(between.join("")).not.toContain("┼");
  });

  it("shows the part around the running card when a row is wider than the panel, and counts the rest", () => {
    const ids = "abcdefgh".split("");
    const wide = graphOf(ids.map((id) => node(id)));
    const running = { ...state, nodes: Object.fromEntries(ids.map((id) => [id, { ...fresh, status: id === "g" ? ("running" as const) : ("pending" as const) }])) };
    const view = graphLines(wide, running, 0, 0, null, 60, 1);
    expect(graphText(view.lines)).toContain("⠋ g");
    expect(view.hidden).toBeGreaterThan(3);
    for (const l of view.lines) expect(l.reduce((n, seg) => n + seg.text.length, 0)).toBeLessThanOrEqual(60);
  });

  it("names each node's agent: its own, Capuchin without one, Gibbon for an explore node", () => {
    const agent = { name: "saki-routes", specialty: "s", instructions: "i", model: null, effort: "low" as const };
    const crewed = { ...graphOf([node("look", [], "explore"), node("routes", ["look"]), node("docs", ["routes"])]), crew: { agents: [agent], assignments: [{ node: "routes", agent: "saki-routes" }] } };
    const rows = rowsOf(crewed, null, 0, 0, null, 40, 1);
    expect([rows[1], rows[4], rows[7]].map((r) => r?.replace(/^ *▐ */, "").trim())).toEqual(["Gibbon explores", "saki-routes", "Capuchin"]);
  });

  it("tints a card by its status and a line by where it leads, with a glint moving into the running node", () => {
    const f0 = graphLines(graph, state, 0, 0, null, 48, 1).lines;
    expect(cellAt(f0, 0, 14)?.bg).toBe(CARD.passed);
    expect(cellAt(f0, 4, 6)?.bg).toBe(CARD.failed);
    expect(cellAt(f0, 8, 16)?.bg).toBe(CARD.pending);
    expect(cellAt(f0, 3, 13)?.color).toBe(LINE.failed); // the arrowhead into the failed card
    expect(cellAt(f0, 7, 23)?.color).toBe(LINE.pending);
    const glint = (f: number) => [24, 25, 26, 27, 28, 29].map((c) => cellAt(graphLines(graph, state, 0, f, null, 48, 1).lines, 2, c)?.color);
    expect(new Set(glint(0)).size).toBe(2);
    expect(glint(0)).not.toEqual(glint(1)); // it moves
  });

  it("draws a running node, and the lines into it, in the colours of the agent at work on it", async () => {
    const { AGENT_STOPS } = await import("../src/tui/agents.js");
    const lines = (agent: string, frame: number) => graphLines(graph, state, 0, frame, [{ name: agent, node: "wire", job: "working" }], 48, 1).lines;
    const [dark, light] = [gradient(0, AGENT_STOPS.Capuchin), gradient(1, AGENT_STOPS.Capuchin)];
    expect(cellAt(lines("Capuchin", 0), 3, 36)?.color).toBe(light); // the arrowhead
    expect(cellAt(lines("Capuchin", 0), 4, 26)?.color).toBe(light); // the bar breathes: light at frame 0,
    expect(cellAt(lines("Capuchin", 10), 4, 26)?.color).toBe(dark); // dark half way
    expect(cellAt(lines("Macaque", 0), 4, 26)?.color).toBe(gradient(1, AGENT_STOPS.Macaque)); // another agent, its own colour
  });
});

describe("commands", () => {
  it("hands plain text to Bonobo, whatever it says", () => {
    for (const text of ["add slugify", "how does the cache work?"]) expect(parseInput(text, null)).toEqual({ kind: "ask", text });
    expect(parseInput("   ", null)).toBeNull();
    expect(parseInput("/merge", "p1")).toEqual({ kind: "cli", args: ["merge", "p1"] });
    expect(parseInput("/merge", null)).toMatchObject({ kind: "error" });
  });

  it("parses slash commands", () => {
    expect(parseInput("/run", "p1")).toEqual({ kind: "cli", args: ["run", "--yes", "p1"] });
    expect(parseInput("/run p2", "p1")).toEqual({ kind: "cli", args: ["run", "--yes", "p2"] });
    expect(parseInput("/run", null)).toMatchObject({ kind: "error" });
    expect(parseInput("/plan", null)).toMatchObject({ kind: "error" });
    expect(parseInput("/do add tests", null)).toEqual({ kind: "cli", args: ["do", "add tests"] });
    expect(parseInput("/describe", null)).toEqual({ kind: "cli", args: ["describe"] });
    expect(parseInput("/describe a tea shop", null)).toEqual({ kind: "cli", args: ["describe", "--", "a tea shop"] });
    expect(parseInput("/review for the csv fix", null)).toEqual({ kind: "cli", args: ["review", "--goal", "for the csv fix"] });
    expect(parseInput("/review", null)).toEqual({ kind: "cli", args: ["review"] });
    expect(parseInput("/open 2", null)).toEqual({ kind: "open", target: "2" });
    expect(parseInput("/exit", null)).toEqual({ kind: "quit" });
    expect(parseInput("/nope", null)).toMatchObject({ kind: "error", message: expect.stringMatching(/Unknown command \/nope/) });
  });

  it("gives an agent the end of the conversation, without tool calls and within bounds", () => {
    expect(talkOf([{ kind: "user", text: "hi" }, { kind: "out", text: "  Bonobo › Read a.ts\n  Bonobo › Read b.ts" }, { kind: "answer", text: "hello" }])).toBe("User: hi\nMandrill: hello");
    const long = talkOf(Array.from({ length: 50 }, (_, i) => ({ kind: "answer" as const, text: `${i} ${"x".repeat(5000)}` })));
    expect(long.length).toBeLessThan(6100);
    expect(long).toContain("Mandrill: 49 x"); // the newest is kept
  });

  it("tells Mandrill how the plan on screen stands", () => {
    const g = { ...graphOf([node("a"), node("b", ["a"])]), goal: "two\nmore" };
    expect(planFacts({ graph: g, state: null })).toMatch(/^The plan on screen is \S+ \(not run yet\): two\n- a: .*\n- b: .* \(after a\)$/);
    const nodes = { a: { ...fresh, status: "failed" as const, reason: "gate npm test failed" }, b: { ...fresh, status: "blocked" as const } };
    expect(planFacts({ graph: g, state: { nodes } as unknown as GraphState })).toContain("- a: failed (gate npm test failed), ");
  });

  it("switches verbose, or sets it", () => {
    expect(parseInput("/verbose", null)).toEqual({ kind: "verbose", on: null });
    expect(parseInput("/verbose off", null)).toEqual({ kind: "verbose", on: false });
    expect(parseInput("/verbose ON", null)).toEqual({ kind: "verbose", on: true });
    expect(parseInput("/verbose loud", null)).toMatchObject({ kind: "error" });
  });

  it("condenses each agent's tool calls to one row that stays in place, and keeps every other line", () => {
    const text = (...lines: string[]) => condense([{ kind: "out", text: lines.join("\n") }])[0]!.text.split("\n");
    expect(text("Bonobo › Read a.ts")).toEqual(["Bonobo › Read a.ts"]);
    expect(text("Orangutan › Read a.ts", "Baboon › Grep x", "Orangutan › Read a.ts", "Baboon › Glob *.ts")).toEqual(["Orangutan › Read a.ts", "Baboon › Searched for 2 patterns"]);
    expect(text("Capuchin › Write n.ts", "Capuchin › Edit n.ts", "Capuchin › run_gates", "Capuchin › Bash npm test", "Capuchin › Bash npm run lint")).toEqual(["Capuchin › Wrote n.ts, ran 2 commands, ran the checks"]);
    expect(text("Howler › Read a.ts", "Howler › connection failed, trying again in 2s", "Howler › Read b.ts")).toEqual(["Howler › Read 2 files", "Howler › connection failed, trying again in 2s"]);
    // A node's end takes the place of its start; who is at work shows above the input.
    expect(text("  ▶ a", "  ▶ b", "    [a] colobus-css is repairing (attempt 1 of 2)…", "Howler is reviewing… (m)", "  ✘ b: failed — no", "  ✔ a: passed")).toEqual(["  ✔ a: passed", "  ✘ b: failed — no"]);
    // Output on both sides of another entry stays apart.
    expect(condense([{ kind: "out", text: "a" }, { kind: "ok", text: "done" }, { kind: "out", text: "b" }]).map((e) => e.text)).toEqual(["a", "done", "b"]);
  });

  it("says what is still going on in the same row, with the file or command under it", () => {
    const read = (f: string) => ({ kind: "out" as const, text: `Capuchin › ${f}` });
    const howler = { kind: "out" as const, text: "Howler › Read z.ts" };
    const at = (entries: Parameters<typeof condense>[0], who: string[]) => condense(entries, who).map((e) => e.text.split("\n")).flat();
    expect(at([howler, read("Read a.ts")], ["Capuchin"])).toEqual(["Howler › Read z.ts", "Capuchin › Reading 1 file…", "  ⎿ a.ts"]);
    expect(at([howler, read("Read a.ts"), read("Read b.ts"), read("Bash npm test")], ["Capuchin"])).toEqual(["Howler › Read z.ts", "Capuchin › Reading 2 files, running 1 command…", "  ⎿ $ npm test"]);
    expect(at([howler, read("Read a.ts"), read("Read b.ts")], [])).toEqual(["Howler › Read z.ts", "Capuchin › Read 2 files"]);
    expect(at([read("Read a.ts"), { kind: "answer", text: "So." }], ["Capuchin"])).toEqual(["Capuchin › Read a.ts", "So."]); // over once something follows
  });


  it("says what a command does in words", () => {
    expect(stepLabel(["do", "--questions", "--json", "--", "x"])).toBe("One change: seeing what to ask first");
    expect(stepLabel(["run", "--yes", "p1"])).toBe("Running plan p1");
    expect(stepLabel(["stats"])).toBe("mandrill stats");
  });

  it("runs !commands in the shell", () => {
    expect(parseInput("!git init", null)).toEqual({ kind: "shell", command: "git init" });
    expect(parseInput("!  ", null)).toBeNull();
  });

  it("hints a command's argument until it is typed", () => {
    expect(argHint("/plan ")).toBe("<goal>");
    expect(argHint("/plan x")).toBeNull();
    expect(argHint("/usage ")).toBeNull();
  });

  it("suggests commands for what follows the slash", () => {
    expect(suggest("/r").map((c) => c.name).slice(0, 2)).toEqual(["run", "review"]);
    expect(suggest("/cost").map((c) => c.name)).toEqual(["usage"]); // matched by its description
    expect(suggest("/").length).toBeGreaterThan(10);
    expect(suggest("/run x")).toEqual([]);
    expect(suggest("run")).toEqual([]);
  });
});

const plans: PlanRow[] = [
  { id: "add-rate-limit", createdAt: "2026-11-19T09:00:00.000Z", goal: "add rate limiting", nodes: 2, passed: 1, failed: 0, running: true, done: false },
  { id: "fix-csv-parser", createdAt: "2026-11-18T13:21:02.579Z", goal: "fix the csv parser", nodes: 3, passed: 3, failed: 0, running: false, done: true },
  { id: "migrate-config", createdAt: "2026-11-17T08:00:00.000Z", goal: "migrate config", nodes: 4, passed: 0, failed: 0, running: false, done: null },
];

const menuItems = (text: string, list: PlanRow[], shownPlan: string | null, more: Partial<MenuContext> = {}) =>
  menuFor(text, { plans: list, sessions: [], shownPlan, session: null, ...more }, Date.parse("2026-11-19T12:00:00.000Z"));

describe("repoFiles", () => {
  it("lists the repository's files for @ mentions, without Mandrill's own state", async () => {
    const { repoFiles } = await import("../src/tui/data.js");
    const { tempRepo } = await import("./helpers.js");
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const root = tempRepo();
    mkdirSync(path.join(root, ".mandrill", "graphs", "p"), { recursive: true });
    writeFileSync(path.join(root, ".mandrill", "graphs", "p", "graph.json"), "{}");
    writeFileSync(path.join(root, "notes.md"), "untracked");
    const files = repoFiles(root);
    expect(files).toContain("notes.md");
    expect(files.some((f) => f.startsWith(".mandrill/graphs/"))).toBe(false);
  });
});

describe("completion", () => {
  const files = ["src/tui/app.tsx", "src/tui/commands.ts", "test/tui.test.ts", "README.md", "src/app.ts"];

  it("lists files for an @ mention, names starting with it first, and completes the path in place", () => {
    expect(atToken("fix @src/tu")).toBe("src/tu");
    expect(atToken("mail me@home")).toBeNull(); // not a mention: no space before the @
    expect(atToken("fix @a.ts then")).toBeNull(); // the mention is finished
    const items = menuFor("look at @app", { plans: [], sessions: [], shownPlan: null, session: null, files });
    expect(items.map((i) => i.label)).toEqual(["@src/app.ts", "@src/tui/app.tsx"]);
    expect(items[0]).toMatchObject({ complete: "look at @src/app.ts ", submit: null }); // enter completes, never sends
    expect(menuFor("@", { plans: [], sessions: [], shownPlan: null, session: null, files })).toHaveLength(files.length);
  });

  it("suggests the rest of the newest earlier prompt that starts the same", () => {
    const history = ["add rate limiting to the API", "fix the csv parser", "fix the csv parser's quoting\nand its tests"];
    expect(ghostFor("fix the", history)).toBe(" csv parser's quoting"); // newest first, one line
    expect(ghostFor("add", history)).toBe(" rate limiting to the API");
    expect(ghostFor("fix the csv parser", history)).toBe("'s quoting");
    expect(ghostFor("f", history)).toBe(""); // too short to guess
    expect(ghostFor("nothing like it", history)).toBe("");
  });
});

describe("menuItems", () => {
  it("lists the plans after /run and /open, narrowed by goal or id", () => {
    expect(menuItems("/run ", plans, plans[1]!.id).map((m) => [m.label, m.detail, m.submit])).toEqual([
      ["◐ 11-19 09:00  1/2", "add-rate-limit  add rate limiting", `/run ${plans[0]!.id}`],
      ["✔ 11-18 13:21  3/3", "fix-csv-parser  fix the csv parser  (shown)", `/run ${plans[1]!.id}`],
      ["· 11-17 08:00  new", "migrate-config  migrate config", `/run ${plans[2]!.id}`],
    ]);
    expect(menuItems("/run csv", plans, null).map((m) => m.key)).toEqual([plans[1]!.id]);
    expect(menuItems("/open migrate", plans, null).map((m) => m.submit)).toEqual([`/open ${plans[2]!.id}`]);
  });

  it("lists commands after a slash; enter waits for a required argument", () => {
    const byKey = Object.fromEntries(menuItems("/", plans, null).map((m) => [m.key, m]));
    expect(byKey.usage).toMatchObject({ submit: "/usage", complete: "/usage" });
    expect(byKey.plan).toMatchObject({ submit: null, complete: "/plan " });
    expect(byKey.run).toMatchObject({ submit: null, complete: "/run " }); // opens the plan picker
    expect(byKey.resume).toMatchObject({ submit: null, complete: "/resume " }); // opens the session picker
  });

  it("lists earlier sessions after /resume, leaving out the current one", () => {
    const sessions = [
      { id: "s2", title: "add rate limiting", entries: 12, updatedAt: Date.parse("2026-11-19T11:30:00.000Z"), last: "", failed: false },
      { id: "s1", title: "fix the csv parser", entries: 4, updatedAt: Date.parse("2026-11-17T12:00:00.000Z"), last: "", failed: false },
      { id: "s0", title: "this one", entries: 1, updatedAt: Date.parse("2026-11-19T12:00:00.000Z"), last: "", failed: false },
    ];
    expect(menuItems("/resume ", plans, null, { sessions, session: "s0" }).map((m) => [m.label, m.detail, m.submit])).toEqual([
      ["30m ago     12 msgs", "add rate limiting", "/resume s2"],
      ["2d ago       4 msgs", "fix the csv parser", "/resume s1"],
    ]);
    expect(menuItems("/resume csv", plans, null, { sessions }).map((m) => m.key)).toEqual(["s1"]);
    expect(parseInput("/resume s1", null)).toEqual({ kind: "resume", target: "s1" });
  });
});

describe("editor", () => {
  const k = (key: object, ch = "") => (s: ReturnType<typeof textAt>) => edit(s, ch, key)!;
  it("moves and deletes like a shell", () => {
    let s = textAt("plan the cache layer");
    s = k({ meta: true }, "b")(s); // to "layer"
    expect(s.cursor).toBe(15);
    s = k({ ctrl: true }, "w")(s); // deletes "cache "
    expect(s).toEqual({ text: "plan the layer", cursor: 9 });
    s = k({ ctrl: true }, "k")(s);
    expect(s.text).toBe("plan the ");
    s = k({ ctrl: true }, "a")(s);
    s = insert(s, "/");
    expect(s).toEqual({ text: "/plan the ", cursor: 1 });
    s = k({ delete: true })(s); // backspace
    expect(s.text).toBe("plan the ");
    expect(edit(s, "x", {})).toBeNull(); // typing is the caller's
  });

  it("works per line in multi-line text, and hands ↑↓ to history at the ends", () => {
    const s = { text: "first line\nsecond", cursor: 14 }; // in "second"
    expect(k({ ctrl: true }, "a")(s).cursor).toBe(11);
    expect(k({ ctrl: true }, "u")(s)).toEqual({ text: "first line\nond", cursor: 11 });
    expect(verticalMove(s, true)).toEqual({ ...s, cursor: 3 });
    expect(verticalMove(s, false)).toBeNull();
    expect(verticalMove({ ...s, cursor: 2 }, true)).toBeNull();
    expect(verticalMove(EMPTY, true)).toBeNull();
  });

  it("goes on in the next row at the edge, losing nothing, by words where it can and by how wide letters are", () => {
    const rows = (text: string, width: number) => rowsOf(text, width).map((r) => r.text);
    expect(rows("add a cart to the shop\nplease", 10)).toEqual(["add a cart ", "to the ", "shop", "please"]);
    expect(rows("x".repeat(25), 10)).toEqual(["x".repeat(10), "x".repeat(10), "x".repeat(5)]);
    expect(rows("価格を上げて", 6)).toEqual(["価格を", "上げて"]);
    for (const text of ["", "a  b   c    d e", "şöyle bir 👩‍👩‍👧 şey yapalım\n\nsonra  ", " ".repeat(12)])
      for (const width of [3, 5, 9]) for (const r of rowsOf(text, width)) expect(text.slice(r.start, r.start + r.text.length)).toBe(r.text);
  });

  it("moves ↑↓ by rows on screen, and keeps the cursor's row in sight when there is no room for all", () => {
    const s = textAt("add a cart to the shop"); // "add a cart " "to the " "shop"
    const up = verticalMove(s, true, 10)!;
    expect(up.cursor).toBe(15);
    expect(verticalMove(up, true, 10)!.cursor).toBe(4);
    expect(verticalMove(verticalMove(up, true, 10)!, true, 10)).toBeNull();
    expect(verticalMove({ ...s, cursor: 10 }, false, 10)!.cursor).toBe(17); // not into the row after
    expect(verticalMove(s, false, 10)).toBeNull();
    const long = textAt(Array.from({ length: 30 }, (_, i) => `l${i}`).join("\n"));
    expect(inputView(long, 60, 5)).toMatchObject({ from: 25, here: 4, col: 3, last: true });
    expect(inputView({ ...long, cursor: 0 }, 60, 5)).toMatchObject({ from: 0, here: 0, col: 0, last: false });
  });
});

describe("sessions and history", () => {
  it("keeps sessions and prompt history per folder, outside it", () => {
    process.env.XDG_STATE_HOME = mkdtempSync(path.join(tmpdir(), "mandrill-state-"));
    const dir = sessionsDir("/some/project");
    expect(dir.startsWith(process.env.XDG_STATE_HOME)).toBe(true);
    expect(sessionsDir("/other/project")).not.toBe(dir);
    appendEntry(dir, "a", { kind: "user", text: "first goal\nmore" });
    appendEntry(dir, "a", { kind: "ok", text: "done" });
    appendEntry(dir, "b", { kind: "info", text: "no prompt here" });
    expect(loadSession(dir, "a")).toEqual([
      { kind: "user", text: "first goal\nmore" },
      { kind: "ok", text: "done" },
    ]);
    expect(listSessions(dir).map((x) => [x.id, x.title, x.entries]).sort()).toEqual([
      ["a", "first goal", 2],
      ["b", "(empty)", 1],
    ]);
    appendHistory(dir, "/plans");
    appendHistory(dir, "add tests");
    expect(loadHistory(dir)).toEqual(["/plans", "add tests"]);
    writeFileSync(path.join(dir, "commands.jsonl"), '{"command":"ls"}\n'); // what Vervet looked at
    expect(listSessions(dir).map((x) => x.id).sort()).toEqual(["a", "b"]);
  });
});

describe("planning and history helpers", () => {
  it("folds the interview into the task, one answer under each question", () => {
    const questions = [
      { question: "Which store?", options: ["redis", "in memory"] },
      { question: "TTL?", options: [] },
    ];
    expect(withAnswers("add a cache", questions, ["redis", " - "])).toBe(
      "add a cache\n\nClarifications from the user (asked before the work started):\n1. Which store?\n   → redis\n2. TTL?\n   → No preference; decide what fits the code best.",
    );
  });

  it("searches history newest first, each entry once, case-insensitively", () => {
    expect(searchHistory(["/plans", "add rate limit", "/run", "Add rate limit", "add rate limit"], "RATE")).toEqual(["add rate limit", "Add rate limit"]);
    expect(searchHistory(["a", "b"], "")).toEqual(["b", "a"]);
  });
});

describe("who is at work", () => {
  it("shortens a run's progress lines to fit a box, keeping the agent's name", () => {
    expect(shortPhase("Capuchin is working")).toBe("Capuchin working");
    expect(shortPhase("Macaque is repairing (attempt 1 of 2)")).toBe("Macaque repairing 1/2");
    expect(shortPhase("Gibbon is fixing its nodes")).toBe("Gibbon fixing");
    expect(shortPhase("gate: Howler review")).toBe("Howler reviewing");
    expect(shortPhase("gate: npm test")).toBe("gate npm test");
    expect(shortPhase("setup: npm ci")).toBe("setup: npm ci");
  });

  it("shows exactly who is told to be at work, and what the only one does", async () => {
    const on = (name: string | null, tool?: string) => ({ name, job: "working", ...(tool ? { tool } : {}) });
    expect(atWork(null, ["Silverback"])).toEqual({ names: [{ name: "Silverback", count: 1 }] }); // nothing heard yet
    expect(atWork([], ["Silverback"])).toEqual({ names: [] });
    expect(atWork([on("colobus-css"), on("Vervet"), on("Capuchin"), on("Capuchin"), on(null)], [])).toEqual({ names: [{ name: "Capuchin", count: 2 }, { name: "Vervet", count: 1 }, { name: "colobus-css", count: 1 }] });
    expect(atWork([on(null, "running npm test")], ["Capuchin"])).toEqual({ names: [], doing: "running npm test" }); // a gate is no agent's work
    expect(sayWorking(on("colobus-css", "reading a.ts"))).toBe("colobus-css reading a.ts");
    const { stopsOf } = await import("../src/tui/agents.js");
    for (const c of stopsOf("colobus-css").flat()) expect(c >= 0 && c <= 255).toBe(true);
    expect(stopsOf("colobus-css")).not.toEqual(stopsOf("tamarin-db-2"));
  });

  it("gives every agent a gradient of its own", async () => {
    const { AGENT_STOPS, AGENTS } = await import("../src/tui/agents.js");
    expect(AGENTS.every((a) => AGENT_STOPS[a]?.length === 2)).toBe(true);
    expect(new Set(AGENTS.map((a) => gradient(0, AGENT_STOPS[a]))).size).toBe(AGENTS.length);
    expect(gradient(0, AGENT_STOPS.Orangutan)).toBe("#c84614");
    expect(gradient(1, AGENT_STOPS.Orangutan)).toBe("#faa53c");
    expect(gradient(0.5, [[0, 0, 0], [255, 255, 255]])).toBe("#808080");
  });

  it("reads who is at work from a progress line, and only from one", () => {
    expect(agentsIn("Orangutan and Baboon are reviewing the plan (round 1 of at most 3)…")).toEqual(["Orangutan", "Baboon"]);
    expect(agentsIn("  [docs] Capuchin is working…")).toEqual(["Capuchin"]);
    expect(agentsIn("  Howler › Read src/a.ts")).toEqual(["Howler"]);
    expect(agentsIn("Silverback is fixing what the reviewers found…")).toEqual(["Silverback"]);
    expect(agentsIn("Orangutan: okay: covers the goal")).toBeNull();
    expect(agentsIn("This is a plain output line")).toBeNull();
  });
});

describe("/memory", () => {
  it("shows the project memory, or searches it", () => {
    expect(parseInput("/memory", null)).toEqual({ kind: "cli", args: ["memory"] });
    expect(parseInput("/memory rate limit", null)).toEqual({ kind: "cli", args: ["memory", "rate limit"] });
  });
});

describe("parseStep", () => {
  it("reads the steps of mandrill do, and nothing else", () => {
    expect(parseStep("Capuchin is working…")).toBe("Capuchin is working");
    expect(parseStep("gate: npm test")).toBe("gate: npm test");
    expect(parseStep("Macaque is repairing (attempt 1 of 2)…")).toBe("Macaque is repairing (attempt 1 of 2)");
    expect(parseStep("Capuchin runs gate: npm test")).toBeNull(); // part of its step
    expect(parseStep("  Howler › Read a.ts")).toBeNull();
  });
});

describe("doSnapshot", () => {
  it("chains a fast-do change's steps: the last running, one a repair follows failed, the rest passed", () => {
    const steps = ["Capuchin is working", "gate: npm test", "Macaque is repairing (attempt 1 of 2)", "gate: npm test"].map((text, i) => ({ text, at: Date.parse(at(i * 10)) }));
    const { graph, state } = doSnapshot("fix the csv parser", steps);
    expect(graph.id).toBe(FAST_DO_ID);
    expect(graph.nodes.map((n) => [n.id, n.dependsOn])).toEqual([
      ["Capuchin working", []],
      ["gate npm test", ["Capuchin working"]],
      ["Macaque repairing 1/2", ["gate npm test"]],
      ["gate npm test #2", ["Macaque repairing 1/2"]],
    ]);
    expect(graph.nodes.map((n) => state.nodes[n.id]!.status)).toEqual(["passed", "failed", "passed", "running"]);
    expect(graphText(graphLines(graph, state, Date.parse(at(35)), 0, null, 60).lines)).toContain("✘ gate npm test");
    const noted = doSnapshot("x", [{ text: "gate: npm test", at: 0 }, { text: "Chimp is noting what did not pass", at: 1 }]);
    expect(Object.entries(noted.state.nodes).map(([id, n]) => [id, n.status])).toEqual([["gate npm test", "failed"], ["Chimp noting", "running"]]);
  });
});

describe("View", () => {
  const graph = graphOf([node("impl"), node("docs", ["impl"])]);
  const state: GraphState = {
    version: 1,
    graphId: graph.id,
    branch: "b",
    baseCommit: "c",
    updatedAt: at(0),
    nodes: { impl: { ...fresh, status: "passed", costUsd: 0.2, startedAt: at(0), finishedAt: at(40) }, docs: { ...fresh, status: "running", startedAt: at(41) } },
  };
  const props = (over: Partial<ViewProps> = {}): ViewProps => ({
    version: "0.1.0",
    root: "/work/demo",
    model: "claude-opus-5-5",
    verbose: false,
    panel: null,
    snap: { graph, state },
    working: null,
    steers: true,
    crew: [],
    files: [],
    plans,
    sessions: [],
    session: null,
    following: true,
    graphShown: false,
    fastDo: null,
    entries: [
      { kind: "user", text: "add rate limiting" },
      { kind: "step", text: "mandrill plan" },
      { kind: "out", text: "1 node(s) planned" },
      { kind: "ok", text: "done in 12s" },
    ],
    editor: EMPTY,
    planning: null,
    search: null,
    history: [],
    scroll: 0,
    menuIdx: 0,
    isRepo: true,
    busy: null,
    quitArmed: false,
    now: Date.parse(at(60)),
    frame: 0,
    width: 100,
    height: 30,
    ...over,
  });
  const draw = (p: ViewProps) => renderToString(createElement(View, p), { columns: p.width });
  const view = (over: Partial<ViewProps>) => draw(props(over));
  it("says in a few words what is being done, with the file or command left to the conversation", () => {
    const words = (all: string[]) => all.map(quietLabel);
    expect(words(["Read src/a.ts", "reading test/a.test.ts", "Read README.md", "Grep price", "looking for **/*.ts", "recall cart"])).toEqual(["reading the code", "reading the tests", "reading the docs", "searching the code", "searching the code", "remembering"]);
    expect(words(["Edit src/a.ts", "writing a.spec.ts", "Bash npm run typecheck", "running npm ci", "Bash git diff", "Bash ./x"])).toEqual(["changing the code", "writing tests", "checking the code", "installing packages", "looking at git", "running a command"]);
    const asTheyAre = ["running the checks", "writing a command", "writing the change to a.ts", "reading a skill", "thinking it over", "reviewing the change"];
    expect(words(asTheyAre)).toEqual(asTheyAre);
  });

  it("keeps Mandrill's steps apart from a plan: only the one it is at, on one row", () => {
    const todo = [{ text: "Read it", status: "done" as const }, { text: "Plan the change", status: "now" as const }, { text: "Run it", status: "open" as const }];
    const talk = view({ todo });
    expect(talk).toMatch(/\n\n {2}☒ Read it\n {2}☐ Plan the change\n {2}☐ Run it\n/);
    for (const height of [16, 22, 30]) {
      const beside = view({ todo, graphShown: true, height, busy: { label: "planning", since: 0 } });
      expect(beside.split("\n")).toHaveLength(height);
      expect(beside.match(/[☐☒].*/g)).toEqual([expect.stringMatching(/^☐ Plan the change {2}\(step 2 of 3\) *$/)]);
    }
  });

  it("closes a turn with how long it took, and says where things stand", () => {
    const text = view({ recapping: true, entries: [{ kind: "answer", text: "Done." }, { kind: "took", text: "Baked for 1m 6s" }, { kind: "recap", text: "We raise the price; the tests are next. ".repeat(4) }] });
    expect(text).toMatch(/ {2}Done\.\n\n {2}✻ Baked for 1m 6s\n\n {2}※ recap: We raise[^\n]+\n {4}\S[^]*※ recap…/);
  });

  it("says how what waits is sent at once, and shows a side question over the input", () => {
    const busy = { label: "x", since: 0 };
    expect(view({ busy, queued: ["and this"], hurries: true })).toMatch(/❯ and this\n +Queued · ctrl\+\S+(?: ctrl\+s)? to send now · ↑ to edit/);
    expect(view({ busy, queued: ["and this"] })).toContain("Queued until this is done");
    const aside = { question: "which file?", answer: "It was **a.ts**.", state: "done" as const, at: 1, of: 2, scroll: 0 };
    const text = view({ busy, aside });
    expect(text).toMatch(/\/btw which file\?\n\n +It was a\.ts\.\n\n +esc closes · \[ \] earlier ones \(2 of 2\)/);
    expect(text.split("\n")).toHaveLength(30);
    const long = view({ aside: { ...aside, answer: Array.from({ length: 90 }, (_, i) => `row ${i}`).join("\n"), scroll: 3 } });
    expect(long).toMatch(/\n +row 3\n/);
    expect(long).toMatch(/↑↓ scroll \(\d+ below\)/);
    expect(long.split("\n")).toHaveLength(30);
  });

  it("shows Mandrill's reads and commands in place, and does not say them twice", () => {
    const own = (text: string) => ({ kind: "out" as const, text: `Mandrill › ${text}`, own: true });
    const busy = (label: string) => ({ busy: { label, since: 0 }, crew: ["Mandrill"], entries: [own("Read a.ts"), own("Read b.ts")] });
    const reading = view(busy("Read b.ts"));
    expect(reading).toContain("● Reading 2 files…");
    expect(reading.match(/b\.ts/g)).toHaveLength(1);
    const running = view(busy("Bash npm test"));
    expect(running).toContain("● Read 2 files");
    expect(running).toMatch(/● Bash\(npm test\)\s+⎿ {2}Running…/);
    expect(running).toMatch(/Mandrill +running the tests/);
    expect(view({ ...busy("Read b.ts"), verbose: true })).toContain("Mandrill Read a.ts"); // every call
  });

  it("keeps a free row between what comes out and who is at work, with verbose on too", () => {
    const text = Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n");
    for (const verbose of [false, true]) {
      const busy = (over: object) => view({ busy: { label: "Bash a\nb", since: 0 }, crew: ["Mandrill"], entries: [{ kind: "out", text }], verbose, ...over }).split("\n");
      const out = busy({});
      const at = out.findIndex((l) => l.includes("to interrupt"));
      expect([out[at - 1]!.trim(), out[at - 2]!.trim()]).toEqual(["", "line 59"]);
      expect(out).toHaveLength(30);
      const steps = busy({ todo: [{ text: "first", status: "now" }] });
      expect(steps.slice(steps.findIndex((l) => l.includes("first")) - 1).map((l) => l.trim()).slice(0, 2)).toEqual(["", "☐ first"]);
      expect(busy({ height: 14 })).toHaveLength(14);
    }
  });

  it("lets the input grow with what is typed, within the screen", () => {
    const text = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
    const out = view({ editor: textAt(text) });
    for (const w of text.split(" ")) expect(out).toMatch(new RegExp(`${w}\\b`));
    expect(out.split("\n")).toHaveLength(30);
    expect(out.split("\n").every((l) => l.length <= 100)).toBe(true);
    const all = view({ editor: textAt("line\n".repeat(80) + "end") });
    expect(all.split("\n")).toHaveLength(30);
    expect(all).toContain("end");
    expect(all).toContain("ctrl+g graph"); // the hints are still there
  });

  it("shows the latest of Mandrill's thinking, all of it with verbose on, until it speaks", () => {
    const thought = Array.from({ length: 9 }, (_, i) => `**step ${i}**`).join("\n");
    const busy = { busy: { label: "thinking", since: 0 }, crew: ["Mandrill"], thought };
    expect(view(busy)).toContain("step 8");
    expect(view(busy)).not.toContain("step 4");
    expect(view({ ...busy, verbose: true })).toContain("step 0");
    expect(view({ ...busy, writing: "Hello" })).not.toContain("step 8");
  });

  it("shows the header, the conversation and the input; the graph only when switched to", () => {
    const out = draw(props());
    expect(out.split("\n")[0]).toMatch(/▌mandrill {2}\/work\/demo .*claude-opus-5-5 · v0\.1\.0/);
    expect(out).not.toContain("◆ add rate limiting");
    expect(out).toContain("❯ add rate limiting");
    expect(out).toContain("● mandrill plan");
    expect(out).toContain("    1 node(s) planned");
    expect(out).toContain("✔ done in 12s");
    expect(out).toContain("ask a question, or say what to change or build");
    expect(out).toContain("ctrl+g graph");
    expect(out).not.toContain("mode"); // there is none to pick
  });

  it("shows an answer's Markdown without its marks", () => {
    const text = "# Where\nIn `src/a.ts:4`, **not** in b.\n```ts\nconst a = 1;\n```";
    const out = draw(props({ entries: [{ kind: "answer", text }] }));
    expect(out).toContain("  Where\n");
    expect(out).toContain("  In src/a.ts:4, not in b.");
    expect(out).toContain("  const a = 1;");
    expect(out).not.toContain("```");
  });

  it("lists matching commands while a slash command is typed, and shows a running command", () => {
    const out = draw(props({ width: 160, editor: textAt("/r"), busy: { label: "review", since: Date.parse(at(50)) } }));
    expect(out).toContain("/run [plan]");
    expect(out).toContain("/review [goal]");
    expect(out).not.toContain("/usage");
    expect(out).toContain("⠋ review · 10s · esc to interrupt");
  });

  it("shows the plan picker after /run", () => {
    const out = draw(props({ editor: textAt("/run "), menuIdx: 1 }));
    expect(out).toContain("◐ 11-19 09:00  1/2");
    expect(out).toContain("fix the csv parser");
    expect(out).toContain("migrate config");
  });

  it("sums tool calls up, or with verbose shows each one and the command behind a step", () => {
    const entries: ViewProps["entries"] = [
      { kind: "step", text: "Making the change", command: 'mandrill do -- "fix it"' },
      { kind: "out", text: "  Capuchin › Read src/a.ts\n  Capuchin › Read src/b.ts" },
      { kind: "out", text: "  Capuchin › Edit src/a.ts" },
      { kind: "out", text: "gate: npm test" },
    ];
    const off = draw(props({ entries }));
    expect(off).toContain("    Capuchin Read 2 files, edited src/a.ts\n    gate: npm test");
    expect(off).not.toContain("mandrill do");
    expect(off).toContain("ctrl+o more detail");
    const on = draw(props({ entries, verbose: true }));
    expect(on).toContain('● Making the change\n    $ mandrill do -- "fix it"\n    Capuchin Read src/a.ts\n    Capuchin Read src/b.ts\n    Capuchin Edit src/a.ts');
    expect(on).toContain("ctrl+o less detail");
  });

  it("marks a shell command after !, and warns outside a git repository", () => {
    const out = draw(props({ editor: textAt("!git init"), isRepo: false }));
    expect(out).toContain("! git init");
    expect(out).toContain("shell command, runs in the repository");
    expect(out).toContain("Not a git repository");
  });

  it("shows what a running node is doing, and the plan-wide phase, in the graph panel", () => {
    const out = draw(props({ width: 160, height: 40, graphShown: true, busy: { label: "run", since: 0 }, working: [{ name: "Macaque", node: "docs", job: "repairing (1 of 2)" }] }));
    expect(out).toMatch(/⠋ docs +19s/);
    expect(out).toContain("Macaque repairing (1 of 2)");
    expect(draw(props({ width: 160, height: 40, graphShown: true, busy: { label: "run", since: 0 }, working: [{ name: "Howler", job: "reviewing the whole plan" }] }))).toMatch(/⠋ Howler +reviewing the whole plan/);
  });

  it("shows a multi-line prompt and the second ctrl+c hint", () => {
    const out = draw(props({ editor: textAt("first\nsecond"), quitArmed: true }));
    expect(out).toMatch(/❯ first/);
    expect(out).toMatch(/│ {3}second/);
    expect(out).toContain("Press ctrl+c again to exit");
  });

  it("shows the graph in place of the conversation, keeping the header and the input", () => {
    const out = draw(props({ width: 140, height: 40, graphShown: true }));
    expect(out.split("\n")[2]).toMatch(/◆ add rate limiting .*add-rate-limit/); // right below the header
    expect(out).toContain("ctrl+g conversation");
    expect(out).toContain("1/2 passed · 1 running");
    expect(out).toContain("✔ impl");
    expect(out).toContain("⠋ docs");
    expect(out).not.toContain("● mandrill plan"); // the conversation is behind it
    expect(out).toContain("ask a question"); // the input stays
  });

  it("draws a graph taller than the screen, and says how much is out of view", () => {
    const ids = Array.from({ length: 14 }, (_, i) => `n${i}`);
    const chain = graphOf(ids.map((id, i) => node(id, i ? [ids[i - 1]!] : [])));
    const out = draw(props({ graphShown: true, snap: { graph: chain, state: null } }));
    expect(out).toMatch(/↓ \d+ rows out of view/);
    expect(out.split("\n")).toHaveLength(30);
  });

  it("shows a fast-do change at work as the chain of its steps", () => {
    const steps = [
      { text: "Capuchin is working", at: Date.parse(at(0)) },
      { text: "gate: npm test", at: Date.parse(at(30)) },
    ];
    const out = draw(props({ width: 140, height: 40, graphShown: true, busy: { label: "Capuchin working", since: Date.parse(at(0)) }, fastDo: { task: "fix the csv parser", steps } }));
    expect(out).toContain("one change");
    expect(out).toContain("fix the csv parser");
    expect(out).toContain("✔ Capuchin working");
    expect(out).toContain("gate npm test");
    expect(out).not.toContain("add-rate-limit");
  });

  it("wraps long lines of the conversation, but keeps an agent's tool call on one", () => {
    const long = `- decided ${"word ".repeat(30)}LAST`;
    const out = draw(props({ width: 80, entries: [{ kind: "out", text: long }, { kind: "out", text: `Capuchin › Read ${"src/".repeat(40)}END` }] }));
    expect(out).toContain("LAST");
    expect(out).not.toContain("END");
  });

  it("lists what a finished run left open below its graph, once no review is running", () => {
    const passed = { ...state, nodes: { impl: state.nodes.impl!, docs: { ...state.nodes.impl! } } };
    const open = [{ from: "Howler, minor", text: "src/a.ts:1 odd type" }, { from: "docs", text: "not\n\nchecked" }];
    const p = { width: 100, height: 45, graphShown: true, snap: { graph, state: passed, open } };
    const out = draw(props(p));
    expect(out).toContain("Not blocking, worth a look:");
    expect(out).toContain("- [docs] not checked");
    expect(draw(props({ ...p, busy: { label: "run", since: 0 }, working: [{ name: "Howler", job: "reviewing the whole plan" }] }))).not.toContain("worth a look");
  });

  it("fits open points into the rows left, whole, and counts the rest", () => {
    const open = ["one", "two two two", "three"].map((text) => ({ from: "n", text }));
    expect(openLines(open, 40, 3)).toEqual(["- [n] one", "- [n] two two two", "- [n] three"]);
    expect(openLines(open, 12, 3)).toEqual(["- [n] one", "…2 more: /status plan"]);
    expect(openLines(open, 12, 1)).toEqual(["3 point(s): /status plan"]);
    expect(openLines(open, 12, 0)).toEqual([]);
    expect(openLines([], 12, 5)).toEqual([]);
    expect(openLines([], 12, -3)).toEqual([]); // a graph taller than the panel
    expect(openLines(open, 12, -3)).toEqual([]);
  });

  it("scrolls the conversation and says what is below", () => {
    const entries = Array.from({ length: 60 }, (_, i) => ({ kind: "info" as const, text: `line ${i}` }));
    const bottom = draw(props({ entries }));
    expect(bottom).toContain("line 59");
    const up = draw(props({ entries, scroll: 20 }));
    expect(up).not.toContain("line 40");
    expect(up).toContain("line 39");
    expect(up).toContain("↓ 20 more line(s) below");
  });

  it("shows executing while a plan runs, and the planning stage while planning", () => {
    expect(draw(props({ busy: { label: "run", since: Date.parse(at(50)) } }))).toContain("executing the plan · 10s");
    const running = draw(props({ width: 180, busy: { label: "run", since: Date.parse(at(50)) }, working: [{ name: "Capuchin", node: "docs", job: "working", tool: "editing a.ts" }] }));
    expect(running).toContain("⠋ Capuchin  changing the code · 10s"); // the file stands in the conversation
    expect(draw(props({ width: 180, verbose: true, busy: { label: "run", since: Date.parse(at(50)) }, working: [{ name: "Capuchin", job: "working", tool: "editing a.ts" }] }))).toContain("⠋ Capuchin  editing a.ts · 10s");
    expect(running).not.toContain("Orangutan"); // only the ones at work
    const planning = draw(props({ width: 180, busy: { label: "planning", since: Date.parse(at(50)) }, crew: ["Orangutan", "Baboon"] }));
    expect(planning).toContain("⠋ Orangutan  ⠋ Baboon  planning");
    expect(draw(props({ width: 180, crew: ["Capuchin"] }))).not.toContain("⠋ Capuchin"); // nothing runs, nobody is at work
    expect(draw(props({ width: 120, editor: textAt("fix the"), history: ["fix the csv parser"] }))).toContain("❯ fix the csv parser");
    const mention = draw(props({ width: 120, editor: textAt("look at @comm"), files: ["src/tui/commands.ts"], history: ["look at @commands later"] }));
    expect(mention).toContain("@src/tui/commands.ts"); // the file menu, and no greyed guess beside it
    expect(mention).not.toContain("later");
    expect(draw(props({ width: 180, planning: { stage: "following", task: "t" } }))).toContain("type changes to go on with this change");
    expect(draw(props({ width: 180, planning: { stage: "reviewing", planId: graph.id } }))).toContain("the plan is ready: say what to change, /run executes it");
  });

  it("shows a ctrl+r search in place of the prompt", () => {
    const out = draw(props({ search: { query: "rate", back: 0 }, history: ["add rate limiting", "/plans"] }));
    expect(out).toContain("(reverse-i-search) rate");
    expect(out).toContain("add rate limiting");
  });

  it("keeps the header to one line, with a warning outside git", () => {
    expect([headerRows(true), headerRows(false)]).toEqual([2, 3]);
    expect([gradient(0), gradient(0.5), gradient(1)]).toEqual(["#f39c12", "#e8323c", "#3b8fe8"]);
  });

  it("welcomes an empty conversation: the big name where it fits, what can be typed, the last plan", () => {
    const out = draw(props({ entries: [], width: 140, height: 40 }));
    expect(out).toContain("███╗   ███╗");
    expect(out).toContain("❯ how does the login flow work?");
    expect(out).toContain("Last plan: add-rate-limit (1/2 passed)");
    const small = draw(props({ snap: null, entries: [], width: 60, height: 16 }));
    expect(small).not.toContain("███");
    expect(small).not.toContain("Last plan");
    expect(small.split("\n")).toHaveLength(16);
  });
});

describe("/effort", () => {
  it("lists the levels, the one set marked, and is a setting Mandrill may name", () => {
    const items = menuItems("/effort ", [], null, { effort: "high" });
    expect(items.map((m) => m.label)).toEqual(["  auto", "  low", "  medium", "● high", "  xhigh", "  max"]);
    expect(menuItems("/effort x", [], null).map((m) => m.submit)).toEqual(["/effort xhigh"]);
    expect(settingOf("/effort max")).toMatchObject({ looks: false, action: { kind: "effort", level: "max" } });
    expect(settingOf("/effort")?.looks).toBe(true);
    expect(settingOf("/effort lots")).toBeNull();
  });
});

describe("/model", () => {
  it("lists the models the SDK offers, marks the one in use, and sets one from the list or typed", () => {
    const models = [
      { value: "default", resolvedModel: "claude-opus-5-5", displayName: "Default (recommended)", description: "Opus 5.5 · Best for everyday, complex tasks" },
      { value: "sonnet", resolvedModel: "claude-sonnet-5-5", displayName: "Sonnet", description: "Sonnet 5.5 · Efficient for routine tasks" },
      { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku", description: "Haiku 5.5 · Fastest for quick answers" },
    ];
    expect(menuItems("/model ", [], null).map((m) => [m.label, m.submit])).toEqual([["  reading the models…", null]]);
    expect(menuItems("/model ollama/x", [], null)[0]!.submit).toBe("/model ollama/x"); // typed out, it waits for no list
    const claude = { name: "claude", loading: false, models, problem: null };
    const items = menuItems("/model ", [], null, { model: "claude-opus-5-5", models: [claude] });
    expect(items.map((m) => [m.label, m.detail, m.submit])).toEqual([
      ["● Default (recommended)", "Opus 5.5 · Best for everyday, complex tasks", "/model default"], // in use through its alias
      ["  Sonnet", "Sonnet 5.5 · Efficient for routine tasks", "/model sonnet"],
      ["  Haiku", "Haiku 5.5 · Fastest for quick answers", "/model haiku"],
    ]);
    expect(menuItems("/model ", [], null, { model: "haiku", models: [claude] })[2]!.label).toBe("● Haiku");
    expect(menuItems("/model fast", [], null, { models: [claude] }).map((m) => m.key)).toEqual(["haiku"]);
    const id = (value: string) => ({ value, displayName: value, description: "" });
    const all = [claude, { name: "openai", loading: false, models: ["openai/big-mini", "openai/big"].map(id), problem: null }, { name: "gemini", loading: false, models: [], problem: "set GEMINI_API_KEY to use its models" }, { name: "ollama", loading: true, models: [], problem: null }];
    expect(menuItems("/model ", [], null, { models: all }).map((m) => [m.label.trim(), m.submit]).slice(3)).toEqual([
      ["openai/big-mini", "/model openai/big-mini"],
      ["openai/big", "/model openai/big"],
      ["gemini", null],
      ["reading ollama…", null],
    ]);
    expect(menuItems("/model openai/big", [], null, { models: all }).map((m) => m.submit)).toEqual(["/model openai/big", "/model openai/big-mini"]);
    expect(menuItems("/model gemini/x", [], null, { models: all }).map((m) => [m.detail, m.submit])[0]).toEqual(["set GEMINI_API_KEY to use its models", "/model gemini/x"]);
    expect(parseInput("/model my-local-model", null)).toEqual({ kind: "model", target: "my-local-model" });
    expect(parseInput("/model", null)).toEqual({ kind: "model", target: null });
  });

  it("keeps the pick per folder, and MANDRILL_MODEL replaces only the default model", () => {
    process.env.XDG_STATE_HOME = mkdtempSync(path.join(tmpdir(), "mandrill-state-"));
    const dir = sessionsDir("/a/project");
    expect(loadSettings(dir)).toEqual({});
    saveSettings(dir, { model: "claude-haiku-5-5" });
    expect(loadSettings(dir)).toEqual({ model: "claude-haiku-5-5" });

    const file = path.join(mkdtempSync(path.join(tmpdir(), "mandrill-cfg-")), "config.json");
    writeFileSync(file, JSON.stringify({ review: { model: "claude-opus-5-5" } }));
    process.env.MANDRILL_MODEL = "claude-haiku-5-5";
    try {
      const config = loadConfig(file);
      expect(config.model).toBe("claude-haiku-5-5");
      expect(config.review.model).toBe("claude-opus-5-5"); // set per agent: kept
      expect(loadConfig(path.join(path.dirname(file), "missing.json")).model).toBe("claude-haiku-5-5");
    } finally {
      delete process.env.MANDRILL_MODEL;
    }
  });
});

describe("a command to allow", () => {
  const question = { agent: "Capuchin", command: "npm run lint -- --fix", why: "check the style", rules: ["npm run lint *"] };
  const permit = { id: 1, question, picked: 0, note: "", since: 0 };

  it("answers as picked, with what was typed on the no row", () => {
    expect([0, 1, 2].map((picked) => answerOf({ ...permit, picked, note: " use npm test " }))).toEqual([{ allow: true }, { allow: true, remember: true }, { allow: false, note: "use npm test" }]);
    expect(answerOf({ ...permit, question: { ...question, rules: null }, picked: 1 })).toEqual({ allow: false });
    expect(answerOf({ ...permit, question: { ...question, topic: "internet" }, picked: 2 })).toEqual({ allow: true, remember: "topic" });
  });

  it("shows the command whole, or says that some of it does not fit", () => {
    const shown = (q: typeof question, body: number, note = "") => {
      const p = { ...permit, question: q, note, picked: note ? 2 : 0 };
      const height = permitHeight(p, 60, body);
      return { height, text: renderToString(createElement(Permit, { permit: p, width: 60, height }), { columns: 60 }) };
    };
    const small = shown(question, 30);
    expect(small.text).toContain("npm run lint -- --fix");
    expect(small.text).toContain("don't ask again for npm run lint *");
    expect(small.text).toContain("esc says no");
    const noted = shown(question, 30, "use the other script, the one that does not touch the files that are generated");
    expect(noted.height).toBe(small.height + 2);
    expect(noted.text.replace(/\s+/g, " ")).toContain("use the other script, the one that does not touch the files that are generated");
    expect(noted.text).toContain("esc says no");
    const long = shown({ ...question, command: Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n") }, 20);
    expect(long.height).toBe(20);
    expect(long.text).toMatch(/3\d more row\(s\) that do not fit/);
    expect(long.text).toContain("3. No");
  });
});

describe("skills, permissions and providers in the input", () => {
  it("runs the CLI's own commands for them", () => {
    const args = (t: string) => { const a = parseInput(t, null); return a?.kind === "cli" ? a.args : a?.kind; };
    expect(args("/skills")).toEqual(["skill", "list"]);
    expect(args("/skills add a/b")).toEqual(["skill", "add", "--", "a/b"]);
    expect(args("/permissions deny rm -rf *")).toEqual(["permissions", "deny", "--", "rm -rf *"]);
    expect(args("/permissions topic internet allow")).toEqual(["permissions", "topic", "--", "internet allow"]);
    expect([args("/permissions recent"), args("/permissions level")]).toEqual([["permissions", "recent"], "error"]);
    expect(args("/permissions mode auto")).toEqual(["permissions", "mode", "--", "auto"]);
    expect(args("/permissions model ollama/x")).toEqual(["permissions", "model", "--", "ollama/x"]);
    expect([args("/skills add"), args("/permissions nope"), args("/skill"), args("/providers")]).toEqual(["error", "error", "error", "providers"]);
    expect(parseInput("/skill git:commit all of it", null)).toEqual({ kind: "skill", name: "git:commit", request: "all of it" });
  });

  it("offers the skills there are, or how to add some", () => {
    const ctx = { plans: [], sessions: [], shownPlan: null, session: null };
    const skills = [{ id: "git:commit", name: "commit", description: "Commits.", from: "user" as const, dir: "/x" }];
    expect(realMenu("/skill com", { ...ctx, skills }).map((i) => [i.complete, i.submit])).toEqual([["/skill git:commit ", null]]);
    expect(realMenu("/skill ", ctx)[0]!.complete).toBe("/skills add ");
    expect(realMenu("/permissions level ", ctx).map((i) => i.submit)).toEqual(["/permissions level strict", "/permissions level balanced", "/permissions level relaxed"]);
    expect(realMenu("/permissions topic de", ctx).map((i) => i.complete)).toEqual(["/permissions topic delete ", "/permissions topic deploy "]);
    expect(realMenu("/permissions topic deploy ", ctx).map((i) => i.submit)).toEqual(["allow", "ask", "deny", "vervet", "usual"].map((d) => `/permissions topic deploy ${d}`));
    expect(realMenu("/permissions guide serv", ctx).map((i) => i.complete)).toEqual(["/permissions guide services: "]);
    expect(realMenu("/permissions mode a", ctx).map((i) => i.submit)).toEqual(["/permissions mode ask", "/permissions mode auto", "/permissions mode allow"]);
    const models = [{ name: "claude", loading: false, problem: null, models: [{ value: "small", displayName: "Small", description: "" }, { value: "big", displayName: "Big", description: "" }] }];
    expect(realMenu("/permissions model sm", { ...ctx, models, model: "small" }).map((i) => [i.label, i.submit])).toEqual([["  Small", "/permissions model small"]]);
    expect([picksModel("/permissions model "), picksModel("/model "), picksModel("/permissions mode")]).toEqual([true, true, false]);
  });
});

describe("settings Bonobo names", () => {
  it("takes only Mandrill's own, and says which change something", () => {
    expect(settingOf("/skills add hashgesh/skill-hive")).toMatchObject({ looks: false, action: { kind: "cli", args: ["skill", "add", "--", "hashgesh/skill-hive"] } });
    expect(settingOf("/skills add --project a/b")?.action).toEqual({ kind: "cli", args: ["skill", "add", "--project", "--", "a/b"] });
    expect(settingOf("/plugin marketplace add ./mine")?.action).toEqual({ kind: "cli", args: ["skill", "marketplace", "--", "add", "./mine"] });
    expect(settingOf("/skills")).toMatchObject({ looks: true });
    for (const no of ["!rm -rf x", "/do x", "/run", "/skills add", "/skills add a/b\n/run", "", null]) expect(settingOf(no), String(no)).toBeNull();
  });

  it("offers the plugins of the marketplaces", () => {
    const plugins = [{ id: "a@m", description: "one", installed: false }, { id: "b@m", description: "two", installed: true }];
    expect(menuFor("/plugin install b", { plans: [], sessions: [], shownPlan: null, session: null, plugins }).map((i) => i.submit)).toEqual(["/plugin install b@m"]);
    expect(menuFor("/skills install ", { plans: [], sessions: [], shownPlan: null, session: null })[0]!.complete).toBe("/skills marketplace add ");
  });
});
