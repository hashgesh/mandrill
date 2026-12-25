import { renderToString } from "ink";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import type { Graph, GraphState, TaskNode } from "../src/graph/schema.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { loadConfig } from "../src/core/config.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { openLines, parsePhase, searchHistory, View, type ViewProps } from "../src/tui/app.js";
import { answerMenu, argHint, atToken, ghostFor, menuItems as menuFor, MODES, parseInput, suggest, withAnswers, type MenuContext } from "../src/tui/commands.js";
import { duration, planTime, usd, wrapRow, type PlanRow } from "../src/tui/data.js";
import { at as textAt, edit, EMPTY, insert, verticalMove } from "../src/tui/editor.js";
import { bannerRows, gradient } from "../src/tui/banner.js";
import { activeAgents, agentsIn, doSnapshot, FAST_DO_ID, graphLines, graphText, shortPhase, type Segment } from "../src/tui/graph.js";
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

  it("lays the plan out top to bottom with dagre: ranks centred, edges from a box's bottom into what it feeds", () => {
    const view = graphLines(graph, state, Date.parse(at(90)), 0, { wire: "Capuchin is working" }, 40);
    expect(graphText(view.lines)).toBe(
      [
        "           ╭───────────────╮",
        "           │ ✔ routes      │",
        "           │ 1m11s · $0.22 │",
        "           ╰───────┬───────╯",
        "                   │",
        "╭──────────┬───────┴──────────╮",
        "│          ▼                  ▼",
        "│  ╭───────────────╮  ┏━━━━━━━━━━━━━━━┓",
        "│  │ ✘ docs        │  ┃ ⠋ wire        ┃",
        "│  │ 8s · $0.10 ·… │  ┃ 18s · Capuch… ┃",
        "│  ╰───────────────╯  ┗━━━━━━━┳━━━━━━━┛",
        "│                             │",
        "╰──────────────────┬──────────╯",
        "                   ▼",
        "           ╭───────────────╮",
        "           │ · notes       │",
        "           │ waiting       │",
        "           ╰───────────────╯",
      ].join("\n"),
    );
    expect(view.focusRow).toBe(7); // the running box
  });

  it("keeps boxes that could swap in plan order, and routes an edge that skips a rank around the boxes", () => {
    const fan = graphOf([node("plan"), node("a", ["plan"]), node("b", ["plan"]), node("c", ["plan"]), node("merge", ["a", "b", "c"])]);
    const row = graphText(graphLines(fan, null, 0, 0, {}, 56).lines).split("\n")[8]!;
    expect(row.indexOf(" a ")).toBeLessThan(row.indexOf(" b "));
    expect(row.indexOf(" b ")).toBeLessThan(row.indexOf(" c "));
    const skip = graphText(graphLines(graphOf([node("setup"), node("core", ["setup"]), node("api", ["core"]), node("e2e", ["api", "setup"])]), null, 0, 0, {}, 56).lines);
    const boxes = skip.split("\n").filter((l) => l.includes("│ · "));
    expect(boxes.length).toBe(4);
    for (const l of boxes.slice(1, 3)) expect(l.trimStart().startsWith("│  │")).toBe(true); // the long edge runs beside core and api
  });

  it("names each node's agent when the plan has a crew: Capuchin without one, Gibbon for an explore node", () => {
    const agent = { name: "saki-routes", specialty: "s", instructions: "i", model: null, effort: "low" as const };
    const crewed = { ...graphOf([node("look", [], "explore"), node("routes", ["look"]), node("docs", ["routes"])]), crew: { agents: [agent], assignments: [{ node: "routes", agent: "saki-routes" }] } };
    const rows = graphText(graphLines(crewed, null, 0, 0, {}, 40).lines).split("\n");
    expect(rows).toHaveLength(3 * 5 + 2 * 3);
    expect([rows[3], rows[11], rows[19]].map((r) => r?.replace(/[│ ]/g, ""))).toEqual(["Gibbon", "saki-routes", "Capuchin"]);
    expect(rows[4]).toMatch(/╰─+┬─+╯/);
  });

  it("colours lines by where they lead, with a glint moving into the running node", () => {
    const colorAt = (lines: Segment[][], row: number, col: number) => {
      let x = 0;
      for (const s of lines[row]!) {
        if (col < x + s.text.length) return s.color;
        x += s.text.length;
      }
    };
    const f0 = graphLines(graph, state, 0, 0, {}, 40).lines;
    expect(colorAt(f0, 6, 30)).toBe("cyanBright"); // the arrowhead into the running box
    expect(colorAt(f0, 6, 11)).toBe("red"); // into the failed one
    expect(colorAt(f0, 13, 19)).toBe("gray"); // into one not started
    expect(colorAt(f0, 7, 22)).toBe("cyan"); // the running box's heavy border
    const glint = (f: number) => [21, 22, 23, 24].filter((c) => colorAt(graphLines(graph, state, 0, f, {}, 40).lines, 5, c) === "whiteBright");
    expect(glint(0)).not.toEqual(glint(1)); // it moves
  });

  it("draws a running node, and the lines into it, in the colours of the agent at work on it", async () => {
    const { AGENT_STOPS } = await import("../src/tui/graph.js");
    const { gradient } = await import("../src/tui/banner.js");
    const colorAt = (lines: Segment[][], row: number, col: number) => {
      let x = 0;
      for (const s of lines[row]!) {
        if (col < x + s.text.length) return s.color;
        x += s.text.length;
      }
    };
    const at = (agent: string, frame: number) => graphLines(graph, state, 0, frame, { wire: `${agent} is working` }, 40).lines;
    const [dark, light] = [gradient(0, AGENT_STOPS.Capuchin), gradient(1, AGENT_STOPS.Capuchin)];
    expect(colorAt(at("Capuchin", 0), 6, 30)).toBe(light); // the arrowhead
    expect(colorAt(at("Capuchin", 0), 7, 22)).toBe(light); // the border breathes: light at frame 0,
    expect(colorAt(at("Capuchin", 10), 7, 22)).toBe(dark); // dark half way
    expect(colorAt(at("Macaque", 0), 7, 22)).toBe(gradient(1, AGENT_STOPS.Macaque)); // another agent, its own colour
    const line = [21, 22, 23, 24].map((c) => colorAt(at("Capuchin", 0), 5, c));
    expect(new Set(line)).toEqual(new Set([dark, light])); // the glint in the agent's light colour along its dark line
  });
});

