import { blend, clamp, css, dice, hair, HEAD, mirror, mix, path, pores, smooth, soft, type Ctx, type Point, type Rgb, type View } from "./paint.js";
import type { Pose } from "./pose.js";

/**
 * The other agents as small portraits, each its own animal, painted the way the mandrill is. They are seen at the size
 * of a thumbnail, so each is built around what tells its species apart: the outline, the face's colour, the eyes.
 */

type Outline = [from: number, reach: number][];

interface Animal {
  /** Where the hair's roots end, by the angle from straight up (0) to straight down (PI). */
  outline: Outline;
  /** A hair's colour, by that angle and how far out it grows, 0 at the face to 1 at the edge. */
  fur: (from: number, out: number, roll: number) => Rgb;
  /** Hair length in the middle of the crown and at the jaw. */
  long: [number, number];
  /** 0: the hair stands out from the head, 1: it hangs. */
  hang?: number;
  shoulders: Rgb;
  ears?: { x: number; y: number; w: number; h: number; skin: Rgb; turn?: number };
  /** The bare face, its right half from the middle of the top to the middle of the bottom. */
  face: Point[];
  skin: Rgb;
  /** Around the eyes, where it is not the skin's own colour. */
  mask?: Rgb;
  /** The ridge over the eyes: 0 for none. */
  brow: number;
  eyes: { x: number; y: number; r: number; iris: [Rgb, Rgb] };
  /** Whatever else its face has: the muzzle, the nose, the mouth. */
  features: (c: Ctx, scale: number) => void;
  /** Hair over the face: a beard, a moustache. */
  over?: (c: Ctx) => void;
}

const at = (x: number, y: number): Point => ({ x, y });
const BLACK: Rgb = [46, 42, 46];
const INK: Rgb = [30, 27, 30];
const WHITE: Rgb = [234, 228, 216];
const BROWN: [Rgb, Rgb] = [[156, 92, 42], [52, 28, 16]];
const AMBER: [Rgb, Rgb] = [[226, 158, 60], [96, 50, 14]];

/** A closed line through the right half's points and their mirror image. */
function around(half: Point[]): Path2D {
  const all = [...half, ...half.slice(1, -1).reverse().map((p) => at(-p.x, p.y))].map((p) => at(HEAD.x + p.x, p.y));
  const line = new Path2D();
  const middle = (a: Point, b: Point) => at((a.x + b.x) / 2, (a.y + b.y) / 2);
  const start = middle(all.at(-1)!, all[0]!);
  line.moveTo(start.x, start.y);
  all.forEach((p, i) => {
    const m = middle(p, all[(i + 1) % all.length]!);
    line.quadraticCurveTo(p.x, p.y, m.x, m.y);
  });
  line.closePath();
  return line;
}

function reachOf(outline: Outline, from: number): number {
  const i = Math.max(1, outline.findIndex(([a]) => a >= from));
  const [a, b] = [outline[i - 1]!, outline[i] ?? outline.at(-1)!];
  return mix(a[1], b[1], smooth(a[0], b[0], from));
}

const blob = (c: Ctx, x: number, y: number, w: number, h: number, colour: string, turn = 0) => {
  c.fillStyle = colour;
  c.beginPath();
  c.ellipse(x, y, w, h, turn, 0, 2 * Math.PI);
  c.fill();
};
const line = (c: Ctx, d: string, width: number, colour: string) => {
  c.lineCap = "round";
  c.lineWidth = width;
  c.strokeStyle = colour;
  c.stroke(path(d));
};

// ---- parts more than one of them has ------------------------------------------------

