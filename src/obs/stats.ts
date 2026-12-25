import { styleText } from "node:util";
import type { AgentName, LedgerEntry, Usage } from "./ledger.js";

/**
 * Aggregates the ledger into the numbers that say whether Mandrill's way of
 * working pays off: what each agent costs, how often work passes its gates
 * first time, how often Macaque's repairs rescue it, and which gates fail.
 * Pure: entries in, numbers out.
 */

export interface StatsFilter {
  since?: Date;
  planId?: string;
}

export interface AgentStats {
  calls: number;
  failed: number;
  costUsd: number;
  turns: number;
  durationMs: number;
  usage: Usage;
}

export interface CommandGateStats {
  runs: number;
  failed: number;
  timedOut: number;
  durationMs: number;
}

export interface Stats {
  entries: number;
  from: string | null;
  to: string | null;
  totals: AgentStats & { cacheHitRate: number | null };
  /** Calls to models whose price is not known, counted as $0. */
  unpriced: number;
  byAgent: Partial<Record<AgentName, AgentStats>>;
  byCommand: Record<string, { calls: number; costUsd: number }>;
  work: {
    runs: number;
    byStatus: Record<string, number>;
    firstTryPassed: number;
    /** Runs that went to Macaque at least once. */
    neededRepair: number;
    repairedPassed: number;
    attempts: number;
    costUsd: number;
    durations: number[];
    failureReasons: Record<string, number>;
  };
  gates: {
    contract: { runs: number; failed: number };
    review: { runs: number; failed: number; findings: Record<"critical" | "major" | "minor" | "nit", number> };
    commands: Record<string, CommandGateStats>;
  };
  nodes: {
    runs: number;
    byStatus: Record<string, number>;
    exploreRuns: number;
    added: number;
    byNode: Record<string, { planId: string; kind: string; status: string; costUsd: number; durationMs: number; runs: number }>;
  };
  plans: number;
  /** Silverback's cost for the plans in view (recorded under each plan's id). */
  planningUsd: number;
}

const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const emptyAgent = (): AgentStats => ({ calls: 0, failed: 0, costUsd: 0, turns: 0, durationMs: 0, usage: emptyUsage() });

export function cacheHitRate(u: Usage): number | null {
  const total = u.input + u.cacheRead + u.cacheWrite;
  return total > 0 ? u.cacheRead / total : null;
}

/** Groups a run's failure reason into a few stable buckets. */
export function reasonBucket(reason: string | null): string {
  if (!reason) return "unknown";
  if (/made no changes/.test(reason)) return "no changes";
  if (/writes contract/.test(reason)) return "contract violation";
  if (/still failing after/.test(reason)) return "gates still failing";
  if (/review gate could not run|found no diff to review/.test(reason)) return "review gate could not run";
  if (/Interrupted/.test(reason)) return "interrupted";
  if (/failed \(error_max_turns\)|max_turns/.test(reason)) return "agent ran out of turns";
  return "agent or system error";
}

