import dagre from "@dagrejs/dagre";
import type { Point } from "@dagrejs/dagre";
import { agentFor } from "../graph/crew.js";
import { MARK } from "../graph/render.js";
import { gradient } from "./banner.js";
import { type Graph, type GraphState, type NodeStatus } from "../graph/schema.js";
import { duration, usd } from "./data.js";
import { CARD, INK, INK_DIM, LINE, mix, RUN_COLOR, STATUS_COLOR } from "./theme.js";

/**
 * Draws a plan top to bottom: one row of cards per step of the run, so cards side by side can run at the
 * same time. dagre (the Sugiyama layout behind most graph tools) orders each row to keep crossings few; the
 * lines between two rows get tracks of their own, so two lines only touch where they really join.
 *
 * A card is a filled block tinted by its status, with a bar down its left side: name and time, then who works
 * on it (while it runs: what they do) and the cost. The layout loosens or tightens to the room there is.
 *
 * Live: the running card breathes in its agent's colours and the lines into it carry a moving glint.
 */

export interface Segment {
  text: string;
  color?: string;
  bg?: string;
  bold?: boolean;
}

export interface GraphView {
  lines: Segment[][];
  /** The row of the first running (else failed, else pending) card, to keep in view. */
  focusRow: number;
  /** Cards outside the panel on the left and right, when a row is wider than it. */
  hidden: number;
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

const NODE_SEP = 2; // columns between cards side by side
const MIN_CARD_W = 18;
const MAX_CARD_W = 38;
/** How roomy to draw: half-block padding inside the cards, extra rows between them. The first that fits is used. */
const DENSITY = [
  { pad: 1, gap: 1 },
  { pad: 1, gap: 0 },
  { pad: 0, gap: 0 },
];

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

export const AGENTS = ["Bonobo", "Mandrill", "Silverback", "Orangutan", "Baboon", "Gibbon", "Capuchin", "Macaque", "Howler", "Tarsier", "Chimp"];

/** Each agent's own gradient, from its animal's colours (RGB stops), wherever it is shown at work. */
export const AGENT_STOPS: Record<string, [number, number, number][]> = {
  Bonobo: [[120, 80, 200], [190, 170, 250]], // dusk in the forest it shares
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
  // From teal through blue to pink: green and red already say passed and failed.
  const hue = 175 + ([...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 0) % 160);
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

/** Where a line goes between two rows of cards: from a card (or a longer line passing through) to another. */
interface Hop {
  /** The card the line leaves; lines from one card share their track. */
  src: string;
  dst: string;
  from: number;
  to: number;
}
interface Net {
  hops: Hop[];
  track: number;
}

/**
 * The lines between two rows, as nets that each get a track (a row to run across on). Lines are one net when
 * joining them says nothing false: those of one card, or of several cards that all feed the same ones.
 */
function route(hops: Hop[]): { nets: Net[]; tracks: number } {
  const bySrc = new Map<string, Hop[]>();
  for (const h of hops) bySrc.set(h.src, [...(bySrc.get(h.src) ?? []), h]);
  const byTargets = new Map<string, Hop[]>();
  for (const hs of bySrc.values()) {
    const key = [...new Set(hs.map((h) => h.to))].sort((a, b) => a - b).join();
    byTargets.set(key, [...(byTargets.get(key) ?? []), ...hs]);
  }
  const nets = [...byTargets.values()].map((hs) => ({ hops: hs, track: 0 }));
  const bent = nets.filter((n) => n.hops.some((h) => h.from !== h.to));
  const span = (n: Net) => [Math.min(...n.hops.flatMap((h) => [h.from, h.to])), Math.max(...n.hops.flatMap((h) => [h.from, h.to]))] as const;
  // A line that comes down where another one goes down must turn off above it, or the two would lie on each other.
  const above = (a: Net, b: Net) => a !== b && a.hops.some((x) => b.hops.some((y) => x.from === y.to));
  const open = [...bent].sort((a, b) => span(a)[0] - span(b)[0]);
  const placed: Net[] = [];
  while (open.length) {
    const i = Math.max(0, open.findIndex((n) => !open.some((o) => above(o, n)))); // a circle: any order leaves one overlap
    const [net] = open.splice(i, 1);
    const [lo, hi] = span(net!);
    const taken = (t: number) => placed.some((p) => (p.track === t && span(p)[0] <= hi + 1 && span(p)[1] >= lo - 1) || (above(p, net!) && p.track >= t));
    while (taken(net!.track)) net!.track++;
    placed.push(net!);
  }
  return { nets, tracks: Math.max(0, ...bent.map((n) => n.track + 1)) };
}

/** The steps of a run: each node one row below the last of what it waits for. */
function depths(graph: Graph): Map<string, number> {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const depth = new Map<string, number>();
  const of = (id: string): number => {
    const known = depth.get(id);
    if (known !== undefined) return known;
    depth.set(id, 0); // validated plans hold no cycle; an odd file must not hang the screen
    const d = Math.max(-1, ...byId.get(id)!.dependsOn.filter((x) => byId.has(x)).map(of)) + 1;
    depth.set(id, d);
    return d;
  };
  for (const n of graph.nodes) of(n.id);
  return depth;
}

/**
 * `phases`: what each running node is doing now, e.g. "Capuchin is working". `width` and `room`: the panel's
 * columns and rows; a graph that needs more rows than `room` is drawn at its tightest, for the caller to scroll.
 */
export function graphLines(graph: Graph, state: GraphState | null, now: number, frame: number, phases: Record<string, string> = {}, width = 48, room = Infinity): GraphView {
  const status = (id: string): NodeStatus => state?.nodes[id]?.status ?? "pending";
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const ids = graph.nodes.map((n) => n.id);
  const edges = graph.nodes.flatMap((n) => n.dependsOn.filter((d) => byId.has(d)).map((d) => ({ src: d, dst: n.id })));
  const steps = graph.id === FAST_DO_ID; // a fast-do step's name says who does what; one row is enough
  const bodyRows = steps ? 1 : 2;

  // dagre orders each row; minlen holds a card in the row of its step. A long edge gets a point in each
  // row it passes, ordered with the cards there.
  const depth = depths(graph);
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "TB", nodesep: NODE_SEP, ranksep: 3 });
  for (const id of ids) g.setNode(id, { width: MAX_CARD_W, height: 4 });
  for (const e of edges) g.setEdge(e.src, e.dst, { minlen: depth.get(e.dst)! - depth.get(e.src)! });
  dagre.layout(g);
  const rankYs = [...new Set(ids.map((id) => g.node(id).y))].sort((a, b) => a - b);
  type Item = { id: string; x: number } | { edge: number; x: number };
  const ranks: Item[][] = rankYs.map((y) => [
    ...ids.filter((id) => g.node(id).y === y).map((id) => ({ id, x: g.node(id).x })),
    ...edges.flatMap((e, edge) => (g.edge(e.src, e.dst).points ?? []).filter((p: Point) => p.y === y).map((p: Point) => ({ edge, x: p.x }))),
  ]);
  ranks.forEach((r) => r.sort((a, b) => a.x - b.x));
  // Cards with the same inputs and outputs could swap without a crossing; keep them in plan order.
  const ties = (id: string) => `${[...byId.get(id)!.dependsOn].sort()}|${edges.filter((e) => e.src === id).map((e) => e.dst).sort()}`;
  for (const r of ranks) {
    const slots = new Map<string, number[]>();
    r.forEach((item, i) => "id" in item && slots.set(ties(item.id), [...(slots.get(ties(item.id)) ?? []), i]));
    for (const at of slots.values()) {
      const items = at.map((i) => r[i]!).sort((a, b) => ids.indexOf((a as { id: string }).id) - ids.indexOf((b as { id: string }).id));
      at.forEach((i, k) => (r[i] = items[k]!));
    }
  }