/** A muzzle that stands out: lit from above, dark below. */
function muzzle(c: Ctx, scale: number, y: number, w: number, h: number, colour: Rgb): void {
  soft(c, 3, scale, () => blob(c, 120, y + 2, w + 3, h + 3, css(colour, 0.5, 0.8)));
  soft(c, 1.5, scale, () => blob(c, 120, y, w, h, css(colour)));
  soft(c, 4, scale, () => blob(c, 116, y - h * 0.4, w * 0.6, h * 0.34, css(colour, 1.35, 0.8)));
}
/** Two nostrils `apart` from each other, `size` across, slanted down and out. */
function nostrils(c: Ctx, scale: number, y: number, apart: number, size: number): void {
  mirror(c, () => soft(c, 0.7, scale, () => blob(c, apart, y, size, size * 0.62, "#0c0808", 0.45)));
}
/** A closed mouth, `bend` below 0 where its ends turn down. */
function lips(c: Ctx, scale: number, y: number, wide: number, bend: number, light: string): void {
  soft(c, 0.8, scale, () => line(c, `M${120 - wide},${y + 3 - bend} Q120,${y + 3 + bend} ${120 + wide},${y + 3 - bend}`, 3.4, light));
  line(c, `M${120 - wide},${y - bend} Q120,${y + bend} ${120 + wide},${y - bend}`, 2.2, "#120c0c");
}
/** Hair over the face around `x`, `y`, growing at `angle`. */
function tuft(c: Ctx, seed: number, count: number, place: (roll: () => number) => { x: number; y: number; angle: number; long: number }, colour: Rgb): void {
  const roll = dice(seed);
  for (let i = 0; i < count; i++) {
    const p = place(roll);
    hair(c, at(HEAD.x + p.x, p.y), p.angle, p.long * (0.7 + roll() * 0.6), 0, 2 + roll() * 1.4, css(colour, 0.7 + roll() * 0.5));
  }
}
const beardOf = (colour: Rgb, y: number, wide: number, long: number) => (c: Ctx) =>
  tuft(c, 61, 260, (roll) => {
    const x = (roll() * 2 - 1) * wide;
    return { x, y: y - (x / wide) ** 2 * 12 + roll() * 6, angle: Math.PI / 2 - x * 0.012, long };
  }, colour);

const ROUND: Outline = [[0, 66], [0.8, 66], [1.6, 66], [2.4, 64], [Math.PI, 60]];
/** A rounded face with a slight dip between the eyes. */
const OVAL = (w: number, top: number, bottom: number): Point[] => [at(0, top + 5), at(w * 0.55, top - 3), at(w, top + 14), at(w * 0.98, mix(top, bottom, 0.5)), at(w * 0.74, mix(top, bottom, 0.82)), at(w * 0.4, bottom), at(0, bottom + 2)];

// ---- the troop --------------------------------------------------------------------------

