import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

/** Bump when Tarsier's prompt or summary shape changes: every entry is then re-summarized. */
export const SUMMARY_VERSION = 1;

export const FileSummarySchema = z.object({
  purpose: z.string().describe("One or two sentences: what this file is for and what it does"),
  exports: z.array(z.string()).describe("Public symbols, commands, endpoints or config keys it provides; empty if none"),
  dependencies: z
    .array(z.string())
    .describe("Modules or repository files it imports or relies on, as written in the file"),
  notes: z.string().nullable().describe("Non-obvious behavior, invariants or pitfalls worth knowing; null if none"),
});

export type FileSummary = z.infer<typeof FileSummarySchema>;

export const IndexEntrySchema = FileSummarySchema.extend({
  path: z.string(),
  hash: z.string(),
  bytes: z.number(),
  lines: z.number(),
  model: z.string(),
  summaryVersion: z.number(),
  summarizedAt: z.string(),
});

export type IndexEntry = z.infer<typeof IndexEntrySchema>;

export const IndexSchema = z.object({
  version: z.literal(1),
  updatedAt: z.string(),
  entries: z.record(z.string(), IndexEntrySchema),
});

export type CodebaseIndex = z.infer<typeof IndexSchema>;

export class IndexStoreError extends Error {}

export function indexFile(indexDir: string): string {
  return path.join(indexDir, "index.json");
}

export function emptyIndex(): CodebaseIndex {
  return { version: 1, updatedAt: new Date(0).toISOString(), entries: {} };
}

export function loadIndex(indexDir: string): CodebaseIndex | null {
  const file = indexFile(indexDir);
  if (!existsSync(file)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new IndexStoreError(`${file} is not valid JSON (${(err as Error).message}); delete it and re-run mandrill index.`);
  }
  const parsed = IndexSchema.safeParse(raw);
  if (!parsed.success) {
    throw new IndexStoreError(`${file} has an unexpected shape; delete it and re-run mandrill index.`);
  }
  return parsed.data;
}

/** Writes atomically so an interrupted run never leaves a half-written index. */
export function saveIndex(indexDir: string, index: CodebaseIndex): void {
  mkdirSync(indexDir, { recursive: true });
  const file = indexFile(indexDir);
  const tmp = `${file}.${process.pid}.tmp`;
  const sorted = Object.fromEntries(Object.entries(index.entries).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(tmp, JSON.stringify({ ...index, entries: sorted }, null, 2) + "\n");
  renameSync(tmp, file);
}
