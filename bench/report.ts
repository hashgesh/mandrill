#!/usr/bin/env node
/** npm run bench:report -- results/a.json results/b.json [--out report.md]: one report from several runs. */
import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { renderReport, type BenchResult, type BenchSystem } from "./harness.js";
import { mandrillSystem, teamSystem } from "./systems.js";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { out: { type: "string" } } });
if (positionals.length === 0) {
  console.error("Usage: npm run bench:report -- <results.json>... [--out report.md]");
  process.exit(2);
}

const files = positionals.map((f) => JSON.parse(readFileSync(f, "utf8")) as { meta: { model: string; repeat: number; date: string }; results: BenchResult[] });
const models = [...new Set(files.map((f) => f.meta.model))];
if (models.length > 1) {
  console.error(`These files use different models (${models.join(", ")}); their numbers are not comparable.`);
  process.exit(2);
}
const known: Record<string, BenchSystem> = { mandrill: mandrillSystem(), team: teamSystem() };
const results = files.flatMap((f) => f.results);
const systems = [...new Set(results.map((r) => r.system))].map((n) => known[n] ?? { name: n, description: "(unknown system)", run: async () => ({}) });
const md = renderReport(results, {
  date: files.map((f) => f.meta.date).sort()[0] ?? "",
  model: models[0] ?? "",
  repeat: Math.max(...files.map((f) => f.meta.repeat)),
  systems,
});
if (values.out) writeFileSync(values.out, md);
else process.stdout.write(md);
