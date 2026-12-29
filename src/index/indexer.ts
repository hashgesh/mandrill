import type { SummarizeRunner } from "../agents/tarsier.js";
import { effortOf, type MandrillConfig } from "../core/config.js";
import type { MandrillPaths } from "../core/paths.js";
import { scanFiles, type FileScan, type SourceFile } from "./files.js";
import { packBatches, planIndex, type IndexPlan } from "./plan.js";
import { emptyIndex, loadIndex, saveIndex, SUMMARY_VERSION, type CodebaseIndex, type FileSummary } from "./store.js";

export interface IndexProgress {
  done: number; // files finished (summarized or failed)
  total: number;
}

export interface IndexRunOptions {
  force?: boolean;
  dryRun?: boolean;
  /** Stops starting new batches; batches in flight finish and are saved. */
  stopSignal?: AbortSignal;
  /** Cancels batches in flight too; their files are reported as failed. */
  cancelSignal?: AbortSignal;
  onProgress?: (p: IndexProgress) => void;
  now?: () => Date;
}

export interface IndexRunResult {
  model: string;
  plan: { toSummarize: string[]; unchanged: number; removed: string[] };
  skipped: FileScan["skipped"];
  batches: number;
  summarized: string[];
  failed: { path: string; error: string }[];
  costUsd: number;
  dryRun: boolean;
  aborted: boolean;
}

/** Runs up to `limit` tasks at a time; stops starting new ones once `signal` aborts. */
async function pool<T>(items: T[], limit: number, signal: AbortSignal | undefined, fn: (item: T) => Promise<void>) {
  let next = 0;
  const worker = async () => {
    while (next < items.length && !signal?.aborted) {
      const item = items[next++] as T;
      await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export async function runIndex(
  paths: MandrillPaths,
  config: MandrillConfig,
  runner: SummarizeRunner,
  opts: IndexRunOptions = {},
): Promise<IndexRunResult> {
  const now = opts.now ?? (() => new Date());
  const model = config.index.model ?? config.model;
  const scan = scanFiles(paths.root, config.index);
  const index: CodebaseIndex = loadIndex(paths.index) ?? emptyIndex();
  const plan: IndexPlan = planIndex(index, scan.files, { model, force: opts.force });
  const batches = packBatches(plan.toSummarize, config.index.batchBytes);

  const result: IndexRunResult = {
    model,
    plan: { toSummarize: plan.toSummarize.map((f) => f.path), unchanged: plan.unchanged.length, removed: plan.removed },
    skipped: scan.skipped,
    batches: batches.length,
    summarized: [],
    failed: [],
    costUsd: 0,
    dryRun: opts.dryRun ?? false,
    aborted: false,
  };
  if (opts.dryRun) return result;

  for (const p of plan.removed) delete index.entries[p];
  if (plan.removed.length > 0) saveIndex(paths.index, { ...index, updatedAt: now().toISOString() });

  const total = plan.toSummarize.length;
  const record = (batch: SourceFile[], summaries: Map<string, FileSummary>) => {
    const at = now().toISOString();
    for (const file of batch) {
      const summary = summaries.get(file.path);
      if (!summary) {
        result.failed.push({ path: file.path, error: "missing from Tarsier's output" });
        continue;
      }
      index.entries[file.path] = {
        ...summary,
        path: file.path,
        hash: file.hash,
        bytes: file.bytes,
        lines: file.lines,
        model,
        summaryVersion: SUMMARY_VERSION,
        summarizedAt: at,
      };
      result.summarized.push(file.path);
    }
    // Save after every batch: an interrupted run keeps everything finished so far.
    saveIndex(paths.index, { ...index, updatedAt: at });
  };

  const stop = opts.cancelSignal && opts.stopSignal
    ? AbortSignal.any([opts.stopSignal, opts.cancelSignal])
    : (opts.stopSignal ?? opts.cancelSignal);
  await pool(batches, config.index.concurrency, stop, async (batch) => {
    try {
      const run = await runner({ files: batch, model, effort: effortOf(config, "small"), signal: opts.cancelSignal });
      result.costUsd += run.costUsd;
      record(batch, run.summaries);
    } catch (err) {
      for (const file of batch) result.failed.push({ path: file.path, error: (err as Error).message });
    }
    opts.onProgress?.({ done: result.summarized.length + result.failed.length, total });
  });

  result.aborted = stop?.aborted ?? false;
  return result;
}
