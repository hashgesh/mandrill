import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * The ledger: one JSON line per event, appended to .mandrill/ledger/<YYYY-MM>.jsonl.
 * Agents, gates and runs record what they cost and how they ended; `mandrill
 * stats` reads it back. Recording never breaks a run: a write error is reported
 * once and ignored.
 *
 * Context (which command, run, plan or node an event belongs to) travels with
 * AsyncLocalStorage, so code deep in a run records events without being told
 * where it is.
 */

/** Mandrill's agents, plus "team": the role-based baseline the benchmark compares against. */
export type AgentName = "bonobo" | "howler" | "tarsier" | "chimp" | "mandrill" | "silverback" | "orangutan" | "baboon" | "gibbon" | "capuchin" | "macaque" | "vervet" | "team";

export interface Ctx {
  command?: "review" | "index" | "do" | "plan" | "run" | "ask" | "chat" | "describe" | "skill";
  runId?: string;
  planId?: string;
  nodeId?: string;
  /** The conversation it was done for. */
  session?: string;
}

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export type LedgerEvent =
  | {
      type: "agent";
      agent: AgentName;
      /** The crew agent this call ran as (graph.json crew), when it was one. */
      as?: string;
      model: string;
      ok: boolean;
      error?: string;
      costUsd: number;
      /** No price is known for this model: costUsd is 0, not what the call cost. */
      unpriced?: true;
      turns: number;
      durationMs: number;
      usage: Usage;
    }
  | { type: "gate"; gate: "contract"; passed: boolean; violations: number }
  | { type: "gate"; gate: "command"; command: string; passed: boolean; timedOut: boolean; durationMs: number }
  | {
      type: "gate";
      gate: "review";
      passed: boolean;
      findings: Record<"critical" | "major" | "minor" | "nit", number>;
      costUsd: number;
    }
  | {
      type: "work";
      status: "passed" | "failed" | "cancelled" | "error";
      reason: string | null;
      attempts: number;
      costUsd: number;
      durationMs: number;
      files: number;
    }
  | {
      /** A plan was saved; its planning agents ran before the plan had an id. */
      type: "plan";
      costUsd: number;
      nodes: number;
    }
  | {
      type: "node";
      kind: "work" | "explore";
      status: "passed" | "failed" | "cancelled";
      costUsd: number;
      durationMs: number;
      added?: number;
    };

export type LedgerEntry = LedgerEvent & { v: 1; ts: string; ctx: Ctx };

export interface LedgerSink {
  write(entry: LedgerEntry): void;
}

const store = new AsyncLocalStorage<Ctx>();
let sink: LedgerSink | null = null;
let warned = false;

export function currentCtx(): Ctx {
  return store.getStore() ?? {};
}

/** Runs `fn` with `ctx` merged over the surrounding context. */
export function withCtx<T>(ctx: Ctx, fn: () => T): T {
  return store.run({ ...currentCtx(), ...ctx }, fn);
}

/**
 * Enters `ctx` for the rest of the current async flow. For the CLI, which runs
 * one command per process; library code should use withCtx.
 */
export function enterCtx(ctx: Ctx): void {
  store.enterWith({ ...currentCtx(), ...ctx });
}

/** Names the conversation to the commands run for it. */
export const SESSION_ENV = "MANDRILL_SESSION";

export function configureLedger(next: LedgerSink | null): void {
  sink = next;
}

export function record(event: LedgerEvent, now: Date = new Date()): void {
  if (!sink) return;
  try {
    sink.write({ v: 1, ts: now.toISOString(), ctx: currentCtx(), ...event } as LedgerEntry);
  } catch (err) {
    if (!warned) {
      warned = true;
      process.emitWarning(`mandrill: could not write to the ledger: ${(err as Error).message}`);
    }
  }
}

/** Appends to one file per month, so the ledger never needs rewriting. */
export function fileSink(dir: string): LedgerSink {
  return {
    write(entry) {
      mkdirSync(dir, { recursive: true });
      appendFileSync(path.join(dir, `${entry.ts.slice(0, 7)}.jsonl`), JSON.stringify(entry) + "\n");
    },
  };
}

export function memorySink(): LedgerSink & { entries: LedgerEntry[] } {
  const entries: LedgerEntry[] = [];
  return { entries, write: (e) => void entries.push(e) };
}

/** All entries, oldest first. Lines that are not valid JSON (a torn write) are skipped and counted. */
/** What one conversation's agents cost. Only its own lines are parsed: the ledger holds every call ever made here. */
export function spentIn(dir: string, session: string): number {
  if (!existsSync(dir)) return 0;
  let costUsd = 0;
  for (const file of readdirSync(dir).filter((f) => MONTH.test(f))) {
    for (const line of readFileSync(path.join(dir, file), "utf8").split("\n")) {
      const e = line.includes(session) ? parseEntry(line) : null;
      if (e?.type === "agent" && e.ctx.session === session) costUsd += e.costUsd;
    }
  }
  return costUsd;
}

const MONTH = /^\d{4}-\d{2}\.jsonl$/;
function parseEntry(line: string): LedgerEntry | null {
  try {
    const e = JSON.parse(line) as LedgerEntry;
    return e && e.v === 1 && typeof e.type === "string" && typeof e.ts === "string" && typeof e.ctx === "object" && e.ctx !== null ? e : null;
  } catch {
    return null;
  }
}

export function readLedger(dir: string): { entries: LedgerEntry[]; skipped: number } {
  if (!existsSync(dir)) return { entries: [], skipped: 0 };
  const entries: LedgerEntry[] = [];
  let skipped = 0;
  for (const file of readdirSync(dir).filter((f) => MONTH.test(f)).sort()) {
    for (const line of readFileSync(path.join(dir, file), "utf8").split("\n")) {
      if (!line.trim()) continue;
      const e = parseEntry(line);
      if (e) entries.push(e);
      else skipped++;
    }
  }
  entries.sort((a, b) => a.ts.localeCompare(b.ts));
  return { entries, skipped };
}
