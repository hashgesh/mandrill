import path from "node:path";
import { loadConfig, type MandrillConfig } from "../core/config.js";
import { userConfigFile, type MandrillPaths } from "../core/paths.js";
import { externalModel, keyNote, modelProblems } from "../core/providers.js";
import { git } from "../graph/git.js";
import { loadKept } from "../graph/kept.js";
import { renderPlan, renderState } from "../graph/render.js";
import { loadIndex } from "../index/store.js";
import { describedOn, loadDescription, loadNotes } from "../memory/store.js";
import { readLedger } from "../obs/ledger.js";
import { aggregate, renderStats } from "../obs/stats.js";
import { TOPICS } from "../core/topics.js";
import { permissions, permissionsFile } from "../work/shell.js";
import { duration, usd, wrapRow, type Snapshot } from "./data.js";

/**
 * What /status shows, in the manner of Claude Code: a panel of tabs in place of the input, read from disk
 * when it opens. No model is asked and nothing of it enters the conversation.
 */

export const TABS = ["Status", "Config", "Usage", "Plan"] as const;
export type Tab = (typeof TABS)[number];

export type PanelRow =
  | { kind: "gap" }
  | { kind: "head" | "text" | "warn"; text: string }
  | { kind: "fact"; label: string; value: string }
  /** A setting that enter changes. */
  | { kind: "set"; id: "verbose" | "model" | "effort" | "providers" | "settings"; label: string; value: string }
  | { kind: "bar"; label: string; share: number; value: string };

export interface PanelInput {
  paths: MandrillPaths;
  version: string;
  /** The model in use, and whether /model picked it. */
  model: string;
  picked: boolean;
  verbose: boolean;
  isRepo: boolean;
  session: { id: string; title: string | null; startedAt: number };
  snap: Snapshot | null;
  now: number;
}

const fact = (label: string, value: string): PanelRow => ({ kind: "fact", label, value });
const some = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const attempt = <T>(read: () => T, otherwise: T): T => {
  try {
    return read();
  } catch {
    return otherwise;
  }
};

/** Where a model's calls are paid from. Names the variable a key is in, never the key. */
export function credentials(model: string, env: NodeJS.ProcessEnv = process.env): string {
  const ext = externalModel(model);
  if (ext) return `${ext.provider.name}, ${keyNote(ext.provider)}`;
  if (env.CLAUDE_CODE_USE_BEDROCK) return "Amazon Bedrock";
  if (env.CLAUDE_CODE_USE_VERTEX) return "Google Vertex AI";
  return env.ANTHROPIC_API_KEY ? "API key (ANTHROPIC_API_KEY)" : "Claude Code login (ANTHROPIC_API_KEY is not set)";
}

const AGENTS_BY_SECTION = [
  ["chat", "Mandrill"],
  ["ask", "Bonobo"],
  ["plan", "Silverback"],
  ["crew", "Mandrill, staffing"],
  ["work", "Capuchin"],
  ["review", "Howler"],
  ["explore", "Gibbon"],
  ["index", "Tarsier"],
  ["memory", "Chimp"],
] as const;