const ANIMALS = {
  // Black hair parted in the middle and hanging to the sides, a dark face, pink lips.
  bonobo: {
    outline: [[0, 62], [0.6, 68], [1.2, 78], [1.8, 82], [2.3, 74], [Math.PI, 56]],
    fur: (_from, out) => blend(INK, [98, 90, 98], out * 0.7),
    long: [26, 34],
    hang: 0.75,
    shoulders: BLACK,
    ears: { x: 62, y: 104, w: 10, h: 14, skin: [92, 70, 66] },
    face: OVAL(41, 56, 172),
    skin: [72, 58, 56],
    brow: 0.8,
    eyes: { x: 17, y: 88, r: 5.6, iris: BROWN },
    features: (c, scale) => {
      muzzle(c, scale, 144, 31, 23, [92, 74, 70]);
      nostrils(c, scale, 124, 6, 4.6);
      soft(c, 1.2, scale, () => blob(c, 120, 153, 21, 6.5, "#c98583"));
      line(c, "M99,152 Q120,157 141,152", 2.2, "#2a1414");
    },
  },
  // The tall crest of an old male, a black face under a heavy brow, broad nostrils, silver on the shoulders.
  silverback: {
    outline: [[0, 88], [0.45, 76], [1, 66], [1.6, 70], [2.3, 74], [Math.PI, 66]],
    fur: (from, out, roll) => blend(blend([58, 56, 62], [120, 80, 62], (1 - smooth(0.2, 0.7, from)) * 0.45), [176, 178, 188], smooth(1.5, 2.4, from) * 0.55 + out * 0.25 + (roll < 0.15 ? 0.2 : 0)),
    long: [12, 16],
    hang: 0.3,
    shoulders: [168, 170, 180],
    ears: { x: 64, y: 98, w: 6, h: 9, skin: [70, 64, 68] },
    face: OVAL(47, 60, 176),
    skin: [48, 45, 49],
    brow: 1.6,
    eyes: { x: 17, y: 89, r: 4.8, iris: BROWN },
    features: (c, scale) => {
      muzzle(c, scale, 148, 38, 23, [66, 61, 65]);
      soft(c, 1.6, scale, () => { // the nose, broad as a heart
        c.fillStyle = "#605a5f";
        c.fill(path("M120,104 C110,106 96,118 97,128 C99,138 112,138 120,133 C128,138 141,138 143,128 C144,118 130,106 120,104 Z"));
      });
      nostrils(c, scale, 126, 10.5, 7);
      lips(c, scale, 157, 27, -2.5, "rgb(140 132 138 / .6)");
    },
  },
  // Long red hair, the wide cheek pads of a grown male, small close eyes.
  orangutan: {
    outline: [[0, 70], [0.7, 72], [1.3, 84], [1.9, 86], [2.5, 82], [Math.PI, 78]],
    fur: (from, out, roll) => blend(blend([142, 66, 30], [198, 112, 54], roll * 0.8), [92, 42, 22], (1 - out) * 0.5 + (from < 0.6 ? 0.1 : 0)),
    long: [24, 40],
    hang: 0.7,
    shoulders: [146, 74, 38],
    face: [at(0, 60), at(26, 48), at(60, 62), at(70, 98), at(60, 136), at(32, 168), at(0, 174)],
    skin: [104, 82, 74],
    brow: 0.5,
    eyes: { x: 14, y: 92, r: 4.8, iris: BROWN },
    features: (c, scale) => {
      mirror(c, () => { // the pads stand out from the face between them
        soft(c, 4, scale, () => blob(c, 48, 100, 15, 34, "rgb(150 122 110 / .8)", 0.05));
        soft(c, 2.5, scale, () => line(c, "M29,64 C36,86 36,116 27,138", 4.5, "rgb(40 26 22 / .75)"));
      });
      muzzle(c, scale, 144, 29, 24, [142, 114, 102]);
      nostrils(c, scale, 122, 5, 4);
      lips(c, scale, 153, 22, 2.5, "rgb(190 160 146 / .6)");
    },
    over: beardOf([192, 108, 52], 168, 28, 26),
  },
  // An olive-gold mane, and the long bare muzzle of a dog with the nostrils at its end.
  baboon: {
    outline: [[0, 62], [0.7, 66], [1.3, 80], [1.9, 84], [2.5, 74], [Math.PI, 60]],
    fur: (from, out, roll) => blend(blend([128, 104, 50], [222, 186, 104], out * 0.65 + roll * 0.3), [70, 56, 34], roll < 0.2 ? 0.7 : 0),
    long: [14, 26],
    hang: 0.25,
    shoulders: [142, 118, 66],
    ears: { x: 60, y: 82, w: 9, h: 12, skin: [96, 74, 62] },
    face: [at(0, 64), at(20, 58), at(36, 74), at(33, 100), at(26, 130), at(26, 166), at(0, 182)],
    skin: [82, 66, 60],
    brow: 1.2,
    eyes: { x: 16, y: 82, r: 5, iris: AMBER },
    features: (c, scale) => {
      soft(c, 2, scale, () => {
        c.fillStyle = "#8d7468";
        c.fill(path("M110,88 C104,112 97,136 96,156 C96,174 144,174 144,156 C143,136 136,112 130,88 Z"));
      });
      soft(c, 2.6, scale, () => line(c, "M117,92 L115,142", 7, "rgb(196 168 152 / .65)"));
      mirror(c, () => soft(c, 1.4, scale, () => line(c, "M13,100 C18,118 21,134 21,150", 3, "rgb(52 38 34 / .8)")));
      soft(c, 1.4, scale, () => blob(c, 120, 154, 15, 9, "#40302e"));
      nostrils(c, scale, 154, 7, 5);
      lips(c, scale, 171, 19, -1.5, "rgb(170 142 130 / .5)");
    },
  },
  // Dark fur and a black face with a clean white ring around it.
  gibbon: {
    outline: [[0, 70], [0.8, 70], [1.6, 68], [2.4, 66], [Math.PI, 66]],
    fur: (_from, out, roll) => blend(WHITE, blend([92, 70, 52], [150, 118, 86], roll), smooth(0.3, 0.42, out)),
    long: [16, 18],
    shoulders: [116, 90, 66],
    face: OVAL(37, 66, 158),
    skin: [44, 38, 40],
    brow: 0.5,
    eyes: { x: 16, y: 98, r: 6.4, iris: BROWN },
    features: (c, scale) => {
      muzzle(c, scale, 138, 20, 14, [70, 60, 60]);
      nostrils(c, scale, 126, 5, 3.6);
      lips(c, scale, 142, 14, 1.5, "rgb(130 112 110 / .6)");
    },
  },
  // The dark cap that gave it its name, over a cream head and a pink face.
  capuchin: {
    outline: ROUND,
    fur: (from, out, roll) => {
      const cap = 1 - smooth(0.75, 1, from + (1 - out) * 0.25);
      return blend(blend([232, 208, 164], [250, 236, 206], roll), [54, 38, 30], cap);
    },
    long: [13, 18],
    shoulders: [224, 200, 158],
    ears: { x: 63, y: 104, w: 10, h: 13, skin: [196, 146, 122] },
    face: OVAL(37, 72, 160),
    skin: [214, 164, 138],
    brow: 0.35,
    eyes: { x: 16.5, y: 100, r: 6.4, iris: BROWN },
    features: (c, scale) => {
      soft(c, 1.8, scale, () => line(c, "M120,68 V82", 7, "rgb(54 38 30 / .8)")); // the cap's point
      muzzle(c, scale, 140, 21, 14, [226, 178, 154]);
      nostrils(c, scale, 126, 6, 3.6);
      lips(c, scale, 144, 15, 2, "rgb(248 214 196 / .7)");
    },
  },
  // The red face of a snow monkey in thick pale fur.
  macaque: {
    outline: [[0, 66], [0.8, 68], [1.5, 78], [2.1, 82], [2.7, 74], [Math.PI, 66]],
    fur: (_from, out, roll) => blend(blend([148, 132, 112], [220, 208, 188], roll * 0.7 + out * 0.3), [96, 82, 68], (1 - out) * 0.35),
    long: [15, 24],
    shoulders: [164, 148, 128],
    face: [at(0, 76), at(22, 64), at(39, 80), at(36, 110), at(30, 142), at(17, 164), at(0, 168)],
    skin: [160, 74, 68],
    brow: 0.6,
    eyes: { x: 16, y: 94, r: 5.4, iris: AMBER },
    features: (c, scale) => {
      muzzle(c, scale, 144, 22, 16, [180, 100, 92]);
      soft(c, 1.8, scale, () => line(c, "M120,96 V122", 6, "rgb(196 116 104 / .7)"));
      nostrils(c, scale, 130, 5, 3.6);
      lips(c, scale, 150, 16, -1.5, "rgb(240 160 150 / .6)");
    },
  },
  // Its mouth open in the call it is named for; a rust coat and a full beard.
  howler: {
    outline: [[0, 60], [0.8, 62], [1.6, 66], [2.2, 74], [2.7, 82], [Math.PI, 90]],
    fur: (from, out, roll) => blend(blend([94, 42, 28], [160, 84, 50], roll * 0.7 + out * 0.3), [70, 26, 18], smooth(2, 2.8, from) * 0.45),
    long: [12, 26],
    hang: 0.2,
    shoulders: [140, 60, 32],
    ears: { x: 58, y: 96, w: 8, h: 10, skin: [80, 52, 46] },
    face: OVAL(37, 64, 172),
    skin: [62, 48, 48],
    brow: 0.9,
    eyes: { x: 16, y: 86, r: 5, iris: AMBER },
    features: (c, scale) => {
      muzzle(c, scale, 140, 28, 30, [92, 72, 70]);
      nostrils(c, scale, 113, 7, 4);
      soft(c, 0.9, scale, () => blob(c, 120, 144, 16.5, 20, "#b2766f"));
      soft(c, 0.7, scale, () => blob(c, 120, 144, 13, 16.5, "#1d0a0c"));
      soft(c, 1.6, scale, () => blob(c, 120, 155, 8, 5, "#a94a50"));
    },
    over: beardOf([122, 50, 28], 172, 26, 24),
  },
  // Little more than two eyes, with thin round ears.
  tarsier: {
    outline: [[0, 54], [0.8, 60], [1.5, 66], [2.2, 58], [Math.PI, 50]],
    fur: (_from, out, roll) => blend(blend([142, 114, 86], [196, 166, 130], roll), [110, 88, 70], (1 - out) * 0.4),
    long: [9, 11],
    shoulders: [150, 122, 94],
    ears: { x: 60, y: 64, w: 15, h: 25, skin: [168, 128, 110], turn: 0.5 },
    face: OVAL(55, 74, 150),
    skin: [160, 128, 98],
    brow: 0,
    eyes: { x: 26, y: 104, r: 19, iris: [[198, 134, 56], [98, 52, 18]] },
    features: (c, scale) => {
      soft(c, 2, scale, () => blob(c, 120, 136, 13, 10, "#c8a27c"));
      nostrils(c, scale, 130, 3.5, 2.8);
      lips(c, scale, 142, 13, 2.5, "rgb(226 196 160 / .6)");
    },
  },
  // Big ears that stand off, a bare tan face, a long upper lip.
  chimp: {
    outline: [[0, 64], [0.8, 64], [1.6, 62], [2.4, 62], [Math.PI, 58]],
    fur: (from, out) => blend(blend(INK, [104, 92, 88], out * 0.7), [150, 142, 136], smooth(2.6, 3, from) * 0.7),
    long: [12, 14],
    hang: 0.2,
    shoulders: BLACK,
    ears: { x: 70, y: 96, w: 17, h: 23, skin: [198, 150, 124], turn: 0.15 },
    face: OVAL(43, 62, 172),
    skin: [186, 138, 112],
    mask: [112, 78, 64],
    brow: 1.3,
    eyes: { x: 17, y: 92, r: 5.6, iris: BROWN },
    features: (c, scale) => {
      muzzle(c, scale, 145, 34, 24, [212, 168, 142]);
      nostrils(c, scale, 123, 6, 4.4);
      lips(c, scale, 153, 27, 3, "rgb(240 204 180 / .7)");
    },
  },

  // Those Mandrill hires for one plan are named after others.

  // Black, in a white shawl.
  colobus: {
    outline: [[0, 60], [0.8, 64], [1.5, 80], [2.1, 88], [2.7, 80], [Math.PI, 66]],
    fur: (from, out, roll) => blend(blend(INK, [92, 88, 94], out * 0.5), WHITE, smooth(0.95, 1.25, from + roll * 0.15)),
    long: [12, 34],
    hang: 0.6,
    shoulders: BLACK,
    face: OVAL(36, 68, 164),
    skin: [70, 64, 70],
    brow: 0.7,
    eyes: { x: 16, y: 94, r: 5.6, iris: BROWN },
    features: (c, scale) => {
      muzzle(c, scale, 140, 20, 17, [98, 88, 92]);
      nostrils(c, scale, 124, 7, 4);
      lips(c, scale, 148, 14, -1.5, "rgb(150 136 140 / .6)");
    },
  },
  // The emperor among them, for its moustache.
  tamarin: {
    outline: [[0, 58], [0.8, 58], [1.6, 60], [2.4, 58], [Math.PI, 54]],
    fur: (from, out, roll) => blend(blend([84, 78, 78], [148, 138, 132], roll * 0.6 + out * 0.3), [150, 78, 44], (1 - smooth(0.4, 0.9, from)) * 0.6),
    long: [10, 13],
    shoulders: [112, 102, 98],
    ears: { x: 58, y: 92, w: 11, h: 14, skin: [78, 64, 62] },
    face: OVAL(34, 66, 156),
    skin: [58, 50, 52],
    brow: 0.3,
    eyes: { x: 16, y: 94, r: 6.4, iris: BROWN },
    features: (c, scale) => {
      muzzle(c, scale, 132, 17, 14, [92, 78, 78]);
      soft(c, 1, scale, () => blob(c, 120, 121, 8, 5, "#c98f86"));
      nostrils(c, scale, 121, 5, 2.8);
      lips(c, scale, 145, 10, -1, "rgb(190 140 132 / .6)");
    },
    over: (c) => mirror(c, () => {
      c.translate(-HEAD.x, 0);
      tuft(c, 71, 130, (roll) => {
        const s = roll();
        return { x: 3 + s * 14, y: 131 + roll() * 7, angle: 0.55 + s * 0.3 + roll() * 0.25, long: 48 };
      }, WHITE);
    }),
  },
  // A pale mask in a black hood.
  saki: {
    outline: [[0, 74], [0.8, 74], [1.6, 74], [2.4, 74], [Math.PI, 72]],
    fur: (from, out, roll) => blend(blend(WHITE, [226, 196, 150], roll * 0.6), blend(INK, [96, 88, 88], out * 0.6), Math.max(smooth(0.42, 0.52, out), smooth(2.75, 2.95, from))),
    long: [20, 24],
    hang: 0.3,
    shoulders: BLACK,
    face: [at(0, 78), at(14, 72), at(27, 86), at(21, 112), at(24, 140), at(12, 158), at(0, 160)],
    skin: [60, 50, 50],
    brow: 0.3,
    eyes: { x: 15, y: 95, r: 5.6, iris: AMBER },
    features: (c, scale) => {
      nostrils(c, scale, 126, 8, 4.6);
      lips(c, scale, 145, 15, -2, "rgb(140 118 114 / .6)");
    },
  },
  // Any other: a guenon, with the white band over its eyes.
  guenon: {
    outline: [[0, 62], [0.8, 64], [1.6, 74], [2.2, 76], [Math.PI, 66]],
    fur: (from, out, roll) => {
      const base = blend(blend([88, 92, 62], [156, 152, 98], roll * 0.7 + out * 0.3), WHITE, smooth(1.7, 2.3, from) * 0.85);
      return blend(base, WHITE, (1 - smooth(0.18, 0.28, out)) * (1 - smooth(0.9, 1.2, from)) * 0.95);
    },
    long: [12, 24],
    shoulders: [112, 112, 78],
    ears: { x: 60, y: 92, w: 9, h: 12, skin: [82, 74, 78] },
    face: OVAL(35, 74, 162),
    skin: [66, 66, 78],
    brow: 0.4,
    eyes: { x: 16, y: 96, r: 5.8, iris: AMBER },
    features: (c, scale) => {
      muzzle(c, scale, 140, 20, 16, [98, 94, 106]);
      nostrils(c, scale, 126, 4.5, 3.4);
      lips(c, scale, 147, 14, 1.5, "rgb(150 144 156 / .6)");
    },
  },
} satisfies Record<string, Animal>;

