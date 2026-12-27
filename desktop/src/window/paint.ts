import type { Pose } from "./pose.js";

/**
 * The mandrill as a portrait: fur painted hair by hair, once, onto layers, which a pose then moves against each other.
 * The muzzle lies nearest and moves most, so a turn of the head has depth. Lengths are in units of BOX.
 */

/** Wide enough for the arm; the head is in its middle. */
export const BOX = { x: -24, width: 288, height: 232 };
export const HEAD = { x: 120, y: 104 };

export type Rgb = readonly [number, number, number];
export type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
export interface Point {
  x: number;
  y: number;
}

export const mix = (a: number, b: number, share: number) => a + (b - a) * share;
export const clamp = (v: number, low = 0, high = 1) => Math.min(high, Math.max(low, v));
export const smooth = (low: number, high: number, v: number) => {
  const t = clamp((v - low) / (high - low));
  return t * t * (3 - 2 * t);
};
export const blend = (a: Rgb, b: Rgb, share: number): Rgb => [mix(a[0], b[0], share), mix(a[1], b[1], share), mix(a[2], b[2], share)];
export const css = (c: Rgb, light = 1, alpha = 1) => `rgb(${c.map((v) => Math.round(clamp(v * light, 0, 255))).join(" ")} / ${alpha})`;