function statusRows(p: PanelInput, config: MandrillConfig | null, problem: string | null): PanelRow[] {
  const { paths } = p;
  const branch = p.isRepo ? attempt(() => git(paths.root, ["branch", "--show-current"]).stdout.trim() || "no branch (detached HEAD)", "unknown") : null;
  const changed = p.isRepo ? attempt(() => git(paths.root, ["status", "--porcelain"]).stdout.split("\n").filter(Boolean).length, 0) : 0;
  const described = attempt(() => (loadDescription(paths) ? (describedOn(paths) ?? "yes") : null), null);
  const notes = attempt(() => loadNotes(paths).length, 0);
  const indexed = attempt(() => Object.keys(loadIndex(paths.index)?.entries ?? {}).length, 0);
  const kept = attempt(() => loadKept(paths).length, 0);
  const problems = [
    ...(problem ? [problem] : []),
    ...(config ? modelProblems([...new Set([p.model, ...AGENTS_BY_SECTION.flatMap(([s]) => config[s].model ?? [])])]) : []),
    ...(config && p.isRepo && !config.work.gates.length ? ['No command checks a change (work.gates is empty). Set one in .mandrill/config.json, e.g. ["npm test"].'] : []),
  ];
  return [
    fact("Version", p.version),
    fact("Conversation", p.session.title ? p.session.title.split("\n")[0]! : "(new)"),
    fact("Session ID", p.session.id),
    fact("Folder", paths.root),
    ...(branch ? [fact("Branch", `${branch}${changed ? ` · ${some(changed, "uncommitted file")}` : " · nothing uncommitted"}`)] : [fact("Git", "not a repository: work is done here directly, without plans, checks or a review (!git init adds them)")]),
    { kind: "gap" },
    fact("Model", `${p.model}${p.picked ? " (picked with /model)" : ""}`),
    fact("Credentials", credentials(p.model)),
    { kind: "gap" },
    ...(p.isRepo ? [
    fact("Description", described ? `.mandrill/memory/DESCRIPTION.md${described === "yes" ? "" : `, written ${described}`}` : "none; /describe writes it"),
    fact("Memory", config?.memory.enabled === false ? "off (memory.enabled)" : notes ? `${some(notes, "note")} on earlier work` : "no notes yet"),
    fact("Index", indexed ? some(indexed, "file") : "none; /index summarizes the repository"),
    fact("Kept agents", kept ? String(kept) : "none yet"),
    ] : []),
    ...(problems.length ? [{ kind: "gap" } as const, { kind: "head", text: "Worth fixing" } as const, ...problems.map((text) => ({ kind: "warn", text }) as const)] : []),
  ];
}

const SHELL_MODE = { ask: "asks you before a command it does not know", auto: "Vervet sorts a command it does not know; the level and topics say what becomes of it", allow: "runs every command without asking", off: "none" };

function configRows(p: PanelInput, config: MandrillConfig | null, problem: string | null): PanelRow[] {
  const yes = (on: boolean) => (on ? "yes" : "no");
  const list = (l: string[]) => l.join(" · ") || "none";
  const own = permissions(p.paths.root, null).rules();
  return [
    { kind: "set", id: "verbose", label: "Verbose", value: p.verbose ? "on" : "off" },
    { kind: "set", id: "model", label: "Model", value: p.model },
    { kind: "set", id: "effort", label: "Effort", value: config?.effort ?? "auto" },
    { kind: "set", id: "providers", label: "Providers", value: "addresses and API keys" },
    { kind: "set", id: "settings", label: "All settings", value: "certificates, working offline, checks, agents, models" },
    { kind: "gap" },
    { kind: "head", text: `${path.relative(p.paths.root, p.paths.config)}, over your own for every project in ${userConfigFile()} (edit the files to change these)` },
    ...(!config
      ? [{ kind: "warn", text: problem ?? "It cannot be read." } as const]
      : [
          fact("Gates", list(config.work.gates)),
          fact("Format", list(config.work.format)),
          fact("Agents' shell", SHELL_MODE[config.work.shell.mode]),
          ...(config.work.shell.mode === "auto" ? [fact("Vervet", `${config.work.shell.model ?? "the model above"}; /permissions model picks another`), fact("Runs unasked", `${config.work.shell.level}${TOPICS.filter((t) => config.work.shell.topics[t] !== "usual").map((t) => ` · ${t}: ${config.work.shell.topics[t]}`).join("")}; /permissions shows it all`)] : []),
          ...(["ask", "auto"].includes(config.work.shell.mode) ? [fact("Allowed", list([...config.work.shell.allow, ...own]))] : []),
          ...(config.work.shell.ask.length ? [fact("Always asked", list(config.work.shell.ask))] : []),
          ...(config.work.shell.deny.length ? [fact("Refused", list(config.work.shell.deny))] : []),
          ...(own.length ? [fact("", `Those you allowed for good are in ${permissionsFile(p.paths.root)}; /permissions changes them`)] : []),
          fact("Howler reviews", `${yes(config.work.review)}, fails on ${config.review.failOn} or worse`),
          fact("Repairs", `${config.work.maxRepairs} per change`),
          fact("Plan review", config.plan.reviewRounds ? `up to ${some(config.plan.reviewRounds, "round")}` : "off"),
          fact("Nodes at once", String(config.run.concurrency)),
          fact("Final review", yes(config.run.finalReview)),
          fact("Own agents", config.crew.enabled ? `yes, keeps up to ${config.crew.maxKept}` : "no"),
          fact("Memory", config.memory.enabled ? "on" : "off"),
          { kind: "gap" } as const,
          { kind: "head", text: "Agents" } as const,
          ...AGENTS_BY_SECTION.map(([s, name]) => fact(name, config[s].model ?? "the model above")),
        ]),
  ];
}