export type Species = keyof typeof ANIMALS;
export const SPECIES = Object.keys(ANIMALS) as Species[];

/** The animal an agent is drawn as; null for Mandrill, whose portrait is its own. One hired for a plan carries its animal in its name. */
export function speciesOf(agent: string): Species | null {
  const name = agent.toLowerCase().split("-")[0]!;
  if (name === "mandrill") return null;
  return SPECIES.find((s) => s === name) ?? "guenon";
}

// ---- painting ------------------------------------------------------------------------------

function furOf(c: Ctx, a: Animal): void {
  const roll = dice(17);
  // The shoulders first, behind the head.
  c.fillStyle = css(a.shoulders, 0.42);
  c.fill(path("M82,150 L158,150 C178,166 192,184 200,216 L40,216 C48,184 62,166 82,150 Z"));
  for (let i = 0; i < 420; i++) {
    const y = mix(214, 160, i / 420);
    const half = mix(44, 84, smooth(156, 206, y));
    const x = (roll() * 2 - 1) * half;
    hair(c, at(HEAD.x + x, y), Math.PI / 2 - (x / half) * 0.6 + (roll() - 0.5) * 0.4, 22, 0, 3.4, css(a.shoulders, 0.55 + roll() * 0.45));
  }
  if (a.ears) {
    const e = a.ears;
    mirror(c, () => {
      c.translate(e.x, e.y);
      c.rotate(e.turn ?? 0.15);
      blob(c, 0, 0, e.w, e.h, css(e.skin, 0.62));
      blob(c, 0, 0.5, e.w * 0.82, e.h * 0.84, css(e.skin));
      const g = c.createRadialGradient(-e.w * 0.3, e.h * 0.15, 1, 0, 0, e.h * 0.8);
      g.addColorStop(0, css(e.skin, 0.35, 0.9));
      g.addColorStop(1, css(e.skin, 0.6, 0));
      blob(c, 0, 0.5, e.w * 0.82, e.h * 0.84, "transparent");
      c.fillStyle = g;
      c.fill();
    });
  }
  // Dark under the hair, so no ground shows through.
  c.beginPath();
  for (let i = 0; i <= 60; i++) {
    const angle = (i / 60) * 2 * Math.PI;
    const r = reachOf(a.outline, angle > Math.PI ? 2 * Math.PI - angle : angle) * 0.93;
    c.lineTo(HEAD.x + Math.sin(angle) * r, HEAD.y - Math.cos(angle) * r);
  }
  c.fillStyle = css(a.fur(1.5, 0.8, 0.5), 0.45);
  c.fill();
  const hairs = 2600;
  for (let i = 0; i < hairs; i++) {
    const out = clamp(mix(1, 0, i / hairs) + (roll() - 0.5) * 0.1);
    const side = roll() < 0.5 ? -1 : 1;
    const from = roll() * Math.PI;
    const r = reachOf(a.outline, from) * mix(0.42, 0.97, out);
    const angle = mix(from, Math.PI * 0.94, (a.hang ?? 0) * smooth(0.05, 0.9, from)) + (roll() - 0.5) * 0.34;
    const long = mix(a.long[0], a.long[1], smooth(0.8, 2.2, from)) * (0.6 + roll() * 0.7) * mix(0.6, 1, out);
    // Light from the upper left, and on the hair's edge, which has to show on a dark ground too.
    const light = 1.02 - 0.18 * side * Math.sin(from) + 0.12 * Math.cos(from) + 0.12 * smooth(0.8, 1, out);
    const root = at(HEAD.x + side * Math.sin(from) * r, HEAD.y - Math.cos(from) * r);
    hair(c, root, -Math.PI / 2 + side * angle, long, side * roll() * 0.25, 2 + roll() * 1.6, css(a.fur(from, out, roll()), light * mix(0.72, 1, smooth(0, 0.3, out)) * (0.72 + roll() * 0.5)));
  }
}

