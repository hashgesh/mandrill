import { mkdirSync, writeFileSync } from "node:fs";
import { createElement } from "react";
import { renderToString } from "ink";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initProject } from "../src/core/init.js";
import { mandrillPaths } from "../src/core/paths.js";
import { saveDescription } from "../src/memory/store.js";
import { fileSink, type LedgerEntry } from "../src/obs/ledger.js";
import { parseInput } from "../src/tui/commands.js";
import { credentials, layRows, panelRows, panelSize, type PanelInput, type PanelRow } from "../src/tui/panel.js";
import { Panel } from "../src/tui/panelview.js";
import { tempRepo } from "./helpers.js";

const now = Date.parse("2026-12-25T12:00:00Z");
const input = (over: Partial<PanelInput> = {}): PanelInput => {
  const paths = mandrillPaths(tempRepo());
  initProject(paths);
  return { paths, version: "0.1.0", model: "claude-opus-5-5", picked: false, verbose: false, isRepo: true, session: { id: "s1", title: "add a flag\nplease", startedAt: now - 60_000 }, snap: null, now, ...over };
};
const value = (rows: PanelRow[], label: string) => rows.flatMap((r) => (r.kind === "fact" && r.label === label ? [r.value] : []))[0];
const texts = (rows: PanelRow[]) => rows.map((r) => ("text" in r ? r.text : "")).join("\n");

describe("the /status panel", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("opens at the tab asked for", () => {
    const tab = (t: string) => parseInput(t, null);
    expect(tab("/status")).toEqual({ kind: "panel", tab: "Status" });
    expect(tab("/status plan")).toEqual({ kind: "panel", tab: "Plan" });
    expect(tab("/config")).toEqual({ kind: "panel", tab: "Config" });
    for (const t of ["/usage", "/stats"]) expect(tab(t)).toEqual({ kind: "panel", tab: "Usage" });
    expect(tab("/status nope")).toMatchObject({ kind: "error" });
  });

  it("tells how things are set up, and what is worth fixing", () => {
    const p = input();
    const rows = panelRows("Status", p);
    expect(value(rows, "Conversation")).toBe("add a flag");
    expect(value(rows, "Folder")).toBe(p.paths.root);
    expect(value(rows, "Branch")).toMatch(/^\S+ · \d+ uncommitted file/);
    expect(value(rows, "Description")).toContain("/describe writes it");
    expect(texts(rows)).toContain("work.gates is empty");
    saveDescription(p.paths, "# X", new Date(now));
    expect(value(panelRows("Status", p), "Description")).toContain("written 2026-12-25");
  });

  it("names where a key comes from, never the key", () => {
    expect(credentials("claude-opus-5-5", { ANTHROPIC_API_KEY: "sk-ant-very-secret" })).toBe("API key (ANTHROPIC_API_KEY)");
    expect(credentials("claude-opus-5-5", {})).toContain("Claude Code login");
    vi.stubEnv("OPENAI_API_KEY", "sk-very-secret");
    expect(credentials("openai/gpt")).toBe("openai, OPENAI_API_KEY is set");
    vi.stubEnv("OPENAI_API_KEY", "");
    expect(credentials("openai/gpt")).toBe("openai, OPENAI_API_KEY is not set");
  });

  it("shows a broken config instead of failing on it", () => {
    const p = input();
    writeFileSync(p.paths.config, "{ nope");
    for (const tab of ["Status", "Config"] as const) expect(texts(panelRows(tab, p))).toContain("is not valid JSON");
  });

  it("offers verbose and the model to change, and the config to read", () => {
    const rows = panelRows("Config", input({ verbose: true }));
    expect(rows.filter((r) => r.kind === "set").map((r) => [r.id, r.value])).toEqual([["verbose", "on"], ["model", "claude-opus-5-5"], ["effort", "auto"], ["providers", "addresses and API keys"], ["settings", expect.stringContaining("certificates")]]);
    expect(value(rows, "Nodes at once")).toBe("2");
    expect(value(rows, "Bonobo")).toBe("the model above");
  });

  it("adds up what was used, for this session and before", () => {
    const p = input();
    expect(texts(panelRows("Usage", p))).toContain("Nothing used yet");
    mkdirSync(p.paths.ledger, { recursive: true });
    const sink = fileSink(p.paths.ledger);
    const call = (agent: "capuchin" | "howler", ago: number, costUsd: number): LedgerEntry => ({
      v: 1, ts: new Date(now - ago).toISOString(), ctx: {}, type: "agent", agent, model: "m", ok: true, costUsd, turns: 1, durationMs: 1000, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
    });
    for (const e of [call("howler", 3 * 86_400_000, 1), call("capuchin", 1000, 2)]) sink.write(e);
    const rows = panelRows("Usage", p);
    expect(value(rows, "This session")).toMatch(/^\$2\.00 · 1 agent call /);
    expect(value(rows, "Last 24 hours")).toMatch(/^\$2\.00/);
    expect(value(rows, "Last 7 days")).toMatch(/^\$3\.00 · 2 agent calls/);
    expect(rows.flatMap((r) => (r.kind === "bar" ? [[r.label, r.share]] : []))).toEqual([["Capuchin", 1], ["Howler", 0.5]]);
  });

  it("draws the tabs, the rows that fit and what is left below, within its height", () => {
    const { height, room } = panelSize(20);
    const rows: PanelRow[] = Array.from({ length: 40 }, (_, i) => ({ kind: "text", text: `row ${i}` }));
    const out = renderToString(createElement(Panel, { panel: { tab: "Usage", rows, scroll: 3, picked: 0 }, width: 60, height, room }), { columns: 60 });
    expect(out.split("\n")).toHaveLength(20);
    expect(out).toMatch(/Status +Config +Usage +Plan/);
    expect(out).toContain("row 3\n");
    expect(out).not.toContain("row 2\n");
    expect(out).toContain("↑ 3 above · ↓ 22 below");
  });

  it("goes on below its label where a value is longer than the row", () => {
    const rows = layRows([{ kind: "fact", label: "Gates", value: "npm test · npm run build" }], 22);
    expect(rows).toEqual([{ kind: "fact", label: "Gates", value: "npm test · npm" }, { kind: "fact", label: "", value: "run build" }]);
  });
});
