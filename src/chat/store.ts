import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import type { Talk } from "../agents/sdk.js";
import { sessionsDir } from "../core/paths.js";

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
  /** Null: nothing had been said before it. */
  past: ChatState["past"];
  /** The folder with the copies. */
  before: string;
  files: UndoFile[];
}
export interface ChatState {
  /** "claude", or the provider whose format the messages are in. */
  of: string;
  past: (NonNullable<Talk["past"]> & { /** The last thing said, to go back to in Claude's session. */ at?: string }) | null;
  turns: Turn[];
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
  // Messages of other providers' models are kept with the turns only as far as they can still be gone back to.
  writeFileSync(file, JSON.stringify({ ...state, turns: state.turns.slice(-TURNS_KEPT) }), { mode: 0o600 });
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
  saveChat(root, session, { ...state, past: turn.past });
  return { prompt: turn.prompt, restored, kept };
}
