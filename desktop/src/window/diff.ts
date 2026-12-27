/** A file's hunks, as `git diff` writes them, as rows to draw. */

export interface DiffRow {
  kind: "same" | "added" | "removed" | "hunk" | "note";
  old: number | null;
  new: number | null;
  text: string;
}

export function diffRows(patch: string): DiffRow[] {
  const rows: DiffRow[] = [];
  let before = 0;
  let after = 0;
  if (!patch) return rows;
  for (const line of patch.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/.exec(line);
    const text = line.slice(1).replace(/\r$/, "");
    if (hunk) {
      before = Number(hunk[1]);
      after = Number(hunk[2]);
      rows.push({ kind: "hunk", old: null, new: null, text: hunk[3]! });
    } else if (line[0] === "+") rows.push({ kind: "added", old: null, new: after++, text });
    else if (line[0] === "-") rows.push({ kind: "removed", old: before++, new: null, text });
    else if (line[0] === "\\") rows.push({ kind: "note", old: null, new: null, text: text.trim() });
    else rows.push({ kind: "same", old: before++, new: after++, text });
  }
  return rows;
}
