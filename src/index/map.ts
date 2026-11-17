import type { CodebaseIndex, IndexEntry } from "./store.js";

/**
 * Builds a compact repository map from Tarsier's index for another agent's
 * prompt — the first piece of Marmoset, the context compiler. Files closest
 * to `focus` (the changed files) come first and get the most detail; the map
 * stops at `maxBytes` and says how much it left out. Nothing is truncated
 * mid-entry.
 */
export interface RepoMap {
  text: string;
  included: number;
  total: number;
}

function sharedPrefixDepth(a: string, b: string): number {
  const pa = a.split("/").slice(0, -1);
  const pb = b.split("/").slice(0, -1);
  let i = 0;
  while (i < pa.length && i < pb.length && pa[i] === pb[i]) i++;
  return i;
}

function focusLine(e: IndexEntry): string {
  const parts = [`- ${e.path} (focus) — ${e.purpose}`];
  if (e.exports.length) parts.push(`  exports: ${e.exports.join(", ")}`);
  if (e.dependencies.length) parts.push(`  depends on: ${e.dependencies.join(", ")}`);
  if (e.notes) parts.push(`  notes: ${e.notes}`);
  return parts.join("\n");
}

function line(e: IndexEntry): string {
  const exports = e.exports.length ? ` [${e.exports.slice(0, 8).join(", ")}${e.exports.length > 8 ? ", …" : ""}]` : "";
  return `- ${e.path} — ${e.purpose}${exports}`;
}

export function buildRepoMap(index: CodebaseIndex, focus: string[], maxBytes: number): RepoMap {
  const entries = Object.values(index.entries);
  const focusSet = new Set(focus);
  const closeness = (e: IndexEntry) => Math.max(0, ...focus.map((f) => sharedPrefixDepth(e.path, f)));

  const ordered = entries.sort((a, b) => {
    const fa = focusSet.has(a.path) ? 1 : 0;
    const fb = focusSet.has(b.path) ? 1 : 0;
    if (fa !== fb) return fb - fa;
    const ca = closeness(a);
    const cb = closeness(b);
    if (ca !== cb) return cb - ca;
    return a.path.localeCompare(b.path);
  });

  const lines: string[] = [];
  let bytes = 0;
  for (const e of ordered) {
    const l = focusSet.has(e.path) ? focusLine(e) : line(e);
    const size = Buffer.byteLength(l) + 1;
    if (bytes + size > maxBytes) break;
    lines.push(l);
    bytes += size;
  }
  const omitted = ordered.length - lines.length;
  if (omitted > 0) lines.push(`(${omitted} more indexed file(s) omitted to fit the size limit)`);
  return { text: lines.join("\n"), included: ordered.length - omitted, total: ordered.length };
}