function faceOf(c: Ctx, a: Animal, scale: number): void {
  const shape = around(a.face);
  soft(c, 2.6, scale, () => {
    c.fillStyle = css(a.skin, 0.5, 0.75);
    c.fill(shape);
  });
  soft(c, 1.2, scale, () => {
    const g = c.createLinearGradient(80, 60, 160, 170);
    g.addColorStop(0, css(a.skin, 1.18));
    g.addColorStop(1, css(a.skin, 0.78));
    c.fillStyle = g;
    c.fill(shape);
  });
  c.save();
  c.clip(shape);
  const { x, y, r } = a.eyes;
  mirror(c, () => {
    if (a.mask) soft(c, 5, scale, () => blob(c, x, y - 2, 20, 14, css(a.mask!)));
    soft(c, 3, scale, () => blob(c, x, y, r + 8, r + 4, css(a.mask ?? a.skin, 0.38, 0.85)));
    if (a.brow) {
      soft(c, 2.2, scale, () => {
        line(c, `M4,${y - 13} C12,${y - 19} 26,${y - 18} 36,${y - 8}`, 5 + a.brow * 2.4, css(a.mask ?? a.skin, 1.35, 0.55 + a.brow * 0.25));
        line(c, `M5,${y - 7.5} C13,${y - 11} 24,${y - 10} 33,${y - 3}`, 2.5 + a.brow, "rgb(0 0 0 / .45)");
      });
    }
    soft(c, 1.2, scale, () => line(c, `M${x - r - 2},${y + r + 4} Q${x},${y + r + 7} ${x + r + 3},${y + r + 1}`, 1.8, css(a.skin, 1.4, 0.45)));
  });
  c.restore();
  a.features(c, scale);
  pores(c, 19, [70, 55, 100, 125], 500);
  a.over?.(c);
}