  // Columns: each row centred, cards one odd width (so lines leave from the exact middle), the widest that
  // lets every row fit.
  const fits = ranks.map((r) => {
    const cards = r.filter((i) => "id" in i).length;
    return Math.floor((width - (r.length - cards) - (r.length - 1) * NODE_SEP) / cards);
  });
  let cardW = Math.max(MIN_CARD_W, Math.min(MAX_CARD_W, ...fits));
  if (cardW % 2 === 0) cardW--;
  const spans = ranks.map((r) => r.reduce((n, i) => n + ("id" in i ? cardW : 1), 0) + (r.length - 1) * NODE_SEP);
  const W = Math.max(width, ...spans);
  const leftOf = new Map<string, number>();
  const vias = edges.map(() => new Map<number, number>()); // the column each long edge has in the rows it passes
  ranks.forEach((r, k) => {
    let x = Math.floor((W - spans[k]!) / 2);
    for (const i of r) {
      if ("id" in i) {
        leftOf.set(i.id, x);
        x += cardW + NODE_SEP;
      } else {
        vias[i.edge]!.set(k, x);
        x += 1 + NODE_SEP;
      }
    }
  });
  const mid = (id: string) => leftOf.get(id)! + Math.floor(cardW / 2);
  const rankOf = new Map(ranks.flatMap((r, k) => r.flatMap((i) => ("id" in i ? [[i.id, k] as const] : []))));

