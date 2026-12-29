import { Box, Text } from "ink";
import { labelWidth, layRows, TABS, type PanelRow, type Tab } from "./panel.js";
import { ACCENT, MUTED, ON_ACCENT, RUN_COLOR, STATUS_COLOR } from "./theme.js";

export interface PanelState {
  tab: Tab;
  rows: PanelRow[];
  scroll: number;
  /** The setting enter changes, among the "set" rows. */
  picked: number;
}

const BAR = 24;

function Row({ row, label, on }: { row: PanelRow; label: number; on: boolean }) {
  switch (row.kind) {
    case "gap":
      return <Text> </Text>;
    case "head":
      return (
        <Text bold wrap="truncate-end">
          {row.text}
        </Text>
      );
    case "warn":
      return (
        <Text color={STATUS_COLOR.blocked} wrap="truncate-end">
          ⚠ {row.text}
        </Text>
      );
    case "text":
      return <Text wrap="truncate-end">{row.text}</Text>;
    case "fact":
      return (
        <Text wrap="truncate-end">
          <Text bold>{(row.label ? `${row.label}:` : "").padEnd(label)}</Text>
          {row.value}
        </Text>
      );
    case "set":
      return (
        <Text color={on ? ACCENT : undefined} wrap="truncate-end">
          <Text bold>{`${row.label}:`.padEnd(label)}</Text>
          {row.value}
          {on && <Text color={MUTED}>  enter {{ model: "picks another", effort: "picks another", verbose: "switches", providers: "opens them", settings: "opens them" }[row.id]}</Text>}
        </Text>
      );
    case "bar": {
      const filled = row.share > 0 ? Math.max(1, Math.round(row.share * BAR)) : 0;
      return (
        <Text wrap="truncate-end">
          {row.label.padEnd(label)}
          <Text color={RUN_COLOR}>{"━".repeat(filled)}</Text>
          <Text color={MUTED} dimColor>
            {"─".repeat(BAR - filled)}
          </Text>
          {"  "}
          {row.value}
        </Text>
      );
    }
  }
}

export function Panel({ panel, width, height, room }: { panel: PanelState; width: number; height: number; room: number }) {
  const rows = layRows(panel.rows, width - 4);
  const label = labelWidth(panel.rows);
  const settings = rows.filter((r) => r.kind === "set");
  const start = Math.min(panel.scroll, Math.max(0, rows.length - room));
  const below = rows.length - start - room;
  return (
    <Box flexDirection="column" width={width} height={height} overflow="hidden">
      <Text color={ACCENT}>{"─".repeat(width)}</Text>
      <Box paddingX={2} height={1} flexShrink={0}>
        <Text wrap="truncate-end">
          {TABS.map((t) => (
            <Text key={t}>
              {t === panel.tab ? (
                <Text backgroundColor={ACCENT} color={ON_ACCENT} bold>{` ${t} `}</Text>
              ) : (
                <Text color={MUTED}>{` ${t} `}</Text>
              )}{" "}
            </Text>
          ))}
          <Text color={MUTED}> ←/→ or tab</Text>
        </Text>
      </Box>
      <Box flexDirection="column" paddingX={2} marginTop={1} height={room} flexShrink={0} overflow="hidden">
        {rows.slice(start, start + room).map((row, i) => (
          <Row key={i} row={row} label={label} on={row.kind === "set" && settings.indexOf(row) === panel.picked} />
        ))}
      </Box>
      <Box paddingX={2} marginTop={1} height={1} flexShrink={0}>
        <Text color={MUTED} wrap="truncate-end">
          esc closes
          {settings.length > 0 && " · ↑↓ pick a setting, enter changes it"}
          {start > 0 && ` · ↑ ${start} above`}
          {below > 0 && ` · ↓ ${below} below${settings.length ? " (PgDn)" : ""}`}
        </Text>
      </Box>
    </Box>
  );
}