export interface Portrait {
  animal: Animal;
  scale: number;
  fur: ImageBitmap;
  face: ImageBitmap;
}

/** Layers go on beyond the picture, for when they are turned. */
const SPARE = { x: -10, width: 260, height: 250 };

export function paintPortrait(species: Species, scale: number): Portrait {
  const animal: Animal = ANIMALS[species];
  const layer = (draw: (c: Ctx) => void) => {
    const canvas = new OffscreenCanvas(Math.ceil(SPARE.width * scale), Math.ceil(SPARE.height * scale));
    const c = canvas.getContext("2d")!;
    c.scale(scale, scale);
    c.translate(-SPARE.x, 0);
    draw(c);
    return canvas.transferToImageBitmap(); // a finished picture, not strokes to be made again
  };
  return { animal, scale, fur: layer((c) => furOf(c, animal)), face: layer((c) => faceOf(c, animal, scale)) };
}

function eyeOf(c: Ctx, { eyes }: Animal, side: -1 | 1, p: Pose): void {
  const { r, iris } = eyes;
  const lid = clamp(p.eyes) * (1 - p.glee * 0.25);
  c.save();
  c.translate(HEAD.x + side * eyes.x, eyes.y);
  c.scale(side, 1);
  const wide = r * 1.3;
  const opening = path(`M${-wide},${r * 0.2} C${-r * 0.7},${mix(r * 0.4, -r * 1.35, lid)} ${r * 0.7},${mix(r * 0.4, -r * 1.4, lid)} ${wide},${-r * 0.1} C${r * 0.7},${r * 1.25} ${-r * 0.6},${r * 1.3} ${-wide},${r * 0.2} Z`);
  c.save();
  c.clip(opening);
  c.fillStyle = "#2c1c16";
  c.fillRect(-wide, -r * 2, wide * 2, r * 4);
  c.translate(side * p.lookX * r * 0.28, p.lookY * r * 0.2);
  const g = c.createRadialGradient(0, r * 0.25, r * 0.1, 0, 0, r);
  g.addColorStop(0, css(iris[0], 1.1));
  g.addColorStop(0.7, css(iris[0], 0.85));
  g.addColorStop(1, css(iris[1]));
  blob(c, 0, 0, r, r, "#000");
  c.fillStyle = g;
  c.fill();
  // In eyes as large as a tarsier's the pupil is a small dark spot.
  const pupil = r > 12 ? r * 0.36 : r * 0.46;
  blob(c, 0, 0, pupil, pupil, "#0a0707");
  blob(c, -side * r * 0.32, -r * 0.36, r * (r > 12 ? 0.14 : 0.24), r * (r > 12 ? 0.14 : 0.24), "rgb(255 250 240 / .95)");
  c.restore();
  c.lineWidth = 1.6;
  c.strokeStyle = "#0a0707";
  c.stroke(opening);
  c.restore();
}

