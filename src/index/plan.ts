import type { SourceFile } from "./files.js";
import { SUMMARY_VERSION, type CodebaseIndex } from "./store.js";

export interface IndexPlan {
  /** New files, or files whose content, model or summary version changed. */
  toSummarize: SourceFile[];
  unchanged: string[];
  /** Indexed paths that no longer exist (or are now skipped). */
  removed: string[];
}

export function planIndex(
  index: CodebaseIndex,
  files: SourceFile[],
  opts: { model: string; force?: boolean },
): IndexPlan {
  const toSummarize: SourceFile[] = [];
  const unchanged: string[] = [];
  const present = new Set(files.map((f) => f.path));

  for (const file of files) {
    const entry = index.entries[file.path];
    const fresh =
      !opts.force &&
      entry !== undefined &&
      entry.hash === file.hash &&
      entry.model === opts.model &&
      entry.summaryVersion === SUMMARY_VERSION;
    if (fresh) unchanged.push(file.path);
    else toSummarize.push(file);
  }
  const removed = Object.keys(index.entries).filter((p) => !present.has(p));
  return { toSummarize, unchanged, removed };
}

/** Greedy packing in path order, so related files tend to share a batch. */
export function packBatches(files: SourceFile[], batchBytes: number): SourceFile[][] {
  const batches: SourceFile[][] = [];
  let current: SourceFile[] = [];
  let size = 0;
  for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
    if (current.length > 0 && size + file.bytes > batchBytes) {
      batches.push(current);
      current = [];
      size = 0;
    }
    current.push(file);
    size += file.bytes;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}
