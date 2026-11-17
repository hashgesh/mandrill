/** Parses CSV text into an array of rows, each an array of string fields. */
export function parseCsv(text) {
  if (typeof text !== "string") throw new TypeError("parseCsv: text must be a string");
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.map((line) => line.split(",").map((f) => (f.startsWith('"') && f.endsWith('"') ? f.slice(1, -1) : f)));
}
