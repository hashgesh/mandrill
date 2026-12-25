import dagre from "@dagrejs/dagre";
import type { Point } from "@dagrejs/dagre";
import { agentFor } from "../graph/crew.js";
import { MARK, STYLE } from "../graph/render.js";
import { gradient } from "./banner.js";
import { type Graph, type GraphState, type NodeStatus } from "../graph/schema.js";
import { duration, usd } from "./data.js";

/**
 * Draws a plan top to bottom as a layered diagram: dagre (the Sugiyama layout
 * behind most graph tools) places one box per node in ranks and orders them to
 * keep crossings few; edges run as right-angled lines from a box's bottom into
 * the top of what it feeds, and cells where lines meet become the matching
 * box-drawing junction.
 *
 * Live: the running node's box is heavy and pulses, the lanes into it carry a
 * moving glint, and lines are green where work has flowed, red into a failed
 * node and grey where nothing has started.
 */

export interface Segment {
  text: string;
  color?: string;
  bold?: boolean;
}

export interface GraphView {
  lines: Segment[][];
  /** The row of the first running (else failed, else pending) node, to keep in view. */
  focusRow: number;
}

export const SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

const UP = 1;
const DOWN = 2;
const LEFT = 4;
const RIGHT = 8;
const JUNCTION: Record<number, string> = {
  [LEFT | RIGHT]: "─",
  [UP | DOWN]: "│",
  [DOWN | RIGHT]: "╭",
  [DOWN | LEFT]: "╮",
  [UP | RIGHT]: "╰",
  [UP | LEFT]: "╯",
  [UP | DOWN | RIGHT]: "├",
  [UP | DOWN | LEFT]: "┤",
  [LEFT | RIGHT | DOWN]: "┬",
  [LEFT | RIGHT | UP]: "┴",
  [UP | DOWN | LEFT | RIGHT]: "┼",
  [LEFT]: "─",
  [RIGHT]: "─",
  [UP]: "│",
  [DOWN]: "│",
};

const BOX_ROWS = 4; // top border, label, details, bottom border; one more for the agent when the plan has a crew
const NODE_SEP = 2; // columns between boxes side by side
const RANK_SEP = 3; // rows between ranks: down, across, the arrowhead
const MIN_BOX_W = 13;
const MAX_BOX_W = 33;
/** Line colours by priority: a cell shared by several edges shows the most telling one. */
const FLOW = "flow"; // into a running node: "flow" or "flow:<agent>", drawn in its colours with a moving glint
const LINE_RANK: Record<string, number> = { gray: 0, yellow: 1, green: 2, red: 3, [FLOW]: 4 };
const rankOf = (color: string) => (color.startsWith(FLOW) ? LINE_RANK[FLOW]! : LINE_RANK[color]!);

/**
 * A run's progress line, short enough for a box: "Capuchin is working" → "Capuchin working",
 * "Macaque is repairing (attempt 1 of 2)" → "Macaque repairing 1/2", "gate: Howler review" → "Howler reviewing".
 */
export function shortPhase(text: string): string {
  if (text === "gate: Howler review") return "Howler reviewing";
  const gateRun = /^([\w-]+) runs gate: (.+)$/.exec(text);
  if (gateRun) return `${gateRun[1]} → ${gateRun[2]}`;
  const gate = /^gate: (.+)$/.exec(text);
  if (gate) return `gate ${gate[1]}`;
  const agent = /^([\w-]+) is (\S+)(?: (?:its \w+|the whole plan))?(?: \(attempt (\d+) of (\d+)\))?$/.exec(text);
  if (agent) return `${agent[1]} ${agent[2]}${agent[3] ? ` ${agent[3]}/${agent[4]}` : ""}`;
  return text;
}

export const AGENTS = ["Mandrill", "Silverback", "Orangutan", "Baboon", "Gibbon", "Capuchin", "Macaque", "Howler", "Tarsier", "Chimp"];