  const hops = (k: number): Hop[] =>
    edges.flatMap((e, i) => {
      const [a, b] = [rankOf.get(e.src)!, rankOf.get(e.dst)!];
      if (a > k || b <= k) return [];
      return [{ ...e, from: a === k ? mid(e.src) : vias[i]!.get(k)!, to: b === k + 1 ? mid(e.dst) : vias[i]!.get(k + 1)! }];
    });
  // Slide each row a little, where that makes a line into it run straight instead of jogging a few columns.
  ranks.slice(1).forEach((r, k) => {
    const into = hops(k);
    const left = Math.floor((W - spans[k + 1]!) / 2);
    const straight = (by: number) => into.filter((h) => h.from === h.to + by).length;
    const by = [0, ...into.map((h) => h.from - h.to)]
      .filter((d) => Math.abs(d) <= cardW / 2 && left + d >= 0 && left + d + spans[k + 1]! <= W)
      .reduce((best, d) => (straight(d) > straight(best) || (straight(d) === straight(best) && Math.abs(d) < Math.abs(best)) ? d : best), 0);
    for (const i of r) {
      if ("id" in i) leftOf.set(i.id, leftOf.get(i.id)! + by);
      else vias[i.edge]!.set(k + 1, vias[i.edge]!.get(k + 1)! + by);
    }
  });
  const gaps = ranks.slice(1).map((_, k) => route(hops(k)));

  // Rows: the roomiest density that fits.
  const place = ({ pad, gap }: (typeof DENSITY)[number]) => {
    const cardRows = bodyRows + 2 * pad;
    const tops = [0];
    for (const { tracks } of gaps) tops.push(tops.at(-1)! + cardRows + tracks + 1 + gap);
    return { pad, cardRows, tops, height: tops.at(-1)! + cardRows };
  };
  const { pad, cardRows, tops, height } = DENSITY.map(place).find((d) => d.height <= room) ?? place(DENSITY.at(-1)!);
  const topOf = (id: string) => tops[rankOf.get(id)!]!;

  // Who works on a running node: the agent its phase names (a fast-do step's goal is its phase).
  const agentOf = (id: string): string | undefined => {
    if (status(id) !== "running") return undefined;
    const phase = phases[id] ?? (steps ? byId.get(id)?.goal : undefined);
    return phase ? activeAgents({ [id]: phase })[0] : undefined;
  };
  // A running node's colours: its agent's gradient, dark and light ends.
  const tone = (id: string, t: number): string => {
    const agent = agentOf(id);
    return agent ? gradient(t, stopsOf(agent)) : mix(RUN_COLOR, "#a9d1ff", t);
  };

