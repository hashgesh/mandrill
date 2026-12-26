import { homedir } from "node:os";
import { Box, Text } from "ink";
import type { ReactNode } from "react";
import { WORDMARK } from "./logo.js";
import { ACCENT, MUTED } from "./theme.js";

/** The top of the TUI: one line with the name and the folder, and the big name only while there is nothing else to show. */

const WORDMARK_COLS = Math.max(...WORDMARK.map((r) => r.length));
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

/** Text in a gradient, `span` letters per colour step. */
export const Gradient = ({ text, stops, span = 1, over = text.length }: { text: string; stops?: readonly (readonly number[])[]; span?: number; over?: number }) => (
  <>
    {Array.from({ length: Math.ceil(text.length / span) }, (_, j) => (
      <Text key={j} color={gradient((j * span) / Math.max(1, over - 1), stops)}>
        {text.slice(j * span, j * span + span)}
      </Text>
    ))}
  </>
);

const tilde = (p: string) => (p.startsWith(homedir()) ? `~${p.slice(homedir().length)}` : p);

const NOT_REPO = "Not a git repository. Mandrill keeps every change in git; type !git init to start.";

/** The header's rows: the line, a warning outside git, a blank. */
export const headerRows = (isRepo: boolean): number => (isRepo ? 2 : 3);

export function Header({ version, latest, root, model, isRepo, width }: { version: string; latest?: string | null; root: string; model: string; isRepo: boolean; width: number }) {
  return (
    <Box flexDirection="column" width={width} height={headerRows(isRepo)} paddingX={1}>
      <Box justifyContent="space-between" height={1}>
        <Box flexShrink={1} overflow="hidden">
          <Text wrap="truncate-end">
            <Text bold>
              <Gradient text="▌mandrill" />
            </Text>
            <Text color={MUTED}>
              {"  "}
              {tilde(root)}
            </Text>
          </Text>
        </Box>
        <Box flexShrink={0} paddingLeft={2}>
          <Text color={MUTED}>
            {model} · v{version}
            {latest && <Text color={ACCENT}> · {latest} is out: /update</Text>}
          </Text>
        </Box>
      </Box>
      {!isRepo && (
        <Text color="yellow" wrap="truncate-end">
          {NOT_REPO}
        </Text>
      )}
    </Box>
  );
}

const EXAMPLES: [string, string][] = [
  ["how does the login flow work?", "answered from the code"],
  ["fix the typo in the error message", "changed, then checked"],
  ["add rate limiting to the public API", "planned with you, then built in parallel"],
  ["look over my changes", "reviewed before you commit"],
];

/** An empty conversation: the name, what can be typed, and the last plan if there is one. */
export function Welcome({ width, height, plan }: { width: number; height: number; plan?: string }) {
  const big = width >= WORDMARK_COLS + 4 && height >= WORDMARK.length + 10;
  const col = Math.max(...EXAMPLES.map(([e]) => e.length)) + 5;
  const lines: ReactNode[] = [
    ...(big ? [...WORDMARK.map((row, i) => <Text key={i}><Gradient text={row} span={2} over={WORDMARK_COLS} /></Text>), <Text key="gap"> </Text>] : []),
    <Text key="say" bold>Say what you want. Mandrill works out whether to answer, change or plan.</Text>,
    <Text key="gap2"> </Text>,
    ...EXAMPLES.map(([e, what]) => (
      <Text key={e} wrap="truncate-end">
        <Text color={ACCENT}>❯ </Text>
        {e.padEnd(col)}
        <Text color={MUTED}>{what}</Text>
      </Text>
    )),
    ...(plan ? [<Text key="gap3"> </Text>, <Text key="plan" color={MUTED} wrap="truncate-end">{plan}</Text>] : []),
  ];
  return (
    <Box flexDirection="column" width={width} height={height} paddingLeft={2} justifyContent="center" overflow="hidden">
      {lines.slice(0, height)}
    </Box>
  );
}