/** Each agent's own gradient, from its animal's colours (RGB stops), wherever it is shown at work. */
export const AGENT_STOPS: Record<string, [number, number, number][]> = {
  Mandrill: [[45, 95, 215], [235, 75, 75]], // the blue ridges to the red nose
  Silverback: [[150, 150, 165], [235, 237, 245]], // charcoal to the silver back
  Orangutan: [[200, 70, 20], [250, 165, 60]], // deep russet to orange fur
  Baboon: [[190, 150, 40], [245, 215, 110]], // olive gold to tan
  Gibbon: [[40, 160, 90], [160, 225, 120]], // the canopy it swings through
  Capuchin: [[150, 95, 50], [245, 220, 175]], // brown body to cream face
  Macaque: [[225, 60, 85], [250, 160, 170]], // the red face to pink
  Howler: [[170, 50, 190], [240, 140, 230]], // its call, purple to magenta
  Tarsier: [[20, 140, 150], [120, 225, 215]], // deep teal to its glowing eyes
  Chimp: [[95, 85, 80], [215, 180, 155]], // black fur to a bare face
};

/** An agent's gradient; a crew agent, which has no animal here, gets a hue from its name. */
export function stopsOf(name: string): [number, number, number][] {
  const own = AGENT_STOPS[name];
  if (own) return own;
  const hue = [...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 0);
  // HSL to RGB, one channel at a time.
  const rgb = (l: number) => [0, 8, 4].map((n) => {
    const k = (n + hue / 30) % 12;
    return Math.round(255 * (l - 0.7 * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  }) as [number, number, number];
  return [rgb(0.45), rgb(0.75)];
}

/** The agents named in what the running nodes are doing, crew agents last, e.g. ["Howler", "colobus-migrations"]. */
export function activeAgents(phases: Record<string, string>): string[] {
  const shorts = Object.values(phases).map(shortPhase);
  const crew = shorts.flatMap((p) => /^([a-z]+(?:-[a-z0-9]+)+) (?:working|repairing|→)/.exec(p)?.[1] ?? []);
  return [...AGENTS.filter((n) => shorts.some((p) => p.startsWith(n))), ...new Set(crew)];
}

/**
 * The agents a progress line says are at work: "Orangutan and Baboon are reviewing…",
 * "  [docs] Capuchin is working…", "Howler › Read src/a.ts". null for any other line.
 */
export function agentsIn(line: string): string[] | null {
  const m = /^\s*(?:\[[^\]]+\]\s*)?(\w+(?:(?:, | and )\w+)*) (?:is|are|runs|›) /.exec(line);
  const names = m?.[1]!.split(/, | and /);
  return names?.every((n) => AGENTS.includes(n)) ? names : null;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s);

/** `phases`: what each running node is doing now, e.g. "Capuchin is working". `width`: the panel's inner width. */
export function graphLines(graph: Graph, state: GraphState | null, now: number, frame: number, phases: Record<string, string> = {}, width = 48): GraphView {
  const status = (id: string): NodeStatus => state?.nodes[id]?.status ?? "pending";
  const boxRows = BOX_ROWS + (graph.crew ? 1 : 0);
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const ids = graph.nodes.map((n) => n.id);
  const edges = graph.nodes.flatMap((n) => n.dependsOn.filter((d) => byId.has(d)).map((d) => ({ src: d, dst: n.id })));

  // dagre ranks the boxes (top to bottom) and orders each rank to keep crossings few; a long edge
  // gets a point in each rank it passes, ordered with the boxes there.
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "TB", nodesep: NODE_SEP, ranksep: RANK_SEP });
  g.setDefaultEdgeLabel(() => ({}));
  for (const id of ids) g.setNode(id, { width: MAX_BOX_W, height: boxRows });
  for (const e of edges) g.setEdge(e.src, e.dst);
  dagre.layout(g);
  const rankYs = [...new Set(ids.map((id) => g.node(id).y))].sort((a, b) => a - b);
  type Item = { id: string; x: number } | { edge: number; x: number };
  const ranks: Item[][] = rankYs.map((y) => [
    ...ids.filter((id) => g.node(id).y === y).map((id) => ({ id, x: g.node(id).x })),
    ...edges.flatMap((e, edge) => (g.edge(e.src, e.dst).points ?? []).filter((p: Point) => p.y === y).map((p: Point) => ({ edge, x: p.x }))),
  ]);
  ranks.forEach((r) => r.sort((a, b) => a.x - b.x));
  // Boxes with the same inputs and outputs could swap without a crossing; keep them in plan order.
  const ties = (id: string) => `${[...byId.get(id)!.dependsOn].sort()}|${edges.filter((e) => e.src === id).map((e) => e.dst).sort()}`;
  for (const r of ranks) {
    const slots = new Map<string, number[]>();
    r.forEach((item, i) => "id" in item && slots.set(ties(item.id), [...(slots.get(ties(item.id)) ?? []), i]));
    for (const at of slots.values()) {
      const items = at.map((i) => r[i]!).sort((a, b) => ids.indexOf((a as { id: string }).id) - ids.indexOf((b as { id: string }).id));
      at.forEach((i, k) => (r[i] = items[k]!));
    }
  }

  // We place them ourselves: each rank centred in the panel, boxes one odd width (so edges leave from
  // the exact middle), the widest that lets every rank fit.
  const fits = ranks.map((r) => {
    const boxes = r.filter((i) => "id" in i).length;
    return Math.floor((width - (r.length - boxes) - (r.length - 1) * NODE_SEP) / boxes);
  });
  let boxW = Math.max(MIN_BOX_W, Math.min(MAX_BOX_W, ...fits));
  if (boxW % 2 === 0) boxW--;
  // shortcut: a rank wider than the panel is clipped on the right; scroll sideways if plans get that wide.
  const leftOf = new Map<string, number>();
  const tops = new Map<string, number>();
  const vias = edges.map(() => [] as { x: number; top: number }[]);
  ranks.forEach((r, k) => {
    const top = k * (boxRows + RANK_SEP);
    const span = r.reduce((n, i) => n + ("id" in i ? boxW : 1), 0) + (r.length - 1) * NODE_SEP;
    let x = Math.max(0, Math.floor((width - span) / 2));
    for (const i of r) {
      if ("id" in i) {
        leftOf.set(i.id, x);
        tops.set(i.id, top);
        x += boxW + NODE_SEP;
      } else {
        vias[i.edge]!.push({ x, top });
        x += 1 + NODE_SEP;
      }
    }
  });
  const W = Math.max(width, ...ids.map((id) => leftOf.get(id)! + boxW));
  const height = ranks.length * (boxRows + RANK_SEP) - RANK_SEP;
  const mid = (id: string) => leftOf.get(id)! + Math.floor(boxW / 2);

  // Who works on a running node: the agent its phase names (a fast-do step's goal is its phase).
  const agentOf = (id: string): string | undefined => {
    if (status(id) !== "running") return undefined;
    const phase = phases[id] ?? (graph.id === FAST_DO_ID ? byId.get(id)?.goal : undefined);
    return phase ? activeAgents({ [id]: phase })[0] : undefined;
  };
  // A running node's colours: its agent's gradient, dark and light ends; cyan while no agent is named.
  const tone = (id: string, light: boolean): string => {
    const agent = agentOf(id);
    return agent ? gradient(light ? 1 : 0, stopsOf(agent)) : light ? "cyanBright" : "cyan";
  };

  // Edge colour from the node it leads to: flowing into a running node, done, failed, or not started.
  const edgeColor = (target: string): string => {
    const st = status(target);
    return st === "running" ? (agentOf(target) ? `${FLOW}:${target}` : FLOW) : st === "passed" ? "green" : st === "failed" ? "red" : st === "blocked" || st === "cancelled" ? "yellow" : "gray";
  };

  const grid = <T,>(v: T) => Array.from({ length: height }, () => Array<T>(W).fill(v));
  const chars = grid(" ");
  const colors = grid<string | undefined>(undefined);
  const bold = grid(false);
  const bits = grid(0);
  const lineColor = grid("gray");
  const put = (r: number, c: number, text: string, color?: string, b = false) => {
    for (let i = 0; i < text.length && c + i < W; i++) {
      chars[r]![c + i] = text[i]!;
      colors[r]![c + i] = color;
      bold[r]![c + i] = b;
    }
  };
  const paint = (r: number, c: number, color: string) => {
    if (rankOf(color) > rankOf(lineColor[r]![c]!)) lineColor[r]![c] = color;
  };
  const hline = (r: number, from: number, to: number, color: string) => {
    const [a, b] = from < to ? [from, to] : [to, from];
    for (let c = a; c <= b; c++) {
      if (c > a) bits[r]![c]! |= LEFT;
      if (c < b) bits[r]![c]! |= RIGHT;
      paint(r, c, color);
    }
  };
  const vline = (c: number, from: number, to: number, color: string) => {
    for (let r = from; r <= to; r++) {
      if (r > from) bits[r]![c]! |= UP;
      if (r < to) bits[r]![c]! |= DOWN;
      paint(r, c, color);
    }
  };

  // Each edge runs down from the source's bottom, across in the gap above the next rank, and down
  // into the target's top; a long edge passes the ranks between where dagre left room for it.
  edges.forEach((e, i) => {
    const color = edgeColor(e.dst);
    let x = mid(e.src);
    let y = tops.get(e.src)! + boxRows - 1;
    for (const stop of [...vias[i]!.map((p) => ({ x: p.x, top: p.top, end: p.top + boxRows - 1 })), { x: mid(e.dst), top: tops.get(e.dst)!, end: tops.get(e.dst)! - 1 }]) {
      const across = Math.max(y + 1, stop.top - 2);
      vline(x, y, across, color);
      hline(across, x, stop.x, color);
      vline(stop.x, across, stop.end, color);
      x = stop.x;
      y = stop.end;
    }
    put(y, x, "▼", color.startsWith(FLOW) ? tone(e.dst, true) : color);
  });

  const label = (id: string) => `${status(id) === "running" ? SPINNER[frame % SPINNER.length] : MARK[status(id)]} ${id}`;
  const info = (id: string): string => {
    const s = state?.nodes[id];
    if (!s?.startedAt) return byId.get(id)?.kind === "explore" ? "explore · waiting" : "waiting";
    const took = duration(Date.parse(s.finishedAt ?? new Date(now).toISOString()) - Date.parse(s.startedAt));
    if (s.status === "running") return `${took} · ${phases[id] ? shortPhase(phases[id]) : "running"}`;
    return `${took}${s.costUsd ? ` · ${usd(s.costUsd)}` : ""}${s.reason ? ` · ${s.reason}` : ""}`;
  };

  const feeds = new Set(edges.map((e) => e.src));
  for (const id of ids) {
    const r = tops.get(id)!;
    const x = leftOf.get(id)!;
    const st = status(id);
    const running = st === "running";
    // The running box is heavy and breathes along its agent's gradient.
    const agent = agentOf(id);
    const worker = byId.get(id)?.kind === "explore" ? "Gibbon" : (agentFor(graph, id)?.name ?? "Capuchin");
    const pulse = Math.abs(((frame % 20) / 10) - 1); // 1 → 0 → 1 over 20 frames
    const border = !running ? STYLE[st] : agent ? gradient(pulse, stopsOf(agent)) : Math.floor(frame / 5) % 2 ? "cyanBright" : "cyan";
    const [tl, h, tr, v, bl, br, tee] = running ? ["┏", "━", "┓", "┃", "┗", "┛", "┳"] : ["╭", "─", "╮", "│", "╰", "╯", "┬"];
    put(r, x, tl + h.repeat(boxW - 2) + tr, border);
    for (const [dr, text, color, b] of [
      [1, label(id), running ? tone(id, true) : STYLE[st], running],
      [2, info(id), running && (phases[id] || agent) ? tone(id, true) : st === "failed" ? "red" : "gray", false],
      ...(graph.crew ? [[3, worker, st === "pending" ? "gray" : gradient(1, stopsOf(worker)), false] as const] : []),
    ] as const) {
      put(r + dr, x, v, border);
      put(r + dr, x + 2, clip(text, boxW - 4).padEnd(boxW - 4), color, b);
      put(r + dr, x + boxW - 1, v, border);
    }
    put(r + boxRows - 1, x, bl + h.repeat(boxW - 2) + br, border);
    if (feeds.has(id)) put(r + boxRows - 1, mid(id), tee, border); // where its edges leave
  }

  const lines = chars.map((row, r) => {
    const segs: Segment[] = [];
    row.forEach((ch, c) => {
      const line = bits[r]![c]! && ch === " ";
      const text = line ? JUNCTION[bits[r]![c]!]! : ch;
      let color = line ? lineColor[r]![c] : colors[r]![c];
      // The glint: every fourth cell along a flowing line, moving one cell per frame.
      if (color?.startsWith(FLOW)) {
        const target = color.slice(FLOW.length + 1);
        const glint = (((r + c - frame) % 4) + 4) % 4 === 0;
        color = target ? tone(target, glint) : glint ? "whiteBright" : "cyan";
      }
      const b = !line && bold[r]![c]!;
      const last = segs.at(-1);
      if (last && last.color === color && !!last.bold === b) last.text += text;
      else segs.push({ text, color, ...(b ? { bold: true } : {}) });
    });
    const end = segs.at(-1);
    if (end) end.text = end.text.trimEnd();
    return segs.filter((s) => s.text);
  });

  const order = [...ids].sort((a, b) => tops.get(a)! - tops.get(b)! || leftOf.get(a)! - leftOf.get(b)!);
  const focus = order.find((id) => status(id) === "running") ?? order.find((id) => status(id) === "failed") ?? order.find((id) => status(id) === "pending");
  return { lines, focusRow: focus ? tops.get(focus)! : 0 };
}

