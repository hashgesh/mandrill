import { Box, Text } from "ink";
import { useEffect, useState } from "react";

/** The small mandrill in the bottom right corner. It is drawn with quarter blocks: a character is two pixels wide and two high. */

const PALETTE: Record<string, string> = {
  o: "#f39c12", // mane
  k: "#34343f", // fur and outline
  g: "#55536a", // lighter fur
  r: "#e8323c", // nose
  b: "#3b8fe8", // cheeks
  w: "#fff4e8", // eyes, teeth, beard
};
/** By which quarters are filled: 1 top left, 2 top right, 4 bottom left, 8 bottom right. */
const QUARTERS = " ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█";

/** The head's eight rows and the body's two. A character shows two colours, so each 2×2 block has at most two. */
const HEAD = [
  "....oooooooo....", //
  "..oooooooooooo..",
  ".kookkkrrkkkook.",
  ".koowwkrrkwwook.",
  "koobbbrrrrbbbook",
  "koookbrrrrbkoook",
  ".koookkkkkkoook.",
  "..kookwwwwkook..",
];
const BODY = ["kggggkkwwkkggggk", "kggkkkkkkkkkkggk"];
const eyes = (left: string, right = left) => HEAD.map((r, i) => (i === 3 ? `.koo${left}krrk${right}ook.` : r));
const BLINK = eyes("gg");
const grin = (head: string[]) => [...head.slice(0, 6), ".koookwwwwkoook.", "..kookkkkkkook.."];

const sit = (head: string[]) => [...head, ...BODY].map((r) => `..${r}......`);
/** The head leaning away from a raised arm, the hand at the top of it or one pixel lower. */
const scratch = (head: string[], low: boolean) => {
  const arm = low
    ? ["........", "........", "ggggkk..", "gg..kkkk", "....kkkk", "....kkkk", "....kkkk", "....kkkk"]
    : ["........", "ggggkk..", "gggg..kk", "....kkkk", "....kkkk", "....kkkk", "....kkkk", "....kkkk"];
  return [...head.map((r, i) => r + arm[i]!), ...BODY.map((r, i) => `..${r}${i ? "......" : "kkkk.."}`)];
};

/** Characters of one style: `color` fills the quarters, `background` the rest; undefined is the terminal's own. */
export interface Run {
  text: string;
  color?: string;
  background?: string;
}

function cell(px: string[]): Run {
  const [first, second] = [...new Set(px)];
  // The terminal's own colour can only be the background.
  const [fg, bg] = first === "." ? [second, first] : [first, second];
  if (fg === undefined) return { text: " " };
  const mask = px.reduce((m, p, i) => (p === fg ? m | (1 << i) : m), 0);
  return { text: QUARTERS[mask]!, color: PALETTE[fg], ...(bg !== undefined && bg !== "." ? { background: PALETTE[bg] } : {}) };
}

function draw(px: string[]): Run[][] {
  return Array.from({ length: px.length / 2 }, (_, y) => {
    const runs: Run[] = [];
    for (let x = 0; x < px[0]!.length; x += 2) {
      const next = cell([...px[2 * y]!.slice(x, x + 2), ...px[2 * y + 1]!.slice(x, x + 2)]);
      const last = runs.at(-1);
      if (last && last.color === next.color && last.background === next.background) last.text += next.text;
      else runs.push(next);
    }
    return runs;
  });
}

const pose = (px: string[], ms: number) => ({ px, rows: draw(px), ms });
/** Each pose and how long it is held. It sits still most of the time, so an idle screen is seldom redrawn. */
export const POSES = [
  pose(sit(HEAD), 5000),
  pose(sit(BLINK), 130),
  pose(sit(HEAD), 2500),
  ...[0, 1, 2].flatMap(() => [pose(scratch(eyes("kw"), false), 220), pose(scratch(eyes("kw"), true), 220)]),
  pose(sit(HEAD), 600),
  pose(sit(eyes("wk")), 700),
  pose(sit(eyes("kw")), 700),
  pose(sit(BLINK), 130),
  pose(sit(grin(HEAD)), 1300),
  pose(sit(grin(BLINK)), 130),
];

export const MASCOT_ROWS = POSES[0]!.rows.length;
export const MASCOT_COLS = POSES[0]!.px[0]!.length / 2;

export function Mascot() {
  const [at, setAt] = useState(0);
  useEffect(() => {
    const timer = setTimeout(() => setAt((at + 1) % POSES.length), POSES[at]!.ms);
    return () => clearTimeout(timer);
  }, [at]);
  return (
    <Box flexDirection="column" flexShrink={0} width={MASCOT_COLS} height={MASCOT_ROWS}>
      {POSES[at]!.rows.map((runs, y) => (
        <Text key={y}>
          {runs.map((r, x) => (
            <Text key={x} color={r.color} backgroundColor={r.background}>
              {r.text}
            </Text>
          ))}
        </Text>
      ))}
    </Box>
  );
}