function usageRows(p: PanelInput): PanelRow[] {
  const { entries } = readLedger(p.paths.ledger);
  if (!entries.length) return [{ kind: "text", text: "Nothing used yet. What agents cost shows here after their first work." }];
  const spent = (label: string, since?: Date): PanelRow => {
    const { totals: t } = aggregate(entries, { since });
    return fact(label, t.calls ? `${usd(t.costUsd)} · ${some(t.calls, "agent call")} · ${duration(t.durationMs)} of work` : "nothing");
  };
  const all = aggregate(entries);
  const agents = Object.entries(all.byAgent).sort((a, b) => b[1].costUsd - a[1].costUsd);
  const top = Math.max(...agents.map(([, a]) => a.costUsd), 0);
  return [
    spent("This session", new Date(p.session.startedAt)),
    spent("Last 24 hours", new Date(p.now - 86_400_000)),
    spent("Last 7 days", new Date(p.now - 7 * 86_400_000)),
    spent("In all", undefined),
    { kind: "gap" },
    { kind: "head", text: "By agent" },
    ...agents.map(([name, a]): PanelRow => ({ kind: "bar", label: name[0]!.toUpperCase() + name.slice(1), share: top ? a.costUsd / top : 0, value: `${usd(a.costUsd)} · ${some(a.calls, "call")}` })),
    { kind: "gap" },
    { kind: "head", text: "In detail" },
    ...renderStats(all, false).split("\n").map((text): PanelRow => (text.trim() ? { kind: "text", text } : { kind: "gap" })),
  ];
}

function planRows({ snap }: PanelInput): PanelRow[] {
  if (!snap) return [{ kind: "text", text: "No plans yet. Say what to build, or /plan <goal>." }];
  const text = snap.state ? renderState(snap.graph, snap.state, false, snap.open) : `${renderPlan(snap.graph, false)}\n\nNot run yet: /run`;
  return text.split("\n").map((t) => (t.trim() ? { kind: "text", text: t } : { kind: "gap" }));
}

export function panelRows(tab: Tab, p: PanelInput): PanelRow[] {
  if (tab === "Plan") return planRows(p);
  if (tab === "Usage") return attempt(() => usageRows(p), [{ kind: "warn", text: "The ledger cannot be read." }]);
  let config: MandrillConfig | null = null;
  let problem: string | null = null;
  try {
    config = loadConfig(p.paths.config);
  } catch (err) {
    problem = (err as Error).message;
  }
  return tab === "Status" ? statusRows(p, config, problem) : configRows(p, config, problem);
}

/** Rows as they stand on a screen of `width` columns: what is longer goes on below, under its value. */
export function layRows(rows: PanelRow[], width: number): PanelRow[] {
  const label = labelWidth(rows);
  return rows.flatMap((r): PanelRow[] => {
    if (r.kind === "fact") return wrapRow(r.value, Math.max(10, width - label)).map((value, i) => ({ ...r, label: i ? "" : r.label, value }));
    if (r.kind === "text" || r.kind === "warn") return r.text.split("\n").flatMap((t) => wrapRow(t, Math.max(10, width - (r.kind === "warn" ? 2 : 0)))).map((text, i) => ({ kind: r.kind === "warn" && i ? "text" : r.kind, text: r.kind === "warn" && i ? `  ${text}` : text }) as PanelRow);
    return [r];
  });
}

export const labelWidth = (rows: PanelRow[]): number => Math.max(0, ...rows.map((r) => ("label" in r ? r.label.length : 0))) + 3;

/** The panel's place: its rows, and those of them its content gets. The conversation keeps the rest. */
export function panelSize(body: number): { height: number; room: number } {
  const height = Math.min(body, Math.max(20, Math.round(body * 0.7)));
  return { height, room: Math.max(1, height - 5) }; // a rule, the tabs, two gaps, the keys
}
