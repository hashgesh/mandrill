import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import type { Talk } from "../agents/sdk.js";
import type { Effort } from "../core/config.js";
import { sessionsDir } from "../core/paths.js";
import type { Usage } from "../obs/ledger.js";
import type { Meter } from "./events.js";

/**
 * What a conversation is gone on from, beside its transcript in the user's state folder: the agent's own past, and for
 * each turn what /undo needs: where the past stood before it, and what the files it edited were.
 */

export interface UndoFile {
  path: string;
  /** Whether there is a copy; false = the turn made the file. */
  was: boolean;
  /** What the turn left: a file changed again since is not put back over that. Null = it was gone. */
  left: string | null;
}
export interface Turn {
  /** What the user typed. */
  prompt: string;
  /** Where the agent's past ended before it, as how many messages for other providers' models. Null: nothing had been said. */
  past: { session: string; at?: string } | { count: number } | null;
  /** The folder with the copies. */
  before: string;
  files: UndoFile[];
}
export interface ChatState {
  /** "claude", or the provider whose format the messages are in. */
  of: string;
  past: NonNullable<Talk["past"]> | null;
  turns: Turn[];
  meter?: Meter;
  /** What a model turned out to take when it was asked with an effort it does not know, so that each turn need not find out. */
  effort?: { model: string; asked: Effort; got: Effort | null };
}

const TURNS_KEPT = 20;

const fileOf = (root: string, session: string) => path.join(sessionsDir(root), `${path.basename(session)}.agent.json`);

export function loadChat(root: string, session: string): ChatState | null {
  try {
    return JSON.parse(readFileSync(fileOf(root, session), "utf8")) as ChatState;
  } catch {
    return null; // none yet, or cut short: the transcript stands in
  }
}

export function saveChat(root: string, session: string, state: ChatState): void {
  const file = fileOf(root, session);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ ...state, turns: state.turns.slice(-TURNS_KEPT) }), { mode: 0o600 });
}

/**
 * What each reply took, in the lines Claude Code's transcripts have. A status line's command reads there how fast the
 * model is; of a model that is not Claude, Claude Code keeps none.
 */
export const callsFile = (root: string, session: string) => path.join(sessionsDir(root), `${path.basename(session)}.transcript`);
export function keepCall(root: string, session: string, model: string, { usage: u, ms }: { usage: Usage; ms: number }, now = Date.now()): void {
  const line = (type: string, at: number, message: object) => JSON.stringify({ type, timestamp: new Date(at).toISOString(), sessionId: session, message }) + "\n";
  const usage = { input_tokens: u.input, output_tokens: u.output, cache_read_input_tokens: u.cacheRead, cache_creation_input_tokens: u.cacheWrite };
  try {
    mkdirSync(sessionsDir(root), { recursive: true });
    appendFileSync(callsFile(root, session), line("user", now - ms, { role: "user" }) + line("assistant", now, { id: `${session}-${now}`, role: "assistant", model, usage }), { mode: 0o600 });
  } catch {
    // Only the status line does without it.
  }
}

export const printOf = (file: string): string | null => (existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : null);

/** Takes the last turn back: its edits, and what the agent remembers of it. Null when there is none. */
export function undoTurn(root: string, session: string): { prompt: string; restored: string[]; kept: string[] } | null {
  const state = loadChat(root, session);
  const turn = state?.turns.pop();
  if (!state || !turn) return null;
  const restored: string[] = [];
  const kept: string[] = [];
  for (const f of turn.files) {
    const file = path.join(root, f.path);
    const copy = path.join(turn.before, f.path);
    if (printOf(file) !== f.left || (f.was && !existsSync(copy))) {
      kept.push(f.path);
      continue;
    }
    if (f.was) copyFileSync(copy, file);
    else rmSync(file, { force: true });
    restored.push(f.path);
  }
  const { past } = turn;
  const { past: now } = state;
  saveChat(root, session, {
    ...state,
    // Without a place to go back to, the agent reads the transcript instead.
    past: past && "session" in past && past.at ? { ...past, cut: true } : past && "count" in past && now && "messages" in now ? { messages: now.messages.slice(0, past.count) } : null,
  });
  return { prompt: turn.prompt, restored, kept };
}
