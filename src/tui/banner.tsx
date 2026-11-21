import { homedir } from "node:os";
import { Box, Text } from "ink";
import { WORDMARK } from "./logo.js";

/** The banner across the top of the TUI: the name in big gradient letters, then the version, hints and folder. */

const WORDMARK_COLS = Math.max(...WORDMARK.map((r) => r.length));
/** The wordmark needs this much room; below it the name is plain text. */
const FULL_MIN = { width: WORDMARK_COLS + 4, height: 24 };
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

const SPAN = 2; // columns per colour step
const full = (width: number, height: number) =>
  width >= FULL_MIN.width && height >= FULL_MIN.height;

/** The wordmark (or the name) and the lines under it, then a blank line. */
export const bannerRows = (width: number, height: number, isRepo: boolean) => {
  const text =
    (full(width, height) ? WORDMARK.length : 1) + 2 + (isRepo ? 0 : 1);
  return text + 1;
};

const tilde = (p: string) =>
  p.startsWith(homedir()) ? `~${p.slice(homedir().length)}` : p;

const HINTS =
  "/ commands · ! shell · shift+tab mode · ctrl+g graph · ctrl+r history";
const NOT_REPO =
  "Not a git repository. Mandrill keeps every change in git; type !git init to start.";

/** The name in big gradient letters, then the version and hints, then the folder. */
export function Banner({
  version,
  root,
  isRepo,
  width,
  height,
}: {
  version: string;
  root: string;
  isRepo: boolean;
  width: number;
  height: number;
}) {
  const big = full(width, height);
  return (
    <Box
      flexDirection="row"
      width={width}
      paddingX={1}
      height={bannerRows(width, height, isRepo)}
    >
      <Box
        flexDirection="column"
        flexGrow={1}
        marginBottom={1}
      >
        {big ? (
          WORDMARK.map((row, i) => (
            <Text key={i}>
              {Array.from({ length: Math.ceil(row.length / SPAN) }, (_, j) => (
                <Text key={j} color={gradient((j * SPAN) / WORDMARK_COLS)}>
                  {row.slice(j * SPAN, j * SPAN + SPAN)}
                </Text>
              ))}
            </Text>
          ))
        ) : (
          <Text bold color={gradient(0)}>
            mandrill
          </Text>
        )}
        <Text color="gray" wrap="truncate-end">
          v{version} · {HINTS}
        </Text>
        <Text color="gray" wrap="truncate-end">
          {tilde(root)}
        </Text>
        {!isRepo && (
          <Text color="yellow" wrap="truncate-end">
            {NOT_REPO}
          </Text>
        )}
      </Box>
    </Box>
  );
}
