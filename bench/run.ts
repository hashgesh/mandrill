#!/usr/bin/env node
/**
 * npm run bench -- [--tasks a,b] [--systems mandrill,team] [--repeat 1] [--model id]
 *                  [--out bench/results] [--work-root dir] [--self-check] [--yes]
 *                  [--config '{"review":{"model":"…"}}'] [--index]
 *
 * Runs real agents and spends real money: it prints the run matrix and asks
 * first unless --yes. --self-check spends nothing: it proves every task's hidden
 * tests fail on the fixture and pass with the reference solution.
 * --config is merged over Mandrill's config for every run (e.g. a cheaper model for
 * one agent); --index makes Mandrill index the repository with Tarsier first.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { BenchError, loadTasks, renderReport, runBench, selfCheck, summarizeBench, type BenchResult, type BenchSystem } from "./harness.js";
import { mandrillSystem, teamSystem } from "./systems.js";

const here = path.dirname(fileURLToPath(import.meta.url));

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      tasks: { type: "string" },
      systems: { type: "string", default: "mandrill,team" },
      repeat: { type: "string", default: "1" },
      model: { type: "string", default: "claude-opus-5-5" },
      out: { type: "string", default: path.join(here, "results") },
      "work-root": { type: "string" },
      "self-check": { type: "boolean", default: false },
      yes: { type: "boolean", default: false },
      config: { type: "string" },
      index: { type: "boolean", default: false },
    },
  });
  let config: Record<string, unknown> | undefined;
  if (values.config) {
    try {
      config = JSON.parse(values.config) as Record<string, unknown>;
    } catch (err) {
      throw new BenchError(`--config is not valid JSON: ${(err as Error).message}`);
    }
    if (typeof config !== "object" || config === null || Array.isArray(config)) throw new BenchError("--config must be a JSON object.");
  }
  const SYSTEMS: Record<string, () => BenchSystem> = {
    mandrill: () => mandrillSystem(undefined, { config, index: values.index }),
    team: () => teamSystem(),
  };
  const tasks = loadTasks(path.join(here, "tasks"), values.tasks?.split(",").map((s) => s.trim()).filter(Boolean));
  const workRoot = values["work-root"] ?? mkdtempSync(path.join(tmpdir(), "mandrill-bench-"));

  if (values["self-check"]) {
    let ok = true;
    for (const t of tasks) {
      const r = await selfCheck(t, path.join(workRoot, "self-check", t.id));
      const good = r.fixtureFails && r.solutionPasses;
      ok &&= good;
      console.log(`${good ? "✔" : "✘"} ${t.id}: fixture ${r.fixtureFails ? "fails" : "PASSES (tests too weak)"}, solution ${r.solutionPasses ? "passes" : `FAILS ${r.detail}`}`);
    }
    return ok ? 0 : 1;
  }

  const names = values.systems.split(",").map((s) => s.trim());
  const unknown = names.filter((n) => !SYSTEMS[n]);
  if (unknown.length) throw new BenchError(`Unknown system(s): ${unknown.join(", ")}. Known: ${Object.keys(SYSTEMS).join(", ")}.`);
  const systems = names.map((n) => (SYSTEMS[n] as () => BenchSystem)());
  const repeat = Number(values.repeat);
  if (!Number.isInteger(repeat) || repeat < 1) throw new BenchError("--repeat must be a positive integer.");

  const runs = tasks.length * systems.length * repeat;
  console.log(`Benchmark: ${tasks.map((t) => t.id).join(", ")} × ${names.join(", ")} × ${repeat} = ${runs} run(s) with ${values.model}.`);
  console.log(`Agents run with real API calls (the baseline also with shell access) in ${workRoot}.`);
  if (!values.yes) {
    if (!process.stdin.isTTY) throw new BenchError("Not a terminal, so cannot ask. Re-run with --yes to spend money on these runs.");
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question("Start? [y/N] ");
    rl.close();
    if (!/^y(es)?$/i.test(answer.trim())) return 0;
  }

  const ac = new AbortController();
  process.once("SIGINT", () => {
    console.error("\nStopping after the current run; the report covers the runs finished so far.");
    ac.abort();
  });

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  mkdirSync(values.out, { recursive: true });
  const jsonPath = path.join(values.out, `${stamp}.json`);
  const results: BenchResult[] = [];
  const variant = [values.config && `config ${values.config}`, values.index && "indexed first"].filter(Boolean).join(", ") || undefined;
  const meta = { date: new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC", model: values.model, repeat, systems, variant };
  const save = () => writeFileSync(jsonPath, JSON.stringify({ meta: { ...meta, systems: names }, results }, null, 2) + "\n");

  await runBench({
    tasks,
    systems,
    repeat,
    workRoot,
    archiveDir: path.join(values.out, "records", stamp),
    model: values.model,
    signal: ac.signal,
    onEvent: (l) => console.error(l),
    onResult: (r) => {
      results.push(r);
      save(); // after every run, so an interrupted benchmark keeps its results
    },
  });

  const mdPath = path.join(values.out, `${stamp}.md`);
  writeFileSync(mdPath, renderReport(results, meta));
  console.log("");
  for (const s of summarizeBench(results)) {
    console.log(
      `${s.system.padEnd(9)} ${s.passed}/${s.runs} passed · mean $${s.meanCostUsd.toFixed(2)} · per pass ${s.costPerPassUsd === null ? "—" : `$${s.costPerPassUsd.toFixed(2)}`} · median ${s.medianWallMs === null ? "—" : `${Math.round(s.medianWallMs / 1000)}s`}`,
    );
  }
  console.log(`\nReport: ${mdPath}\nData:   ${jsonPath}`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(`bench: ${err instanceof BenchError ? err.message : (err as Error).stack}`);
    process.exit(2);
  },
);