/** The same hairs every time. */
export function dice(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One hair, wide at its root and pointed at its tip. */
export function hair(c: Ctx, at: Point, angle: number, length: number, bend: number, width: number, colour: string): void {
  const tip = { x: at.x + Math.cos(angle + bend) * length, y: at.y + Math.sin(angle + bend) * length };
  const mid = { x: at.x + Math.cos(angle) * length * 0.55, y: at.y + Math.sin(angle) * length * 0.55 };
  const across = { x: (-Math.sin(angle) * width) / 2, y: (Math.cos(angle) * width) / 2 };
  c.fillStyle = colour;
  c.beginPath();
  c.moveTo(at.x + across.x, at.y + across.y);
  c.quadraticCurveTo(mid.x + across.x * 0.8, mid.y + across.y * 0.8, tip.x, tip.y);
  c.quadraticCurveTo(mid.x - across.x * 0.8, mid.y - across.y * 0.8, at.x - across.x, at.y - across.y);
  c.fill();
}

const OLIVE: Rgb = [92, 78, 52];
const UMBER: Rgb = [48, 39, 30];
const TAWNY: Rgb = [158, 104, 46];
const GOLD: Rgb = [214, 142, 48];
const STRAW: Rgb = [238, 196, 122];
const CREAM: Rgb = [226, 214, 192];
const SLATE: Rgb = [84, 79, 74];

/** How far the fur's roots reach from the head's middle, by the angle from straight up (0) to straight down (PI). */
const REACH: [number, number][] = [[0, 72], [0.5, 66], [1, 61], [1.5, 66], [1.95, 72], [2.35, 72], [2.75, 74], [Math.PI, 80]];
function reach(from: number): number {
  const i = Math.max(1, REACH.findIndex(([a]) => a >= from));
  const [a, b] = [REACH[i - 1]!, REACH[i]!];
  return mix(a[1], b[1], smooth(a[0], b[0], from));
}

function headFur(c: Ctx): void {
  const roll = dice(7);
  const hairs = 6800;
  // Dark under it all, so no ground shows between hairs.
  c.fillStyle = "#33281c";
  c.beginPath();
  for (let i = 0; i <= 60; i++) {
    const a = (i / 60) * 2 * Math.PI;
    const r = reach(a > Math.PI ? 2 * Math.PI - a : a) * 0.95;
    c.lineTo(HEAD.x + Math.sin(a) * r, HEAD.y - Math.cos(a) * r);
  }
  c.fill();
  for (let i = 0; i < hairs; i++) {
    // From the outside in, so that each row lies over the roots of the next.
    const deep = i / hairs;
    const out = mix(0.98, 0.42, deep) + (roll() - 0.5) * 0.08;
    const side = roll() < 0.5 ? -1 : 1;
    const from = roll() * Math.PI; // angle from straight up
    const r = reach(from) * out;
    const at = { x: HEAD.x + side * Math.sin(from) * r, y: HEAD.y - Math.cos(from) * r };
    // Up over the crown, back along the cheeks, down into the beard.
    const lean = from < 1 ? mix(0, 0.12, from) : mix(0.12, 0.42, smooth(1, 2, from)) * (1 - smooth(2.4, Math.PI, from));
    const angle = -Math.PI / 2 + side * (from + lean + (roll() - 0.5) * 0.3);
    const crown = 1 - smooth(0.7, 1.35, from);
    const beard = smooth(2.1, 2.75, from);
    let colour = blend(TAWNY, GOLD, clamp(beard * 0.8 + smooth(1.3, 2.2, from) * 0.5));
    colour = blend(colour, OLIVE, crown * 0.85);
    colour = blend(colour, STRAW, beard * smooth(0.95, 0.5, out) * 0.65);
    colour = blend(colour, CREAM, (1 - smooth(0.6, 0.72, out)) * smooth(1.45, 1.75, from) * (1 - smooth(2.1, 2.4, from)) * 0.8);
    colour = blend(colour, UMBER, roll() < 0.24 ? 0.65 : 0.05);
    // Light from the upper left, and shade where the fur meets the face.
    const light = 1 - 0.2 * side * Math.sin(from) + 0.14 * Math.cos(from);
    const shade = mix(0.62, 1.05, smooth(0.42, 0.62, out));
    const long = mix(13, 24, beard) * (0.65 + roll() * 0.7);
    hair(c, at, angle, long, side * (0.1 + roll() * 0.3) * (1 - beard), 1.15 + roll() * 1.1, css(colour, light * shade * (0.72 + roll() * 0.5)));
  }
}

function ears(c: Ctx): void {
  for (const side of [-1, 1]) {
    c.save();
    c.translate(HEAD.x + side * 61, 86);
    c.rotate(side * 0.2);
    const g = c.createRadialGradient(0, 2, 2, 0, 0, 15);
    g.addColorStop(0, "#4b332c");
    g.addColorStop(0.6, "#8a6a5c");
    g.addColorStop(1, "#4d3b33");
    c.fillStyle = g;
    c.beginPath();
    c.ellipse(0, 0, 10, 14, 0, 0, 2 * Math.PI);
    c.fill();
    c.restore();
  }
}

export const mirror = (c: Ctx, draw: (side: -1 | 1) => void) => {
  for (const side of [-1, 1] as const) {
    c.save();
    c.translate(HEAD.x, 0);
    c.scale(side, 1);
    draw(side);
    c.restore();
  }
};
export const soft = (c: Ctx, blur: number, scale: number, draw: () => void) => {
  c.save();
  c.filter = `blur(${blur * scale}px)`;
  draw();
  c.restore();
};
export const path = (d: string) => new Path2D(d);

/** Bare skin has pores; without them it looks like plastic. Painted only over what is there. */
export function pores(c: Ctx, seed: number, box: [number, number, number, number], count: number): void {
  const roll = dice(seed);
  c.save();
  c.globalCompositeOperation = "source-atop";
  for (let i = 0; i < count; i++) {
    c.fillStyle = roll() < 0.5 ? `rgb(0 0 0 / ${0.05 + roll() * 0.12})` : `rgb(255 235 220 / ${0.03 + roll() * 0.08})`;
    c.beginPath();
    c.arc(box[0] + roll() * box[2], box[1] + roll() * box[3], 0.25 + roll() * 0.5, 0, 2 * Math.PI);
    c.fill();
  }
  c.restore();
}

const FACE = "M120,66 C104,58 84,64 80,78 C77,90 85,100 87,112 C88,132 90,150 100,164 C108,174 132,174 140,164 C150,150 152,132 153,112 C155,100 163,90 160,78 C156,64 136,58 120,66 Z";

/** The dark skin around the eyes and the brow over them. */
function face(c: Ctx, scale: number): void {
  soft(c, 1.6, scale, () => {
    c.fillStyle = "#2b2422";
    c.fill(path(FACE));
  });
  mirror(c, () => {
    soft(c, 2.4, scale, () => {
      c.strokeStyle = "#6b5a50"; // light on the brow
      c.lineWidth = 4.5;
      c.lineCap = "round";
      c.stroke(path("M5,72 C12,65 25,65 34,74"));
      c.fillStyle = "#0e0b0b"; // the eye lies deep under it
      c.beginPath();
      c.ellipse(18.5, 83, 12, 7, 0.08, 0, 2 * Math.PI);
      c.fill();
    });
    soft(c, 1.1, scale, () => {
      c.strokeStyle = "rgb(122 102 90 / .55)"; // the fold under it
      c.lineWidth = 1.3;
      c.stroke(path("M10,92 C16,96 26,95 31,89"));
    });
  });
  pores(c, 3, [78, 60, 84, 60], 900);
  // Short hairs of the brow, over the skin's edge.
  const roll = dice(11);
  for (let i = 0; i < 620; i++) {
    const x = (roll() * 2 - 1) * 41;
    const y = 70 - 7 * Math.sin((Math.abs(x) / 41) * Math.PI) + Math.abs(x) * 0.12 - roll() * 9;
    hair(c, { x: HEAD.x + x, y }, -Math.PI / 2 + x * 0.018 + (roll() - 0.5) * 0.5, 6 + roll() * 6, x * 0.004, 1 + roll() * 0.6, css(blend(UMBER, OLIVE, roll()), 0.7 + roll() * 0.5));
  }
}

const SWELLING = "M7,93 C12,90 24,95 28,106 C31,120 29,138 22,149 C17,155 11,150 10,142 C8,128 7,110 7,93 Z";
const BRIDGE = "M115.5,76 C117,73 123,73 124.5,76 C126,96 127,116 129,130 C136,133 141,141 139,150 C137,158 128,160 120,160 C112,160 103,158 101,150 C99,141 104,133 111,130 C113,116 114,96 115.5,76 Z";

/** The long muzzle: ridged blue swellings, the red bridge and nose between them, the mouth's surround. */
function muzzle(c: Ctx, scale: number): void {
  soft(c, 2, scale, () => {
    c.fillStyle = "#30272a";
    c.beginPath();
    c.ellipse(120, 160, 25, 16, 0, 0, 2 * Math.PI);
    c.fill();
    c.fillStyle = "rgb(140 112 110 / .5)";
    c.beginPath();
    c.ellipse(118, 173, 12, 3, 0, 0, 2 * Math.PI);
    c.fill();
  });
  mirror(c, (side) => {
    const shape = path(SWELLING);
    const lit = side < 0 ? 1 : 0.84;
    soft(c, 0.5, scale, () => {
      const g = c.createLinearGradient(6, 0, 31, 0);
      g.addColorStop(0, css([52, 84, 138], lit));
      g.addColorStop(0.5, css([96, 141, 196], lit));
      g.addColorStop(1, css([38, 58, 100], lit));
      c.fillStyle = g;
      c.fill(shape);
    });
    c.save();
    c.clip(shape);
    // Ridges along the muzzle, each a groove with light on its edge.
    for (let i = 0; i < 6; i++) {
      const x = 9.5 + i * 3.5;
      const ridge = (dx: number) => path(`M${x * 0.72 + 2 + dx},${90 + i * 1.6} C${x + 3.4 + dx},${106 + i} ${x + 3 + dx},${130 - i} ${x * 0.7 + 4.4 + dx},${152 - i * 2.2}`);
      soft(c, 0.45, scale, () => {
        c.lineWidth = 1.35;
        c.strokeStyle = css([24, 42, 84], lit, 0.85);
        c.stroke(ridge(0));
        c.lineWidth = 1;
        c.strokeStyle = css([166, 198, 230], lit, 0.62);
        c.stroke(ridge(-1.35));
      });
    }
    soft(c, 3, scale, () => {
      c.fillStyle = "rgb(12 16 34 / .55)"; // turns away below
      c.beginPath();
      c.ellipse(20, 153, 16, 9, -0.3, 0, 2 * Math.PI);
      c.fill();
    });
    c.restore();
  });
  soft(c, 0.7, scale, () => {
    const g = c.createLinearGradient(102, 0, 139, 0);
    g.addColorStop(0, "#5f1419");
    g.addColorStop(0.42, "#b93433");
    g.addColorStop(0.55, "#a82a2c");
    g.addColorStop(1, "#4d0f15");
    c.fillStyle = g;
    c.fill(path(BRIDGE));
  });
  c.save();
  c.clip(path(BRIDGE));
  soft(c, 1.8, scale, () => {
    c.fillStyle = "rgb(40 6 12 / .6)"; // between the eyes, and under the nose
    c.fillRect(110, 70, 20, 14);
    c.fillRect(98, 155, 44, 8);
    c.strokeStyle = "rgb(236 128 112 / .75)";
    c.lineWidth = 2.2;
    c.stroke(path("M118.6,92 C118.4,108 118,122 117,132"));
    c.fillStyle = "rgb(240 140 124 / .5)";
    c.beginPath();
    c.ellipse(115, 138.5, 7, 3, -0.15, 0, 2 * Math.PI);
    c.fill();
  });
  c.restore();
  mirror(c, () => {
    soft(c, 0.7, scale, () => {
      c.fillStyle = "#1c0508";
      c.fill(path("M4,148 C5,143 12,141 14.5,145 C16,149 12,152.5 9,152 C6,151.5 3.6,151 4,148 Z"));
    });
    soft(c, 0.6, scale, () => {
      c.strokeStyle = "rgb(228 128 114 / .5)";
      c.lineWidth = 1;
      c.stroke(path("M4.5,143.5 C8,139.5 14,139.5 16.5,144"));
    });
  });
  pores(c, 5, [88, 72, 64, 104], 1500);
}

/** Beard over the chin, in front of the muzzle's lower edge. */
function beard(c: Ctx): void {
  const roll = dice(23);
  for (let i = 0; i < 900; i++) {
    const deep = i / 900;
    const x = (roll() * 2 - 1) * mix(36, 22, deep);
    const y = mix(190, 173.5, deep) - Math.pow(Math.abs(x) / 30, 2) * 12 + roll() * 3;
    const colour = blend(blend(GOLD, STRAW, roll() * 0.9), UMBER, roll() < 0.18 ? 0.5 : 0);
    hair(c, { x: HEAD.x + x, y }, Math.PI / 2 - x * 0.012 + (roll() - 0.5) * 0.35, 13 + roll() * 13, -x * 0.006, 1 + roll() * 0.9, css(colour, (0.68 + roll() * 0.42) * (x < 0 ? 1.05 : 0.88)));
  }
}

function body(c: Ctx): void {
  const roll = dice(31);
  c.fillStyle = "#2b2621";
  c.fill(path("M84,160 L156,160 C186,176 206,204 212,240 L28,240 C34,204 54,176 84,160 Z"));
  for (let i = 0; i < 4200; i++) {
    // From the bottom up: hair above lies over what is below.
    const deep = i / 4200;
    const y = mix(244, 158, deep) + (roll() - 0.5) * 8;
    const half = mix(46, 97, Math.sqrt(clamp((y - 156) / 78)));
    const x = (roll() * 2 - 1) * half;
    const edge = Math.abs(x) / half;
    const chest = 1 - smooth(16, 40, Math.abs(x));
    const colour = blend(blend(blend(OLIVE, SLATE, 0.6), UMBER, roll() * 0.5), CREAM, chest * 0.5);
    const light = (x < 0 ? 1.08 : 0.86) * mix(0.95, 1.5, smooth(0.5, 1, edge));
    hair(c, { x: HEAD.x + x, y }, Math.PI / 2 - (x / half) * mix(0.75, 0.2, edge * 0.5) + (roll() - 0.5) * 0.35, 13 + roll() * 11, (roll() - 0.5) * 0.3, 1.2 + roll(), css(colour, light * (0.62 + roll() * 0.55)));
  }
  // The head's shadow on the chest.
  c.save();
  c.globalCompositeOperation = "source-atop";
  const g = c.createRadialGradient(120, 160, 20, 120, 165, 66);
  g.addColorStop(0, "rgb(10 8 8 / .75)");
  g.addColorStop(1, "rgb(10 8 8 / 0)");
  c.fillStyle = g;
  c.fillRect(BOX.x, 100, BOX.width, 132);
  c.restore();
}

/** The forearm and hand as they are at the head; the fingers go into the fur. */
function arm(c: Ctx, scale: number): void {
  const roll = dice(41);
  const along = (t: number): Point => ({ x: mix(mix(198, 242, t), mix(242, 193, t), t), y: mix(mix(272, 158, t), mix(158, 72, t), t) });
  const limb = path("M198,272 Q242,158 193,72");
  c.lineCap = "round";
  soft(c, 1.5, scale, () => {
    c.strokeStyle = "#2a231d";
    c.lineWidth = 17;
    c.stroke(limb);
  });
  // Fingers bent at the knuckle, seen from the back of the hand, the nearest last.
  const fingers: [Point, Point, Point][] = [
    [{ x: 187, y: 62 }, { x: 176, y: 51 }, { x: 160, y: 55 }],
    [{ x: 184, y: 67 }, { x: 171, y: 58 }, { x: 156, y: 64 }],
    [{ x: 183, y: 73 }, { x: 169, y: 67 }, { x: 155, y: 74 }],
    [{ x: 185, y: 79 }, { x: 172, y: 76 }, { x: 159, y: 84 }],
  ];
  const strokes = [[9.4, "#120e0e", 0, 0, 0.7], [7.6, "#3a302c", 0, 0, 0.6], [3.2, "#5d4e46", -0.7, -1.2, 1.1]] as const;
  for (const [a, b, z] of fingers) {
    const line = path(`M${a.x},${a.y} Q${b.x},${b.y} ${z.x},${z.y}`);
    for (const [w, colour, dx, dy, blur] of strokes) {
      soft(c, blur, scale, () => {
        c.translate(dx, dy);
        c.lineWidth = w;
        c.strokeStyle = colour;
        c.stroke(line);
      });
    }
  }
  // The back of the hand, with the light on its knuckles.
  soft(c, 1, scale, () => {
    c.fillStyle = "#332a26";
    c.beginPath();
    c.ellipse(190, 72, 11, 14, -0.5, 0, 2 * Math.PI);
    c.fill();
    c.fillStyle = "rgb(128 108 96 / .5)";
    for (const [k] of fingers) {
      c.beginPath();
      c.ellipse(k.x - 2, k.y - 1, 2.6, 1.8, 0, 0, 2 * Math.PI);
      c.fill();
    }
  });
  pores(c, 43, [150, 45, 55, 50], 500);
  for (let i = 0; i < 3600; i++) {
    // From the elbow up to the knuckles, each row over the one before; the hair points back to the elbow.
    const t = i / 3600;
    const at = along(t);
    const way = Math.atan2(along(t + 0.01).y - along(t - 0.01).y, along(t + 0.01).x - along(t - 0.01).x);
    const wide = mix(17, 9, smooth(0.25, 0.85, t));
    const off = (roll() * 2 - 1) * wide;
    const colour = blend(blend(OLIVE, SLATE, 0.45), UMBER, roll() * 0.55);
    const round = 0.72 + 0.5 * smooth(wide, -wide, off);
    const long = mix(17, 8, smooth(0.7, 1, t)) * (0.6 + roll() * 0.6);
    hair(c, { x: at.x - Math.sin(way) * off, y: at.y + Math.cos(way) * off }, way + Math.PI - (off / wide) * 0.4 + (roll() - 0.5) * 0.3, long, 0, 1.1 + roll(), css(colour, round * (0.62 + roll() * 0.55)));
  }
}

/** A lock of the head's fur that falls over the fingertips. */
function lock(c: Ctx): void {
  const roll = dice(53);
  for (let i = 0; i < 260; i++) {
    const y = 50 + roll() * 40;
    const x = 150 + roll() * 9 + (y - 50) * 0.04;
    hair(c, { x, y }, -0.75 + (y - 50) * 0.022 + (roll() - 0.5) * 0.4, 9 + roll() * 9, 0.2, 1.1 + roll() * 0.8, css(blend(blend(OLIVE, TAWNY, smooth(50, 85, y)), UMBER, roll() * 0.5), 0.6 + roll() * 0.5));
  }
}

/** Layers go on below the picture, for when they are turned or raised. */
const BELOW = 34;

type Layer = "body" | "fur" | "face" | "muzzle" | "beard" | "arm" | "lock";
export type Layers = Record<Layer, ImageBitmap> & { scale: number };

/** Paints every layer, `scale` pixels to a unit. */
export function paint(scale: number): Layers {
  const layer = (draw: (c: Ctx) => void) => {
    const canvas = new OffscreenCanvas(Math.ceil(BOX.width * scale), Math.ceil((BOX.height + BELOW) * scale));
    const c = canvas.getContext("2d")!;
    c.scale(scale, scale);
    c.translate(-BOX.x, 0);
    draw(c);
    return canvas.transferToImageBitmap(); // a finished picture, not strokes to be made again
  };
  return {
    scale,
    body: layer(body),
    fur: layer((c) => (ears(c), headFur(c))),
    face: layer((c) => face(c, scale)),
    muzzle: layer((c) => muzzle(c, scale)),
    beard: layer(beard),
    arm: layer((c) => arm(c, scale)),
    lock: layer(lock),
  };
}

function eye(c: Ctx, side: -1 | 1, p: Pose): void {
  const at = { x: HEAD.x + side * 18.5, y: 83.5 };
  const upper = mix(1.2, -4.6, clamp(p.eyes) * (1 - p.glee * 0.16)) - p.brows * 0.4;
  const lower = mix(3.6, 1.4, p.glee);
  c.save();
  c.translate(at.x, at.y);
  c.scale(side, 1);
  const opening = path(`M-7.2,1.2 C-4,${upper} 3,${upper - 0.6} 7,-0.6 C4,${lower} -3,${lower + 0.6} -7.2,1.2 Z`);
  c.save();
  c.clip(opening);
  c.fillStyle = "#33211a"; // hardly any white shows
  c.fillRect(-9, -9, 18, 18);
  c.translate(side * p.lookX * 2.1, p.lookY * 1.3 - 0.6);
  const iris = c.createRadialGradient(0, 1, 0.6, 0, 0, 4.7);
  iris.addColorStop(0, "#d99a45");
  iris.addColorStop(0.65, "#a8651f");
  iris.addColorStop(1, "#3f210c");
  c.fillStyle = iris;
  c.beginPath();
  c.arc(0, 0, 4.7, 0, 2 * Math.PI);
  c.fill();
  c.fillStyle = "#0a0707";
  c.beginPath();
  c.arc(0, 0, 2, 0, 2 * Math.PI);
  c.fill();
  c.fillStyle = "rgb(255 250 240 / .9)";
  c.beginPath();
  c.arc(-side * 1.5, -1.6, 0.85, 0, 2 * Math.PI);
  c.fill();
  c.restore();
  c.strokeStyle = "#0a0707";
  c.lineWidth = 1.1;
  c.stroke(opening);
  c.strokeStyle = "rgb(120 100 88 / .7)"; // the upper lid's edge
  c.lineWidth = 0.8;
  c.stroke(path(`M-7.4,-0.4 C-4,${upper - 1.8} 3,${upper - 2.4} 7.4,-1.8`));
  c.restore();
}

function mouth(c: Ctx, p: Pose): void {
  const wide = mix(15, 20, p.grin);
  const ends = mix(167, 162.5, p.grin);
  const line = path(`M${120 - wide},${ends} C${120 - wide * 0.5},${168.5 + p.grin} ${120 - 5},${165.5} 120,166 C125,165.5 ${120 + wide * 0.5},${168.5 + p.grin} ${120 + wide},${ends}`);
  c.lineCap = "round";
  c.strokeStyle = "rgb(150 118 114 / .4)";
  c.lineWidth = 2.6;
  c.save();
  c.translate(0, 1.5);
  c.stroke(line);
  c.restore();
  c.strokeStyle = "#0d0808";
  c.lineWidth = 1.5;
  c.stroke(line);
}

/** What of the picture is shown: a small one keeps to the head. */
export interface View {
  x: number;
  y: number;
  size: number;
}

/** Draws the layers into a pose, on a canvas `view.size` units high. */
export function show(c: Ctx, layers: Layers, p: Pose, view: View): void {
  const { width, height } = c.canvas;
  const scale = height / view.size;
  const put = (name: Layer, x = 0, y = 0) => c.drawImage(layers[name], x + BOX.x, y, layers[name].width / layers.scale, layers[name].height / layers.scale);
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.clearRect(0, 0, width, height);
  c.imageSmoothingQuality = "high";
  c.setTransform(scale, 0, 0, scale, -view.x * scale, -view.y * scale);

  c.save();
  c.translate(120, 232);
  c.scale(1 + p.breath * 0.008, 1 + p.breath * 0.016);
  c.translate(-120, -232);
  put("body");
  c.restore();

  c.save();
  c.translate(120, 170 + p.lift - p.breath * 1.3);
  c.rotate((p.tilt * Math.PI) / 180);
  c.translate(-120, -170);
  put("fur", -p.lookX * 0.8, -p.lookY * 0.5);
  put("face", p.lookX * 1.2, p.lookY * 0.8);
  c.save();
  c.translate(p.lookX * 1.2, p.lookY * 0.8);
  eye(c, -1, p);
  eye(c, 1, p);
  c.restore();
  c.save();
  c.translate(p.lookX * 2.6, p.lookY * 1.8);
  put("muzzle");
  mouth(c, p);
  c.restore();
  put("beard", p.lookX * 1.8, p.lookY * 1.2 + p.grin * 0.5);
  if (p.arm > 0.002) {
    c.save();
    // It comes up from below, a little from the side, and turns in at the end.
    c.translate((1 - p.arm) * 26 + p.scratch * 1.6, (1 - p.arm) * 185 + p.scratch * 2.4);
    c.translate(222, 170);
    c.rotate((1 - p.arm) * 0.35 + p.scratch * 0.018);
    c.translate(-222, -170);
    put("arm");
    c.restore();
    c.globalAlpha = smooth(0.8, 1, p.arm);
    put("lock");
    c.globalAlpha = 1;
  }
  c.restore();

  // Fades out below, as a portrait does.
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.globalCompositeOperation = "destination-in";
  const fade = c.createLinearGradient(0, height * 0.8, 0, height);
  fade.addColorStop(0, "#000");
  fade.addColorStop(1, "transparent");
  c.fillStyle = fade;
  c.fillRect(0, 0, width, height);
  c.globalCompositeOperation = "source-over";
}