/** The grid as plain text, for tests. */
export const graphText = (lines: Segment[][]): string => lines.map((l) => l.map((s) => s.text).join("")).join("\n");

/** The id of the graph doSnapshot makes, so the view can title it. */
export const FAST_DO_ID = "fast-do";

export interface DoStep {
  /** A progress line of mandrill do, e.g. "Capuchin is working", "gate: npm test". */
  text: string;
  at: number;
}

/**
 * A fast-do change as a chain of its steps so far, for the graph view: Capuchin's work, each gate,
 * Macaque's repairs. The last step is running; a step a repair follows failed; the rest passed.
 */
export function doSnapshot(task: string, steps: DoStep[]): { graph: Graph; state: GraphState } {
  const seen = new Map<string, number>();
  const ids = steps.map((s) => {
    const name = shortPhase(s.text);
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    return n > 1 ? `${name} #${n}` : name;
  });
  const iso = (t: number) => new Date(t).toISOString();
  return {
    graph: {
      version: 1,
      id: FAST_DO_ID,
      goal: task,
      summary: "",
      createdAt: iso(steps[0]?.at ?? 0),
      model: "",
      costUsd: 0,
      nodes: ids.map((id, i) => ({ id, kind: "work", goal: steps[i]!.text, dependsOn: i ? [ids[i - 1]!] : [], writes: [], reads: [], gates: { commands: null, review: null } })),
      expansions: [],
    },
    state: {
      version: 1,
      graphId: FAST_DO_ID,
      branch: "",
      baseCommit: "",
      updatedAt: iso(steps.at(-1)?.at ?? 0),
      nodes: Object.fromEntries(
        ids.map((id, i) => {
          const next = steps[i + 1];
          const status = !next ? "running" : next.text.startsWith("Macaque") ? "failed" : "passed";
          return [id, { status, reason: null, runRecord: null, commit: null, costUsd: 0, startedAt: iso(steps[i]!.at), finishedAt: next ? iso(next.at) : null }];
        }),
      ),
    },
  };
}
