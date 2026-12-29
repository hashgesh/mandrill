import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { MandrillConfig } from "../core/config.js";
import { fileStamp } from "../core/paths.js";

export { sessionsDir } from "../core/paths.js";

/**
 * TUI sessions and prompt history, Claude Code style: kept outside the
 * repository (never a stray file in the working tree, works before git init),
 * one directory per folder under $XDG_STATE_HOME/mandrill/sessions/.
 * A session is a JSONL file of transcript entries; history is one JSONL file.
 */

export interface SessionEntry {
  kind: "user" | "step" | "out" | "ok" | "bad" | "info" | "ask" | "answer" | "tool" | /** How long a turn of Mandrill's took. */ "took" | /** Where things stand, for a user who was away. */ "recap";
  text: string;
  /** What one tool call of Mandrill's did; `text` is its title. */
  tool?: { detail: string; diff?: boolean; bad?: boolean; /** Still going on; never kept. */ now?: boolean };
  /** Part of Mandrill's own turn, so it knows of it already. */
  own?: boolean;
  shell?: boolean;
  /** A step's command as it was run, shown with verbose on. */
  command?: string;
}

export interface SessionInfo {
  id: string;
  /** The first thing typed, as a name for the session. */
  title: string;
  entries: number;
  updatedAt: number;
  /** How it ended: the last thing said in it, shortened, and whether that was a failure. */
  last: string;
  failed: boolean;
  pinned?: boolean;
  /** Taken off the list of conversations; /resume has it all the same. */
  hidden?: boolean;
}

/** What the user set for a session: another name, a place at the top, or none in the list. */
interface Mark {
  name?: string;
  pinned?: true;
  hidden?: true;
}
const marksFile = (dir: string) => path.join(dir, "marks.json");
const marks = new Map<string, { stamp: string | null; of: Record<string, Mark> }>();
function marksOf(dir: string): Record<string, Mark> {
  const stamp = fileStamp(marksFile(dir));
  const known = marks.get(dir);
  if (known && known.stamp === stamp) return known.of;
  let of: Record<string, Mark> = {};
  try {
    of = JSON.parse(readFileSync(marksFile(dir), "utf8")) ?? {};
  } catch {
    // none yet
  }
  marks.set(dir, { stamp, of });
  return of;
}
/** Only what `change` names; undefined takes it back. */
export function markSession(dir: string, id: string, change: { [K in keyof Mark]: Mark[K] | undefined }): void {
  const all = marksOf(dir);
  const next = JSON.parse(JSON.stringify({ ...all[id], ...change })) as Mark;
  if (JSON.stringify(next) === JSON.stringify(all[id] ?? {})) return;
  const { [id]: _before, ...rest } = all;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(marksFile(dir), JSON.stringify(Object.keys(next).length ? { ...rest, [id]: next } : rest) + "\n");
    marks.delete(dir);
  } catch {
    // The list goes on without it.
  }
}

const LAST_CHARS = 600;
/** How a conversation stands when nothing is at work in it. */
export function endOf(entries: SessionEntry[]): { last: string; failed: boolean } {
  const end = entries.findLast((e) => e.kind === "answer" || e.kind === "bad" || e.kind === "out" || (e.kind === "info" && !/^(?:Resumed|Continuing)/.test(e.text)));
  return { last: (end?.text ?? "").trim().slice(0, LAST_CHARS), failed: end?.kind === "bad" };
}

const HISTORY_KEEP = 500;

export const newSessionId = (now = new Date()): string => `${now.toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(16).slice(2, 8)}`;

export function appendEntry(dir: string, sessionId: string, entry: SessionEntry): void {
  mkdirSync(dir, { recursive: true });
  appendFileSync(path.join(dir, `${sessionId}.jsonl`), JSON.stringify(entry) + "\n");
}

/** Writes a session anew, when some of it was taken back. */
export function rewriteSession(dir: string, sessionId: string, entries: SessionEntry[]): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${sessionId}.jsonl`), entries.map((e) => JSON.stringify(e) + "\n").join(""));
}

function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  const out: T[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // A line cut short by a crash; the rest of the session still loads.
    }
  }
  return out;
}

export const loadSession = (dir: string, sessionId: string): SessionEntry[] => readJsonl<SessionEntry>(path.join(dir, `${sessionId}.jsonl`));

/** What each file held when it was last read; only one that changed since is read again. */
const infos = new Map<string, { stamp: string | null; info: SessionInfo }>();
/** Other files of the folder that are lines of JSON too. */
const NOT_SESSIONS = ["history.jsonl", "commands.jsonl"];
/** Sessions, most recently used first. */
export function listSessions(dir: string): SessionInfo[] {
  if (!existsSync(dir)) return [];
  const marked = marksOf(dir);
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl") && !NOT_SESSIONS.includes(f))
    .map((f) => {
      const file = path.join(dir, f);
      const stamp = fileStamp(file);
      const known = infos.get(file);
      if (known && known.stamp === stamp) return known.info;
      const entries = readJsonl<SessionEntry>(file);
      const info = {
        id: f.slice(0, -".jsonl".length),
        title: entries.find((e) => e.kind === "user")?.text.split("\n")[0] ?? "(empty)",
        entries: entries.length,
        updatedAt: statSync(file).mtimeMs,
        ...endOf(entries),
      };
      infos.set(file, { stamp, info });
      return info;
    })
    .filter((s) => s.entries > 0)
    .map((s) => {
      const m = marked[s.id];
      return m ? { ...s, title: m.name || s.title, pinned: !!m.pinned, hidden: !!m.hidden } : s;
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Per-folder choices kept between sessions, such as the /model pick. */
export interface Settings {
  model?: string;
  effort?: MandrillConfig["effort"];
  /** Show every tool call and the commands behind the steps. */
  verbose?: boolean;
}

export function loadSettings(dir: string): Settings {
  try {
    return JSON.parse(readFileSync(path.join(dir, "settings.json"), "utf8")) as Settings;
  } catch {
    return {};
  }
}

export function saveSettings(dir: string, settings: Settings): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "settings.json"), JSON.stringify(settings, null, 2) + "\n");
}

export function loadHistory(dir: string): string[] {
  return readJsonl<{ text: string }>(path.join(dir, "history.jsonl"))
    .map((h) => h.text)
    .slice(-HISTORY_KEEP);
}

export function appendHistory(dir: string, text: string): void {
  mkdirSync(dir, { recursive: true });
  appendFileSync(path.join(dir, "history.jsonl"), JSON.stringify({ text, ts: new Date().toISOString() }) + "\n");
}
