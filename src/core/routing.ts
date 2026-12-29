import { z } from "zod";
import { readLedger, type LedgerEntry } from "../obs/ledger.js";
import type { MandrillConfig } from "./config.js";

const pool = z.array(z.string().trim().min(1).max(200).refine((m) => m !== "auto")).min(1).max(20);
export const Routing = z.object({
  index: pool.optional(), memory: pool.optional(), ask: pool.optional(),
  review: pool.optional(), plan: pool.optional(), work: pool.optional(),
  docs: pool.optional(), complex: pool.optional(),
}).strict();

const agents = { index: "tarsier", memory: "chimp", ask: "bonobo", review: "howler", plan: "silverback", work: "capuchin" } as const;
type Role = keyof typeof agents;

/** Keep the configured order until there is evidence for at least two models.
 * For workers use the finished job, since a successful API call may fail gates. */
export function choose(models: string[], role: Role, entries: LedgerEntry[]): string {
  const jobs = new Map(entries.flatMap((e) => e.type === "work" && e.ctx.runId && e.status !== "cancelled" ? [[e.ctx.runId, e] as const] : []));
  const ranked = models.map((model) => {
    const samples = entries.flatMap((e) => {
      if (e.type !== "agent" || e.agent !== agents[role] || e.model !== model) return [];
      const job = e.ctx.runId && jobs.get(e.ctx.runId);
      if (role === "work" && !job) return [];
      return [{ ok: role === "work" && job ? job.status === "passed" : e.ok, cost: e.unpriced ? Infinity : e.costUsd, ms: e.durationMs }];
    }).slice(-30);
    const mean = (field: "cost" | "ms") => samples.reduce((sum, s) => sum + s[field], 0) / samples.length;
    return { model, count: samples.length, success: samples.filter((s) => s.ok).length / samples.length, cost: mean("cost"), ms: mean("ms") };
  }).filter((s) => s.count >= 3);
  if (ranked.length < 2) return models[0]!;
  return ranked.sort((a, b) => b.success - a.success || a.cost - b.cost || a.ms - b.ms)[0]!.model;
}

export function route(config: MandrillConfig, ledger: string, goal = "", override?: string): void {
  if (override && override !== "auto") config.work.model = override;
  if (override === "auto") delete config.work.model;
  const pools = config.routing;
  if (!pools) return;
  let entries: LedgerEntry[] | undefined;
  for (const role of Object.keys(agents) as Role[]) {
    if (config[role].model) continue;
    let models = pools[role];
    if (role === "work" && goal) {
      if (/migration|migrate|architecture|refactor|authentication|mimari|kimlik doğrulama/i.test(goal)) models = pools.complex ?? models;
      else if (/\b(docs?|readme|documentation|typo)\b|doküman|yazım hatası/i.test(goal)) models = pools.docs ?? models;
    }
    if (models) {
      if (!entries) {
        try { entries = readLedger(ledger).entries; } catch { entries = []; }
      }
      config[role].model = choose(models, role, entries);
    }
  }
}
