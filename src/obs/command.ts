import { readLedger } from "./ledger.js";
import { aggregate, parseSince, renderPlanStats, renderStats } from "./stats.js";

export class StatsInputError extends Error {}

export interface StatsFlags {
  since?: string;
  plan?: string;
  json?: boolean;
}

/** `mandrill stats`, minus the printing: what goes to stdout and stderr. */
export function statsCommand(
  ledgerDir: string,
  flags: StatsFlags,
  opts: { now?: Date; color?: boolean } = {},
): { stdout: string; stderr: string | null } {
  let since: Date | undefined;
  if (flags.since) {
    const parsed = parseSince(flags.since, opts.now);
    if (!parsed) throw new StatsInputError(`Cannot read --since "${flags.since}"; use e.g. 7d, 12h, 30m or 2026-11-01.`);
    since = parsed;
  }
  const { entries, skipped } = readLedger(ledgerDir);
  const stats = aggregate(entries, { since, planId: flags.plan });
  if (flags.json) return { stdout: JSON.stringify({ ...stats, skippedLines: skipped }, null, 2), stderr: null };
  const text = [renderStats(stats, opts.color), flags.plan ? renderPlanStats(stats, flags.plan) : ""].filter(Boolean).join("\n");
  return { stdout: text, stderr: skipped ? `(${skipped} unreadable ledger line(s) skipped)` : null };
}