  interface Cell {
    ch: string;
    color?: string;
    bg?: string;
    bold?: boolean;
  }
  const cells: Cell[][] = Array.from({ length: height }, () => Array.from({ length: W }, () => ({ ch: " " })));
  const put = (r: number, c: number, text: string, style: Omit<Cell, "ch">) => {
    [...text].forEach((ch, i) => (cells[r]![c + i] = { ch, ...style }));
  };

  // Lines: per cell, what each net draws there. Where two nets only cross, the one going down passes over.
  const wires = new Map<number, Map<Net, { bits: number; dst: string }>>();
  const RANK: Record<NodeStatus, number> = { pending: 0, blocked: 1, cancelled: 1, passed: 2, failed: 3, running: 4 };
  const wire = (r: number, c: number, net: Net, bits: number, dst: string) => {
    const at = r * W + c;
    const here = wires.get(at) ?? wires.set(at, new Map()).get(at)!;
    const old = here.get(net);
    // A stretch shared by several lines shows the most telling one.
    here.set(net, { bits: (old?.bits ?? 0) | bits, dst: old && RANK[status(old.dst)] >= RANK[status(dst)] ? old.dst : dst });
  };
  const down = (c: number, from: number, to: number, net: Net, dst: string) => {
    for (let r = from; r <= to; r++) wire(r, c, net, UP | DOWN, dst);
  };
  gaps.forEach(({ nets, tracks }, k) => {
    const start = tops[k]! + cardRows;
    const end = tops[k + 1]! - 1; // the arrowheads' row
    const lift = end - start - tracks; // spare rows go above the tracks
    for (const net of nets) {
      const across = start + lift + net.track;
      for (const h of net.hops) {
        if (h.from === h.to) down(h.from, start, end, net, h.dst);
        else {
          down(h.from, start, across - 1, net, h.dst);
          wire(across, h.from, net, UP | (h.to > h.from ? RIGHT : LEFT), h.dst);
          for (let c = Math.min(h.from, h.to) + 1; c < Math.max(h.from, h.to); c++) wire(across, c, net, LEFT | RIGHT, h.dst);
          wire(across, h.to, net, DOWN | (h.to > h.from ? LEFT : RIGHT), h.dst);
          down(h.to, across + 1, end, net, h.dst);
        }
        // Past the cards of the next row, when that is not where it ends.
        if (rankOf.get(h.dst)! > k + 1) down(h.to, end + 1, end + cardRows, net, h.dst);
      }
    }
  });
  for (const [at, here] of wires) {
    const [r, c] = [Math.floor(at / W), at % W];
    const all = [...here.values()];
    const vertical = all.find((w) => !(w.bits & (LEFT | RIGHT)));
    const crossing = all.length > 1 && vertical && all.every((w) => w === vertical || !(w.bits & (UP | DOWN)));
    const top = crossing ? vertical : all.reduce((a, b) => (RANK[status(b.dst)] > RANK[status(a.dst)] ? b : a));
    const bits = crossing ? vertical.bits : all.reduce((n, w) => n | w.bits, 0);
    // The glint: every sixth cell along a line into a running node, moving one cell per frame.
    const glint = (((r + c - frame) % 6) + 6) % 6 === 0;
    cells[r]![c] = { ch: JUNCTION[bits]!, color: status(top.dst) === "running" ? tone(top.dst, glint ? 1 : 0.25) : LINE[status(top.dst)] };
  }
  for (const id of new Set(edges.map((e) => e.dst))) {
    put(topOf(id) - 1, mid(id), "▼", { color: status(id) === "running" ? tone(id, 1) : LINE[status(id)] });
  }

