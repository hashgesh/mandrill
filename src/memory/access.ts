import { facts, formatFact } from "./facts.js";
import picomatch from "picomatch";
import type { Recall } from "../agents/recall.js";
import type { MandrillConfig } from "../core/config.js";
import type { MandrillPaths } from "../core/paths.js";
import { branchExists, git } from "../graph/git.js";
import { listGraphs, loadGraph, loadState } from "../graph/store.js";
import { summarize } from "../graph/troop.js";
import { currentBlobs, describedOn, loadDescription, loadNotes, loadProject, type Note } from "./store.js";

/**
 * Reading the project memory: what agents are given up front, and what the recall
 * tool finds. All of it is code; no model is asked. What the disk can tell exactly
 * (unfinished plans, commits since the last note) is read from there, not remembered.
 */

export interface MemoryAccess {
  /** For whoever starts work: what the project is, the project page, open plans, newer commits and the notes related to `query`. */
  brief: (query: string) => string;
  /** The notes about these files, or about `query` when no globs are given; undefined when there are none. */
  related: (q: { query?: string; globs?: string[] }) => string | undefined;
  recall: Recall;
}

const MAX_NOTES = 5;

/** Notes by how well they match, best first; a word found in few notes counts more. Nothing asked = the latest. */
export function searchNotes(notes: Note[], q: { query?: string; globs?: string[] }, limit = MAX_NOTES): Note[] {
  const words = [...new Set((q.query ?? "").toLowerCase().match(/[\p{L}\p{N}_-]{3,}/gu) ?? [])];
  if (!words.length && !q.globs?.length) return notes.slice(0, limit);
  const texts = notes.map((n) => JSON.stringify(n).toLowerCase());
  const inFile = q.globs?.length ? picomatch(q.globs, { dot: true }) : () => false;
  const weight = new Map(words.map((w) => [w, 1 / Math.max(1, texts.filter((t) => t.includes(w)).length)]));
  return notes
    .map((note, i) => ({
      note,
      score: words.reduce((s, w) => s + (texts[i]!.includes(w) ? weight.get(w)! : 0), 0) + (note.files.some((f) => inFile(f.path)) ? 3 : 0),
    }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.note.at.localeCompare(a.note.at))
    .slice(0, limit)
    .map((x) => x.note);
}

export function renderNote(root: string, note: Note): string {
  const now = currentBlobs(root, note.files.map((f) => f.path));
  const changed = note.files.filter((f) => now.get(f.path) !== f.blob).map((f) => f.path);
  const list = (head: string, items: string[]) => (items.length ? [`${head}:`, ...items.map((i) => `- ${i}`)] : []);
  const some = (files: string[]) => files.slice(0, 12).join(", ") + (files.length > 12 ? `, and ${files.length - 12} more` : "");
  return [
    `## ${note.title} (${note.at.slice(0, 16).replace("T", " ")} UTC, ${note.kind} ${note.id}, ${note.status})`,
    note.summary,
    ...list("Decisions", note.decisions),
    ...list("Tried, did not work", note.failed),
    ...list("Open", note.open),
    ...(note.files.length ? [`Files: ${some(note.files.map((f) => f.path))}`] : []),
    ...(changed.length ? [`Check the code before relying on this note; these files differ from when it was written (changed since, or not merged): ${some(changed)}`] : []),
  ].join("\n");
}

/** Commits on HEAD after `head`, newest first; without `head`, or when it is not known here, the latest. */
export function commitsSince(root: string, head: string | undefined): string[] {
  const log = (...range: string[]) => git(root, ["log", "-n", "20", "--date=short", "--format=%h %ad %s", ...range], { ok: [0, 128] });
  const since = head ? log(`${head}..HEAD`) : undefined;
  const res = since?.status === 0 ? since : log();
  return res.status === 0 ? res.stdout.split("\n").filter(Boolean) : [];
}

/** Plans not run, not finished or not merged, one line each, newest first. */
export function openPlans(paths: MandrillPaths): string[] {
  const lines: string[] = [];
  for (const id of listGraphs(paths)) {
    if (lines.length >= 10) break;
    try {
      const graph = loadGraph(paths, id);
      const state = loadState(paths, id);
      const sum = state && summarize(state);
      const status = !sum
        ? "planned, not run"
        : !sum.done
          ? `unfinished, ${sum.passed} of ${graph.nodes.length} nodes passed`
          : state.finalReview?.passed === false
            ? "failed its final review"
            : branchExists(paths.root, state.branch)
              ? `finished, not merged (${state.branch})`
              : null;
      if (status) lines.push(`${id}: ${status}. ${graph.goal.split("\n")[0]!.slice(0, 160)}`);
    } catch {
      continue; // an unreadable plan is mandrill status's to report
    }
  }
  return lines;
}

/** The project's memory, or undefined when it is off or nothing has been remembered yet. */
export function memoryAccess(paths: MandrillPaths, config: MandrillConfig): MemoryAccess | undefined {
  if (!config.memory.enabled) return undefined;
  const notes = loadNotes(paths);
  const project = loadProject(paths);
  const description = loadDescription(paths);
  const saved = facts(paths);
  const relevant = (query = "") => {
    const words = query.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [];
    return saved.filter((f) => !words.length || words.some((w) => formatFact(f).toLowerCase().includes(w))).slice(0, 5).map(formatFact).join("\n");
  };
  if (!saved.length && !notes.length && !project && !description) return undefined;
  const clip = (s: string) => (s.length > config.memory.maxChars ? `${s.slice(0, config.memory.maxChars)}\n… (cut)` : s);
  const render = (found: Note[]) => found.map((n) => renderNote(paths.root, n)).join("\n\n");
  return {
    brief: (query) => {
      const list = (head: string, lines: string[]) => (lines.length ? `# ${head}\n${lines.map((l) => `- ${l}`).join("\n")}` : "");
      const found = searchNotes(notes, { query }, 3);
      // At most half, so that a long description never pushes out where the project stands.
      const half = Math.floor(config.memory.maxChars / 2);
      const day = describedOn(paths);
      return clip(
        [
          saved.length ? "# User notes (verify against current code)\n" + (relevant(query) || relevant()).slice(0, half) : "",
          description && `${description.length > half ? `${description.slice(0, half)}\n… (cut)` : description}${day ? `\n(Described on ${day}; the code wins where it has changed since.)` : ""}`,
          project,
          list("Open plans", openPlans(paths)),
          notes[0] ? list("Commits since the last note", commitsSince(paths.root, notes[0].head)) : "",
          found.length ? `# Notes on related work\n${render(found)}` : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
      );
    },
    related: (q) => {
      const found = searchNotes(notes, q, 3);
      return clip([relevant(q.query), render(found)].filter(Boolean).join("\n\n")) || undefined;
    },
    recall: (query) => {
      const found = searchNotes(notes, { query });
      return clip([relevant(query), render(found)].filter(Boolean).join("\n\n")) || "No note matches. Try other words, or an empty query for the latest notes.";
    },
  };
}
