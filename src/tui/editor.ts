/**
 * The input line's editing, with the keys Claude Code and shells use:
 * ←→ ctrl+b/f move, alt+b/f by word, ctrl+a/e (home/end) to the line's ends,
 * backspace, ctrl+d delete, ctrl+w a word back, ctrl+u/k to the line's start/end.
 * Text may span lines ("\" then enter, alt+enter, or a paste).
 */

export interface EditorState {
  text: string;
  cursor: number;
}

export interface EditKey {
  leftArrow?: boolean;
  rightArrow?: boolean;
  upArrow?: boolean;
  downArrow?: boolean;
  home?: boolean;
  end?: boolean;
  backspace?: boolean;
  delete?: boolean;
  ctrl?: boolean;
  meta?: boolean;
}

export const EMPTY: EditorState = { text: "", cursor: 0 };

export const at = (text: string): EditorState => ({ text, cursor: text.length });

export function insert(s: EditorState, str: string): EditorState {
  return { text: s.text.slice(0, s.cursor) + str + s.text.slice(s.cursor), cursor: s.cursor + str.length };
}

const lineStart = (s: EditorState) => s.text.lastIndexOf("\n", s.cursor - 1) + 1;
const lineEnd = (s: EditorState) => (s.text.indexOf("\n", s.cursor) === -1 ? s.text.length : s.text.indexOf("\n", s.cursor));

function wordBack(s: EditorState): number {
  let i = s.cursor;
  while (i > 0 && /\s/.test(s.text[i - 1]!)) i--;
  while (i > 0 && !/\s/.test(s.text[i - 1]!)) i--;
  return i;
}

function wordForward(s: EditorState): number {
  let i = s.cursor;
  while (i < s.text.length && /\s/.test(s.text[i]!)) i++;
  while (i < s.text.length && !/\s/.test(s.text[i]!)) i++;
  return i;
}

const cut = (s: EditorState, from: number, to: number): EditorState => ({ text: s.text.slice(0, from) + s.text.slice(to), cursor: from });
const move = (s: EditorState, cursor: number): EditorState => ({ ...s, cursor: Math.max(0, Math.min(s.text.length, cursor)) });

/** Moves a line up or down, keeping the column; null at the first or last line (the caller's history then). */
export function verticalMove(s: EditorState, up: boolean): EditorState | null {
  const start = lineStart(s);
  const col = s.cursor - start;
  if (up) {
    if (start === 0) return null;
    const prevStart = s.text.lastIndexOf("\n", start - 2) + 1;
    return move(s, Math.min(prevStart + col, start - 1));
  }
  const end = lineEnd(s);
  if (end === s.text.length) return null;
  const nextEnd = s.text.indexOf("\n", end + 1) === -1 ? s.text.length : s.text.indexOf("\n", end + 1);
  return move(s, Math.min(end + 1 + col, nextEnd));
}

/** The new state for an editing key, or null when the key is not an editing key. */
export function edit(s: EditorState, ch: string, key: EditKey): EditorState | null {
  if (key.leftArrow || (key.ctrl && ch === "b")) return move(s, s.cursor - 1);
  if (key.rightArrow || (key.ctrl && ch === "f")) return move(s, s.cursor + 1);
  if (key.meta && ch === "b") return move(s, wordBack(s));
  if (key.meta && ch === "f") return move(s, wordForward(s));
  if (key.home || (key.ctrl && ch === "a")) return move(s, lineStart(s));
  if (key.end || (key.ctrl && ch === "e")) return move(s, lineEnd(s));
  // Most terminals send DEL for backspace, which Ink reports as delete.
  if (key.backspace || key.delete) return s.cursor > 0 ? cut(s, s.cursor - 1, s.cursor) : s;
  if (key.ctrl && ch === "d") return cut(s, s.cursor, s.cursor + 1);
  if (key.ctrl && ch === "w") return cut(s, wordBack(s), s.cursor);
  if (key.ctrl && ch === "u") return cut(s, lineStart(s), s.cursor);
  if (key.ctrl && ch === "k") return cut(s, s.cursor, lineEnd(s));
  return null;
}