  for (const id of ids) {
    const [r, x, st] = [topOf(id), leftOf.get(id)!, status(id)];
    const running = st === "running";
    const node = byId.get(id)!;
    const s = state?.nodes[id];
    const pulse = Math.abs(((frame % 20) / 10) - 1); // 1 → 0 → 1 over 20 frames
    const bar = running ? tone(id, pulse) : STATUS_COLOR[st];
    const bg = running ? mix(CARD.running, RUN_COLOR, 0.08 + 0.12 * pulse) : CARD[st];
    const worker = node.kind === "explore" ? "Gibbon" : (agentFor(graph, id)?.name ?? "Capuchin");
    const phase = phases[id] ? shortPhase(phases[id]) : undefined;
    const took = s?.startedAt ? duration(Date.parse(s.finishedAt ?? new Date(now).toISOString()) - Date.parse(s.startedAt)) : "";
    const mark = running ? SPINNER[frame % SPINNER.length]! : MARK[st];
    // A row: a mark, text on the left cut to the room beside what stands on the right.
    const row = (dr: number, lead: string, left: string, leftStyle: Omit<Cell, "ch">, right: string) => {
      const inner = cardW - 5; // the bar, a space, the mark and a space before; a space after
      // Names matter more than numbers: what stands on the right gives way when only then the left fits.
      if (right && left.length <= inner && left.length > inner - right.length - 1) right = "";
      const roomLeft = inner - (right ? right.length + 1 : 0);
      put(r + pad + dr, x, "▐", { color: bar });
      put(r + pad + dr, x + 1, " ".repeat(cardW - 1), { bg });
      put(r + pad + dr, x + 2, lead, { color: bar, bg, bold: true });
      put(r + pad + dr, x + 4, clip(left, roomLeft), { bg, ...leftStyle });
      if (right) put(r + pad + dr, x + cardW - 1 - right.length, right, { color: INK_DIM, bg });
    };
    row(0, mark, id, { color: st === "pending" ? INK_DIM : INK, bold: st !== "pending" }, took);
    if (!steps) {
      const about = running && phase ? phase : (st === "failed" || st === "blocked") && s?.reason ? s.reason : node.kind === "explore" && st === "pending" ? "Gibbon explores" : worker;
      const color = running ? tone(id, 1) : st === "failed" ? "#ffa198" : st === "passed" ? mix(gradient(1, stopsOf(worker)), bg, 0.35) : INK_DIM;
      row(1, " ", about, { color }, s?.costUsd ? usd(s.costUsd) : "");
    }
    if (pad) {
      // Half blocks round the card off with half a row of its own colour above and below.
      put(r, x, `▗${"▄".repeat(cardW - 1)}`, { color: bg });
      put(r + cardRows - 1, x, `▝${"▀".repeat(cardW - 1)}`, { color: bg });
      cells[r]![x]!.color = bar;
      cells[r + cardRows - 1]![x]!.color = bar;
    }
  }

  const order = [...ids].sort((a, b) => topOf(a) - topOf(b) || leftOf.get(a)! - leftOf.get(b)!);
  const focus = order.find((id) => status(id) === "running") ?? order.find((id) => status(id) === "failed") ?? order.find((id) => status(id) === "pending");
  // A row wider than the panel: show the part around the card in focus.
  const cut = Math.max(0, Math.min(W - width, (focus ? mid(focus) : Math.floor(W / 2)) - Math.floor(width / 2)));
  const hidden = ids.filter((id) => leftOf.get(id)! < cut || leftOf.get(id)! + cardW > cut + width).length;

  const lines = cells.map((row) => {
    const segs: Segment[] = [];
    for (const { ch, color, bg, bold } of row.slice(cut, cut + width)) {
      const last = segs.at(-1);
      if (last && last.bg === bg && !!last.bold === !!bold && (last.color === color || (ch === " " && !last.bold))) last.text += ch;
      else segs.push({ text: ch, color, ...(bg ? { bg } : {}), ...(bold ? { bold } : {}) });
    }
    const end = segs.at(-1);
    if (end && !end.bg) end.text = end.text.trimEnd();
    return segs.filter((s) => s.text);
  });
  return { lines, focusRow: focus ? topOf(focus) : 0, hidden };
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