/** Draws a portrait into a pose; the arm is not in the picture. */
export function showPortrait(c: Ctx, portrait: Portrait, p: Pose, view: View): void {
  const { width, height } = c.canvas;
  const scale = height / view.size;
  const put = (layer: ImageBitmap, x: number, y: number) => c.drawImage(layer, x + SPARE.x, y, layer.width / portrait.scale, layer.height / portrait.scale);
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.clearRect(0, 0, width, height);
  c.imageSmoothingQuality = "high";
  c.setTransform(scale, 0, 0, scale, -view.x * scale, -view.y * scale);
  c.translate(120, 170 + p.lift);
  c.rotate((p.tilt * Math.PI) / 180);
  c.translate(-120, -170);
  put(portrait.fur, -p.lookX, -p.lookY * 0.6);
  c.translate(p.lookX * 2.4, p.lookY * 1.6);
  put(portrait.face, 0, 0);
  eyeOf(c, portrait.animal, -1, p);
  eyeOf(c, portrait.animal, 1, p);
  c.setTransform(1, 0, 0, 1, 0, 0);
  c.globalCompositeOperation = "destination-in";
  const fade = c.createLinearGradient(0, height * 0.86, 0, height);
  fade.addColorStop(0, "#000");
  fade.addColorStop(1, "transparent");
  c.fillStyle = fade;
  c.fillRect(0, 0, width, height);
  c.globalCompositeOperation = "source-over";
}
