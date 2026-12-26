import type { NodeStatus } from "../graph/schema.js";

/** The TUI's colours. Filled surfaces set their own text colour too, so they read the same on a light terminal. */

/** The mandrill's mane: the prompt, headings, whatever wants attention. */
export const ACCENT = "#f39c12";
export const SHELL_COLOR = "#ff6ac1";
export const RUN_COLOR = "#3b8fe8";
export const MUTED = "gray";
/** Text on a filled surface: strong and quiet. */
export const INK = "#e6edf3";
export const INK_DIM = "#8b949e";
export const SURFACE = "#262c36";

export const STATUS_COLOR: Record<NodeStatus, string> = {
  pending: "#6e7681",
  running: RUN_COLOR,
  passed: "#3fb950",
  failed: "#f85149",
  blocked: "#d29922",
  cancelled: "#d29922",
};

/** A node's card, tinted by its status. */
export const CARD: Record<NodeStatus, string> = {
  pending: "#1f242c",
  running: "#1b2d42",
  passed: "#16291d",
  failed: "#3a1a1d",
  blocked: "#2e2614",
  cancelled: "#2e2614",
};

/** A line of the graph by the status of the node it leads to; one into a running node takes its agent's colours. */
export const LINE: Record<NodeStatus, string> = {
  pending: "#4b535d",
  running: RUN_COLOR,
  passed: "#2f8f46",
  failed: "#c93c37",
  blocked: "#8a6a1f",
  cancelled: "#8a6a1f",
};

/** `a` and `b` (#rrggbb) mixed; t = 0 is `a`. */
export function mix(a: string, b: string, t: number): string {
  const rgb = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const to = rgb(b);
  return `#${rgb(a).map((v, i) => Math.round(v + (to[i]! - v) * t).toString(16).padStart(2, "0")).join("")}`;
}

/** Orange to red to blue across the letters: the mandrill's mane, nose and cheeks. */
const STOPS = [
  [243, 156, 18],
  [232, 50, 60],
  [59, 143, 232],
];

/** The colour at t (0 to 1) along the colour stops (the wordmark's by default), as #rrggbb. */
export function gradient(t: number, stops: readonly (readonly number[])[] = STOPS): string {
  const x = Math.min(1, Math.max(0, t)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x));
  const f = x - i;
  return (
    "#" +
    stops[i]!.map((c, k) =>
      Math.round(c + (stops[i + 1]![k]! - c) * f)
        .toString(16)
        .padStart(2, "0"),
    ).join("")
  );
}