/** "7d", "12h", "30m" or an ISO date. */
export function parseSince(value: string, now: Date = new Date()): Date | null {
  const rel = /^(\d+)\s*([dhm])$/.exec(value.trim());
  if (rel) {
    const n = Number(rel[1]);
    const ms = { d: 86_400_000, h: 3_600_000, m: 60_000 }[rel[2] as "d" | "h" | "m"];
    return new Date(now.getTime() - n * ms);
  }
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

function addUsage(a: Usage, b: Usage): void {
  a.input += b.input;
  a.output += b.output;
  a.cacheRead += b.cacheRead;
  a.cacheWrite += b.cacheWrite;
}

export function aggregate(all: LedgerEntry[], filter: StatsFilter = {}): Stats {
  const entries = all.filter(
    (e) => (!filter.since || new Date(e.ts) >= filter.since) && (!filter.planId || e.ctx.planId === filter.planId),
  );
  const s: Stats = {
    entries: entries.length,
    from: entries[0]?.ts ?? null,
    to: entries.at(-1)?.ts ?? null,
    totals: { ...emptyAgent(), cacheHitRate: null },
    unpriced: 0,
    byAgent: {},
    byCommand: {},
    work: { runs: 0, byStatus: {}, firstTryPassed: 0, neededRepair: 0, repairedPassed: 0, attempts: 0, costUsd: 0, durations: [], failureReasons: {} },
    gates: {
      contract: { runs: 0, failed: 0 },
      review: { runs: 0, failed: 0, findings: { critical: 0, major: 0, minor: 0, nit: 0 } },
      commands: {},
    },
    nodes: { runs: 0, byStatus: {}, exploreRuns: 0, added: 0, byNode: {} },
    plans: new Set(entries.map((e) => e.ctx.planId).filter(Boolean)).size,
    planningUsd: 0,
  };

  for (const e of entries) {
    switch (e.type) {
      case "agent": {
        const a = (s.byAgent[e.agent] ??= emptyAgent());
        for (const t of [a, s.totals]) {
          t.calls++;
          if (!e.ok) t.failed++;
          t.costUsd += e.costUsd;
          t.turns += e.turns;
          t.durationMs += e.durationMs;
          addUsage(t.usage, e.usage);
        }
        if (e.unpriced) s.unpriced++;
        const cmd = (s.byCommand[e.ctx.command ?? "other"] ??= { calls: 0, costUsd: 0 });
        cmd.calls++;
        cmd.costUsd += e.costUsd;
        break;
      }
      case "gate":
        if (e.gate === "contract") {
          s.gates.contract.runs++;
          if (!e.passed) s.gates.contract.failed++;
        } else if (e.gate === "review") {
          s.gates.review.runs++;
          if (!e.passed) s.gates.review.failed++;
          for (const k of ["critical", "major", "minor", "nit"] as const) s.gates.review.findings[k] += e.findings[k];
        } else {
          const c = (s.gates.commands[e.command] ??= { runs: 0, failed: 0, timedOut: 0, durationMs: 0 });
          c.runs++;
          if (!e.passed) c.failed++;
          if (e.timedOut) c.timedOut++;
          c.durationMs += e.durationMs;
        }
        break;
      case "work": {
        const w = s.work;
        w.runs++;
        w.byStatus[e.status] = (w.byStatus[e.status] ?? 0) + 1;
        w.attempts += e.attempts;
        w.costUsd += e.costUsd;
        w.durations.push(e.durationMs);
        if (e.status === "passed" && e.attempts === 1) w.firstTryPassed++;
        if (e.attempts > 1) {
          w.neededRepair++;
          if (e.status === "passed") w.repairedPassed++;
        }
        if (e.status !== "passed") {
          const b = reasonBucket(e.reason);
          w.failureReasons[b] = (w.failureReasons[b] ?? 0) + 1;
        }
        break;
      }
      case "plan":
        s.planningUsd += e.costUsd;
        // Without a plan filter, Silverback's own agent events already count this cost.
        if (filter.planId) s.totals.costUsd += e.costUsd;
        break;
      case "node": {
        const n = s.nodes;
        n.runs++;
        n.byStatus[e.status] = (n.byStatus[e.status] ?? 0) + 1;
        if (e.kind === "explore") {
          n.exploreRuns++;
          n.added += e.added ?? 0;
        }
        const key = `${e.ctx.planId ?? "?"}/${e.ctx.nodeId ?? "?"}`;
        const prev = n.byNode[key];
        n.byNode[key] = {
          planId: e.ctx.planId ?? "?",
          kind: e.kind,
          status: e.status, // the latest run wins
          costUsd: (prev?.costUsd ?? 0) + e.costUsd,
          durationMs: (prev?.durationMs ?? 0) + e.durationMs,
          runs: (prev?.runs ?? 0) + 1,
        };
        break;
      }
    }
  }
  s.totals.cacheHitRate = cacheHitRate(s.totals.usage);
  return s;
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? (sorted[mid] as number) : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2;
}

// ---- rendering -------------------------------------------------------------------------------

const usd = (n: number) => `$${n.toFixed(n >= 100 ? 0 : n >= 1 ? 2 : 4)}`;
const pct = (n: number | null) => (n === null ? "—" : `${Math.round(n * 100)}%`);
const secs = (ms: number) => (ms >= 60_000 ? `${(ms / 60_000).toFixed(1)}m` : `${(ms / 1000).toFixed(1)}s`);
const tok = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}k` : `${n}`);
const ratio = (a: number, b: number) => (b > 0 ? a / b : null);

function table(rows: string[][]): string[] {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length))) ?? [];
  return rows.map((r) => `  ${r.map((c, i) => (i === 0 ? c.padEnd(widths[i] ?? 0) : c.padStart(widths[i] ?? 0))).join("  ")}`);
}

export function renderStats(s: Stats, color = process.stdout.isTTY ?? false): string {
  const h = (t: string) => (color ? styleText("bold", t, { validateStream: false }) : t);
  if (s.entries === 0) return "No ledger entries yet. Run mandrill review, do, plan or run first.";
  const lines: string[] = [];
  lines.push(h(`Ledger: ${s.entries} events, ${s.from?.slice(0, 16).replace("T", " ")} → ${s.to?.slice(0, 16).replace("T", " ")} UTC`));
  const t = s.totals;
  lines.push(
    `  ${usd(t.costUsd)} over ${t.calls} agent calls${t.failed ? ` (${t.failed} failed)` : ""} · ${secs(t.durationMs)} of agent time · ` +
      `${tok(t.usage.input + t.usage.cacheRead + t.usage.cacheWrite)} in / ${tok(t.usage.output)} out tokens · cache hit ${pct(t.cacheHitRate)}`,
  );

  if (s.unpriced) lines.push(`  ${s.unpriced} call(s) went to models without a known price and count as $0; set providers.<name>.prices in the config`);

  lines.push("", h("By agent"));
  const agentRows = [["agent", "calls", "cost", "avg turns", "avg time", "cache hit"]];
  for (const [name, a] of Object.entries(s.byAgent).sort((x, y) => (y[1]?.costUsd ?? 0) - (x[1]?.costUsd ?? 0))) {
    if (!a) continue;
    agentRows.push([
      name,
      `${a.calls}${a.failed ? ` (${a.failed}✘)` : ""}`,
      usd(a.costUsd),
      (a.turns / a.calls).toFixed(1),
      secs(a.durationMs / a.calls),
      pct(cacheHitRate(a.usage)),
    ]);
  }
  lines.push(...table(agentRows));

  lines.push("", h("By command"));
  lines.push(...table([["command", "calls", "cost"], ...Object.entries(s.byCommand).map(([c, v]) => [c, `${v.calls}`, usd(v.costUsd)])]));

  const w = s.work;
  if (w.runs) {
    const passed = w.byStatus.passed ?? 0;
    lines.push("", h("Work (mandrill do and plan nodes)"));
    lines.push(`  ${w.runs} runs · ${passed} passed (${pct(ratio(passed, w.runs))}) · first try ${w.firstTryPassed} (${pct(ratio(w.firstTryPassed, w.runs))})`);
    lines.push(
      `  Macaque needed in ${w.neededRepair} (${pct(ratio(w.neededRepair, w.runs))}); its repairs got ${w.repairedPassed} of them through (${pct(ratio(w.repairedPassed, w.neededRepair))})`,
    );
    const med = median(w.durations);
    lines.push(
      `  ${(w.attempts / w.runs).toFixed(2)} attempts per run · ${passed ? usd(w.costUsd / passed) : "—"} per passed run · median ${med === null ? "—" : secs(med)}`,
    );
    const reasons = Object.entries(w.failureReasons).sort((a, b) => b[1] - a[1]);
    if (reasons.length) lines.push(`  not passed: ${reasons.map(([r, n]) => `${r} ×${n}`).join(", ")}`);
  }

  const g = s.gates;
  if (g.contract.runs || g.review.runs || Object.keys(g.commands).length) {
    lines.push("", h("Gates"));
    const rows = [["gate", "runs", "failed", "avg time"]];
    if (g.contract.runs) rows.push(["contract", `${g.contract.runs}`, pct(ratio(g.contract.failed, g.contract.runs)), "—"]);
    for (const [cmd, c] of Object.entries(g.commands)) {
      rows.push([cmd.length > 40 ? `${cmd.slice(0, 37)}...` : cmd, `${c.runs}`, `${pct(ratio(c.failed, c.runs))}${c.timedOut ? ` (${c.timedOut} timeout)` : ""}`, secs(c.durationMs / c.runs)]);
    }
    if (g.review.runs) rows.push(["review (Howler)", `${g.review.runs}`, pct(ratio(g.review.failed, g.review.runs)), "—"]);
    lines.push(...table(rows));
    if (g.review.runs) {
      const f = g.review.findings;
      lines.push(`  review findings: ${f.critical} critical, ${f.major} major, ${f.minor} minor, ${f.nit} nit`);
    }
  }

  const n = s.nodes;
  if (n.runs) {
    lines.push("", h("Plans"));
    lines.push(
      `  ${s.plans} plan(s) · ${n.runs} node runs · ${Object.entries(n.byStatus).map(([k, v]) => `${v} ${k}`).join(", ")}` +
        (n.exploreRuns ? ` · ${n.exploreRuns} explore run(s) added ${n.added} node(s)` : ""),
    );
  }
  return lines.join("\n");
}

/** Per-node table for one plan. */
export function renderPlanStats(s: Stats, planId: string): string {
  const rows = [["node", "kind", "status", "runs", "cost", "time"]];
  for (const [key, v] of Object.entries(s.nodes.byNode)) {
    if (v.planId !== planId) continue;
    rows.push([key.slice(planId.length + 1), v.kind, v.status, `${v.runs}`, usd(v.costUsd), secs(v.durationMs)]);
  }
  if (rows.length === 1 && s.planningUsd === 0) return "";
  return ["", `Plan ${planId}: planning ${usd(s.planningUsd)}`, ...(rows.length > 1 ? table(rows) : [])].join("\n");
}
