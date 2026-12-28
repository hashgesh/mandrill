/** What a status line's command prints for a terminal, as pieces with their colours. */

export interface Piece {
  text: string;
  color?: string;
  background?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
}

/** The sixteen by name, in tones that read on the window's light and dark ground. */
const NAMED = ["#5c5c66", "#d1444b", "#3f9a55", "#b98220", "#4a86d8", "#a765c9", "#2f9aa3", "#9a9aa6", "#7c7c88", "#ee6a70", "#5abf70", "#dda43c", "#6fa8f0", "#c58be3", "#4fbcc5", "#c4c4cc"];
const hex = (r: number, g: number, b: number) => `#${[r, g, b].map((n) => Math.min(255, n || 0).toString(16).padStart(2, "0")).join("")}`;
function indexed(n: number): string {
  if (n < 16) return NAMED[n] ?? NAMED[7]!;
  if (n >= 232) return hex(...([0, 0, 0].map(() => 8 + (Math.min(n, 255) - 232) * 10) as [number, number, number]));
  const step = (v: number) => (v ? 55 + v * 40 : 0);
  return hex(step(Math.floor((n - 16) / 36)), step(Math.floor((n - 16) / 6) % 6), step((n - 16) % 6));
}

export function pieces(line: string): Piece[] {
  const out: Piece[] = [];
  let style: Omit<Piece, "text"> = {};
  let swapped = false;
  for (const part of line.replace(/\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/g, "").split(/(\x1b\[[\d;:]*m)/)) {
    const codes = /^\x1b\[([\d;:]*)m$/.exec(part);
    if (!codes) {
      const { color, background, ...rest } = style;
      if (part) out.push({ text: part, ...rest, ...(swapped ? { color: background ?? "var(--ground)", background: color ?? "var(--text)" } : { ...(color ? { color } : {}), ...(background ? { background } : {}) }) });
      continue;
    }
    const n = codes[1]!.split(/[;:]/).map(Number);
    for (let i = 0; i < n.length; i++) {
      const c = n[i]!;
      const set = (change: Omit<Piece, "text">) => (style = { ...style, ...change });
      if (c === 0) {
        style = {};
        swapped = false;
      } else if (c === 1) set({ bold: true });
      else if (c === 2) set({ dim: true });
      else if (c === 3) set({ italic: true });
      else if (c === 4) set({ underline: true });
      else if (c === 7) swapped = true;
      else if (c === 22) set({ bold: false, dim: false });
      else if (c === 23) set({ italic: false });
      else if (c === 24) set({ underline: false });
      else if (c === 27) swapped = false;
      else if (c === 39) set({ color: undefined });
      else if (c === 49) set({ background: undefined });
      else if (c === 38 || c === 48) {
        const colour = n[i + 1] === 2 ? hex(n[i + 2]!, n[i + 3]!, n[i + 4]!) : indexed(n[i + 2]!);
        i += n[i + 1] === 2 ? 4 : 2;
        set(c === 38 ? { color: colour } : { background: colour });
      } else if ((c >= 30 && c < 38) || (c >= 90 && c < 98)) set({ color: NAMED[c < 90 ? c - 30 : c - 82] });
      else if ((c >= 40 && c < 48) || (c >= 100 && c < 108)) set({ background: NAMED[c < 100 ? c - 40 : c - 92] });
    }
  }
  return out;
}
