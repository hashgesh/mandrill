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
  kind: "user" | "step" | "out" | "ok" | "bad" | "info" | "ask" | "answer" | "tool";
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
/** Sessions, most recently used first. */
export function listSessions(dir: string): SessionInfo[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl") && f !== "history.jsonl")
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
      };
      infos.set(file, { stamp, info });
      return info;
    })
    .filter((s) => s.entries > 0)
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