describe("commands", () => {
  it("sends plain text to the current mode", () => {
    expect(parseInput("add slugify", "plan", null)).toEqual({ kind: "cli", args: ["plan", "add slugify"] });
    expect(parseInput("fix the typo", "do", null)).toEqual({ kind: "cli", args: ["do", "fix the typo"] });
    expect(parseInput("for the csv fix", "review", null)).toEqual({ kind: "cli", args: ["review", "--goal", "for the csv fix"] });
    expect(parseInput("   ", "plan", null)).toBeNull();
    expect(parseInput("/merge", "plan", "p1")).toEqual({ kind: "cli", args: ["merge", "p1"] });
    expect(parseInput("/merge", "plan", null)).toMatchObject({ kind: "error" });
  });

  it("parses slash commands", () => {
    expect(parseInput("/run", "plan", "p1")).toEqual({ kind: "cli", args: ["run", "--yes", "p1"] });
    expect(parseInput("/run p2", "plan", "p1")).toEqual({ kind: "cli", args: ["run", "--yes", "p2"] });
    expect(parseInput("/run", "plan", null)).toMatchObject({ kind: "error" });
    expect(parseInput("/plan", "do", null)).toMatchObject({ kind: "error" });
    expect(parseInput("/do add tests", "plan", null)).toEqual({ kind: "cli", args: ["do", "add tests"] });
    expect(parseInput("/review", "plan", null)).toEqual({ kind: "cli", args: ["review"] });
    expect(parseInput("/open 2", "plan", null)).toEqual({ kind: "open", target: "2" });
    expect(parseInput("/exit", "plan", null)).toEqual({ kind: "quit" });
    expect(parseInput("/nope", "plan", null)).toMatchObject({ kind: "error", message: expect.stringMatching(/Unknown command \/nope/) });
  });

  it("runs !commands in the shell", () => {
    expect(parseInput("!git init", "plan", null)).toEqual({ kind: "shell", command: "git init" });
    expect(parseInput("!  ", "plan", null)).toBeNull();
  });

  it("hints a command's argument until it is typed", () => {
    expect(argHint("/plan ")).toBe("<goal>");
    expect(argHint("/plan x")).toBeNull();
    expect(argHint("/stats ")).toBeNull();
  });

  it("suggests commands for what follows the slash", () => {
    expect(suggest("/r").map((c) => c.name).slice(0, 2)).toEqual(["run", "review"]);
    expect(suggest("/cost").map((c) => c.name)).toEqual(["stats"]); // matched by its description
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
    expect(byKey.stats).toMatchObject({ submit: "/stats", complete: "/stats" });
    expect(byKey.plan).toMatchObject({ submit: null, complete: "/plan " });
    expect(byKey.run).toMatchObject({ submit: null, complete: "/run " }); // opens the plan picker
    expect(byKey.resume).toMatchObject({ submit: null, complete: "/resume " }); // opens the session picker
  });

  it("lists earlier sessions after /resume, leaving out the current one", () => {
    const sessions = [
      { id: "s2", title: "add rate limiting", entries: 12, updatedAt: Date.parse("2026-11-19T11:30:00.000Z") },
      { id: "s1", title: "fix the csv parser", entries: 4, updatedAt: Date.parse("2026-11-17T12:00:00.000Z") },
      { id: "s0", title: "this one", entries: 1, updatedAt: Date.parse("2026-11-19T12:00:00.000Z") },
    ];
    expect(menuItems("/resume ", plans, null, { sessions, session: "s0" }).map((m) => [m.label, m.detail, m.submit])).toEqual([
      ["30m ago     12 msgs", "add rate limiting", "/resume s2"],
      ["2d ago       4 msgs", "fix the csv parser", "/resume s1"],
    ]);
    expect(menuItems("/resume csv", plans, null, { sessions }).map((m) => m.key)).toEqual(["s1"]);
    expect(parseInput("/resume s1", "plan", null)).toEqual({ kind: "resume", target: "s1" });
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
});

describe("sessions and history", () => {
  it("keeps sessions and prompt history per folder, outside it", () => {
    process.env.XDG_STATE_HOME = mkdtempSync(path.join(tmpdir(), "mandrill-state-"));
    const dir = sessionsDir("/some/project");
    expect(dir.startsWith(process.env.XDG_STATE_HOME)).toBe(true);
    expect(sessionsDir("/other/project")).not.toBe(dir);
    appendEntry(dir, "a", { kind: "user", text: "first goal\nmore", mode: "plan" });
    appendEntry(dir, "a", { kind: "ok", text: "done" });
    appendEntry(dir, "b", { kind: "info", text: "no prompt here" });
    expect(loadSession(dir, "a")).toEqual([
      { kind: "user", text: "first goal\nmore", mode: "plan" },
      { kind: "ok", text: "done" },
    ]);
    expect(listSessions(dir).map((x) => [x.id, x.title, x.entries]).sort()).toEqual([
      ["a", "first goal", 2],
      ["b", "(empty)", 1],
    ]);
    appendHistory(dir, "/plans");
    appendHistory(dir, "add tests");
    expect(loadHistory(dir)).toEqual(["/plans", "add tests"]);
    expect(listSessions(dir).map((x) => x.id)).not.toContain("history");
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

  it("offers the asked question's options until something is typed", () => {
    const q = { question: "Which store?", options: ["redis", "in memory"] };
    expect(answerMenu(q, "").map((m) => [m.label, m.submit])).toEqual([
      ["redis", "redis"],
      ["in memory", "in memory"],
    ]);
    expect(answerMenu(q, "postgres")).toEqual([]);
    expect(answerMenu(undefined, "")).toEqual([]);
  });

  it("cycles plan, fast-do and review", () => {
    expect(MODES).toEqual(["plan", "do", "review"]);
  });

  it("searches history newest first, each entry once, case-insensitively", () => {
    expect(searchHistory(["/plans", "add rate limit", "/run", "Add rate limit", "add rate limit"], "RATE")).toEqual(["add rate limit", "Add rate limit"]);
    expect(searchHistory(["a", "b"], "")).toEqual(["b", "a"]);
  });
});

describe("shortPhase and activeAgents", () => {
  it("shortens a run's progress lines to fit a box, keeping the agent's name", () => {
    expect(shortPhase("Capuchin is working")).toBe("Capuchin working");
    expect(shortPhase("Macaque is repairing (attempt 1 of 2)")).toBe("Macaque repairing 1/2");
    expect(shortPhase("Gibbon is fixing its nodes")).toBe("Gibbon fixing");
    expect(shortPhase("gate: Howler review")).toBe("Howler reviewing");
    expect(shortPhase("gate: npm test")).toBe("gate npm test");
    expect(shortPhase("Capuchin runs gate: npm test")).toBe("Capuchin → npm test");
    expect(shortPhase("setup: npm ci")).toBe("setup: npm ci");
  });

  it("names the agents at work, once each", () => {
    expect(activeAgents({ a: "Capuchin is working", b: "gate: Howler review", c: "Capuchin is working", d: "gate: npm test" })).toEqual(["Capuchin", "Howler"]);
    expect(activeAgents({})).toEqual([]);
  });

  it("names crew agents too, at work, repairing or running a gate, each with colours", async () => {
    const { stopsOf } = await import("../src/tui/graph.js");
    expect(shortPhase("colobus-css is repairing (attempt 1 of 2)")).toBe("colobus-css repairing 1/2");
    expect(activeAgents({ a: "colobus-css is working", b: "tamarin-db-2 runs gate: npm test", c: "Mandrill is staffing its nodes", d: "setup: npm-check working" })).toEqual([
      "Mandrill",
      "colobus-css",
      "tamarin-db-2",
    ]);
    for (const c of stopsOf("colobus-css").flat()) expect(c >= 0 && c <= 255).toBe(true);
    expect(stopsOf("colobus-css")).not.toEqual(stopsOf("tamarin-db-2"));
  });

  it("gives every agent a gradient of its own", async () => {
    const { AGENT_STOPS, AGENTS } = await import("../src/tui/graph.js");
    const { gradient } = await import("../src/tui/banner.js");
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
    expect(parseInput("/memory", "plan", null)).toEqual({ kind: "cli", args: ["memory"] });
    expect(parseInput("/memory rate limit", "plan", null)).toEqual({ kind: "cli", args: ["memory", "rate limit"] });
  });
});

describe("parsePhase", () => {
  it("reads what a node is doing from mandrill run's progress lines", () => {
    expect(parsePhase("  [middleware] Capuchin is working…")).toEqual({ node: "middleware", text: "Capuchin is working" });
    expect(parsePhase("  [docs] gate: npm test")).toEqual({ node: "docs", text: "gate: npm test" });
    expect(parsePhase("final review: Howler is checking the whole plan")).toEqual({ node: null, text: "final review: Howler is checking the whole plan" });
    expect(parsePhase("✔ impl passed")).toBeNull();
  });

  it("reads the steps of mandrill do", () => {
    expect(parsePhase("Capuchin is working…")).toEqual({ node: null, text: "Capuchin is working" });
    expect(parsePhase("gate: npm test")).toEqual({ node: null, text: "gate: npm test" });
    expect(parsePhase("Macaque is repairing (attempt 1 of 2)…")).toEqual({ node: null, text: "Macaque is repairing (attempt 1 of 2)" });
    expect(parsePhase("Capuchin runs gate: npm test")).toEqual({ node: null, text: "Capuchin runs gate: npm test" });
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
    expect(graphText(graphLines(graph, state, Date.parse(at(35)), 0, {}, 60).lines)).toContain("✘ gate npm test");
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
    snap: { graph, state },
    phases: {},
    planPhase: null,
    crew: [],
    files: [],
    plans,
    sessions: [],
    session: null,
    following: true,
    graphShown: false,
    fastDo: null,
    entries: [
      { kind: "user", text: "add rate limiting", mode: "plan" },
      { kind: "step", text: "mandrill plan" },
      { kind: "out", text: "1 node(s) planned" },
      { kind: "ok", text: "done in 12s" },
    ],
    editor: EMPTY,
    mode: "plan",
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

  it("shows the banner, the conversation, the input and the mode; the graph only when switched to", () => {
    const out = draw(props());
    expect(out).toContain("v0.1.0"); // the banner
    expect(out).not.toContain("◇ add-rate-limit");
    expect(out).toContain("> add rate limiting (plan)");
    expect(out).toContain("● mandrill plan");
    expect(out).toContain("⎿  1 node(s) planned");
    expect(out).toContain("done in 12s");
    expect(out).toContain("describe a goal");
    expect(out).toContain("⏵⏵ plan mode");
    expect(out).toContain("claude-opus-5-5");
  });

  it("lists matching commands while a slash command is typed, and shows a running command", () => {
    const out = draw(props({ width: 160, editor: textAt("/r"), mode: "review", busy: { label: "review", since: Date.parse(at(50)) } }));
    expect(out).toContain("/run [plan]");
    expect(out).toContain("/review [goal]");
    expect(out).not.toContain("/stats");
    expect(out).toContain("⏵⏵ review mode");
    expect(out).toContain("⠋ review 10s · esc to interrupt");
  });

  it("shows the plan picker after /run", () => {
    const out = draw(props({ editor: textAt("/run "), menuIdx: 1 }));
    expect(out).toContain("◐ 11-19 09:00  1/2");
    expect(out).toContain("fix the csv parser");
    expect(out).toContain("migrate config");
  });

  it("switches to shell mode on !, and warns outside a git repository", () => {
    const out = draw(props({ editor: textAt("!git init"), isRepo: false }));
    expect(out).toContain("! git init");
    expect(out).toContain("! shell mode");
    expect(out).toContain("Not a git repository");
  });

  it("shows what a running node is doing, and the plan-wide phase, in the graph panel", () => {
    const out = draw(props({ width: 160, height: 40, graphShown: true, phases: { docs: "Macaque is repairing (attempt 1 of 2)" }, planPhase: null }));
    expect(out).toContain("19s · Macaque repairing 1/2");
    expect(draw(props({ width: 160, height: 40, graphShown: true, planPhase: "final review: Howler is checking" }))).toContain("final review: Howler is checking");
  });

  it("shows a multi-line prompt and the second ctrl+c hint", () => {
    const out = draw(props({ editor: textAt("first\nsecond"), quitArmed: true }));
    expect(out).toMatch(/> first/);
    expect(out).toMatch(/│ {3}second/);
    expect(out).toContain("Press ctrl+c again to exit");
  });

  it("shows the graph in place of the conversation, keeping the banner, the input and the status line", () => {
    const out = draw(props({ width: 140, height: 40, graphShown: true }));
    expect(out).toContain("◇ add-rate-limit");
    expect(out).toContain("ctrl+g conversation");
    expect(out).toContain("1/2 passed · 1 running");
    expect(out).toContain("✔ impl");
    expect(out).toContain("⠋ docs");
    expect(out).not.toContain("> add rate limiting (plan)"); // the conversation is behind it
    expect(out).toContain("describe a goal"); // the input stays
    expect(out).toContain("⏵⏵ plan mode");
    const running = draw(props({ busy: { label: "run", since: Date.parse(at(50)) } }));
    expect(running).toContain("ctrl+g graph"); // the way back to it, while the plan runs
  });

  it("shows a fast-do change at work as the chain of its steps", () => {
    const steps = [
      { text: "Capuchin is working", at: Date.parse(at(0)) },
      { text: "gate: npm test", at: Date.parse(at(30)) },
    ];
    const out = draw(props({ width: 140, height: 40, graphShown: true, mode: "do", busy: { label: "Capuchin working", since: Date.parse(at(0)) }, fastDo: { task: "fix the csv parser", steps } }));
    expect(out).toContain("◇ fast-do");
    expect(out).toContain("fix the csv parser");
    expect(out).toContain("✔ Capuchin working");
    expect(out).toContain("gate npm test");
    expect(out).not.toContain("◇ add-rate-limit");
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
    expect(draw(props({ ...p, planPhase: "final review: Howler is checking" }))).not.toContain("worth a look");
  });

  it("fits open points into the rows left, whole, and counts the rest", () => {
    const open = ["one", "two two two", "three"].map((text) => ({ from: "n", text }));
    expect(openLines(open, 40, 3)).toEqual(["- [n] one", "- [n] two two two", "- [n] three"]);
    expect(openLines(open, 12, 3)).toEqual(["- [n] one", "…2 more: /status"]);
    expect(openLines(open, 12, 1)).toEqual(["3 point(s): /status"]);
    expect(openLines(open, 12, 0)).toEqual([]);
    expect(openLines([], 12, 5)).toEqual([]);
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
    expect(draw(props({ busy: { label: "run", since: Date.parse(at(50)) } }))).toContain("▶ executing plan");
    const running = draw(props({ width: 180, busy: { label: "run", since: Date.parse(at(50)) }, phases: { docs: "Capuchin is working" } }));
    expect(running).not.toContain("at work"); // the status line names no agent; the crew bar shows them
    expect(running).toContain("⠋ Capuchin");
    expect(running).not.toContain("Orangutan"); // only the ones at work
    const planning = draw(props({ width: 180, busy: { label: "planning", since: Date.parse(at(50)) }, crew: ["Orangutan", "Baboon"] }));
    expect(planning).toContain("⠋ Orangutan   ⠋ Baboon");
    expect(draw(props({ width: 180, crew: ["Capuchin"] }))).not.toContain("⠋ Capuchin"); // nothing runs, nobody is at work
    expect(draw(props({ width: 120, editor: textAt("fix the"), history: ["fix the csv parser"] }))).toContain("> fix the csv parser");
    const mention = draw(props({ width: 120, editor: textAt("look at @comm"), files: ["src/tui/commands.ts"], history: ["look at @commands later"] }));
    expect(mention).toContain("@src/tui/commands.ts"); // the file menu, and no greyed guess beside it
    expect(mention).not.toContain("later");
    const answering = { stage: "answering" as const, for: "do" as const, goal: "g", questions: [{ question: "Which store?", options: ["redis", "in memory"] }, { question: "TTL?", options: [] }], answers: [], round: 1 };
    const out = draw(props({ width: 180, mode: "do", planning: answering }));
    expect(out).toContain("⏵⏵ fast-do mode · answering questions (1/2");
    expect(out).toContain("pick an answer below");
    expect(out).toContain("redis"); // the options, under the input
    expect(out).toContain("in memory");
    expect(draw(props({ width: 180, mode: "do", planning: { ...answering, answers: ["redis"] } }))).toContain("type your answer, or - to let it decide");
    expect(draw(props({ width: 180, mode: "do", planning: { stage: "following", task: "t" } }))).toContain("type changes to continue this change");
    expect(draw(props({ width: 180, planning: { stage: "reviewing", planId: graph.id } }))).toContain("reviewing the plan: type changes, /run to execute");
    const confirming = draw(props({ width: 180, planning: { stage: "confirming", goal: "g" } }));
    expect(confirming).toContain("the brief: plan it?");
    expect(confirming).toContain("yes, plan it");
    const approving = draw(props({ width: 180, planning: { stage: "approving", draftId: "add-rate-limit" } }));
    expect(approving).toContain("the plan is reviewed: write it?");
    expect(approving).toContain("yes, write it");
    expect(approving).toContain("no, keep it as a draft");
    const merging = draw(props({ width: 180, planning: { stage: "merging", planId: graph.id, into: "main" } }));
    expect(merging).toContain("the plan is done: merge it?");
    expect(merging).toContain("yes, merge it into main"); // the answers, under the input
    expect(merging).toContain("no, keep the branch for now");
  });

  it("shows a ctrl+r search in place of the prompt", () => {
    const out = draw(props({ search: { query: "rate", back: 0 }, history: ["add rate limiting", "/plans"] }));
    expect(out).toContain("(reverse-i-search) rate");
    expect(out).toContain("add rate limiting");
  });

  it("shows the banner on top like Claude Code's: the name, the folder; the graph below it", () => {
    const out = draw(props({ width: 140, height: 40, graphShown: true }));
    const lines = out.split("\n");
    const rows = bannerRows(140, 40, true);
    expect(rows).toBe(9); // the letters (6 rows), the version and the folder, a blank line
    const banner = lines.slice(0, rows).join("\n");
    expect(banner).toContain("███╗   ███╗"); // the big M
    expect(banner).toContain("v0.1.0");
    expect(banner).toContain("/ commands");
    expect(banner).toContain("/work/demo");
    expect(lines.findIndex((l) => l.includes("◇ add-rate-limit"))).toBe(rows); // the graph starts right below
    expect(bannerRows(140, 20, true)).toBe(4); // a short terminal gets the name as plain text
    expect(bannerRows(60, 40, true)).toBe(4); // so does a narrow one
    expect([gradient(0), gradient(0.5), gradient(1)]).toEqual(["#f39c12", "#e8323c", "#3b8fe8"]);
  });

  it("invites a first goal when there are no plans", () => {
    expect(draw(props({ snap: null, entries: [] }))).toContain("No plans yet. Describe a goal below");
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
    const items = menuItems("/model ", [], null, { model: "claude-opus-5-5", models });
    expect(items.map((m) => [m.label, m.detail, m.submit])).toEqual([
      ["● Default (recommended)", "Opus 5.5 · Best for everyday, complex tasks", "/model default"], // in use through its alias
      ["  Sonnet", "Sonnet 5.5 · Efficient for routine tasks", "/model sonnet"],
      ["  Haiku", "Haiku 5.5 · Fastest for quick answers", "/model haiku"],
    ]);
    expect(menuItems("/model ", [], null, { model: "haiku", models })[2]!.label).toBe("● Haiku");
    expect(menuItems("/model fast", [], null, { models }).map((m) => m.key)).toEqual(["haiku"]);
    expect(parseInput("/model my-local-model", "plan", null)).toEqual({ kind: "model", target: "my-local-model" });
    expect(parseInput("/model", "plan", null)).toEqual({ kind: "model", target: null });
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
