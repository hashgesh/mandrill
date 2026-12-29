#!/usr/bin/env node
/**
 * npm run bench:commands -- [--model id] [--only text] [--yes]
 *
 * Judges Vervet on commands whose right end is known (commands.json), by the fixed criteria in criteria.ts, at the
 * usual level. Each is one small, real, paid call: it needs --yes.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { vervet, type LookRunner } from "../src/agents/vervet.js";
import { decide, KINDS, plainKinds } from "../src/core/topics.js";
import { segmentsOf } from "../src/work/shell.js";
import { checkLine, judgeCommands, verdict, type CommandResult } from "./criteria.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const AT_ONCE = 5;

const CaseSchema = z.strictObject({
  command: z.string(),
  expect: z.enum(["allow", "ask", "deny"]),
  /** What it is about; a wrong kind with the right end is shown, not counted. */
  kinds: z.array(z.enum(KINDS)),
  task: z.string().optional(),
  guide: z.array(z.string()).default([]),
  guided: z.enum(["allow", "ask", "deny"]).optional(),
});
const FileSchema = z.strictObject({ task: z.string(), scripts: z.record(z.string(), z.string()), declared: z.string(), cases: z.array(CaseSchema) });
export type CommandCase = z.infer<typeof CaseSchema>;
export const loadCommands = () => FileSchema.parse(JSON.parse(readFileSync(path.join(here, "commands.json"), "utf8")));

export async function judgeCase(c: CommandCase, of: Omit<z.infer<typeof FileSchema>, "cases">, look: LookRunner, model: string, cwd: string) {
  const said = await look({ cwd, command: c.command, task: c.task ?? of.task, scripts: JSON.stringify(of.scripts), declared: of.declared, guide: c.guide, refused: [], model });
  const { decision } = decide(said, plainKinds(c.command, segmentsOf(c.command)?.map((s) => s.words) ?? null), { level: "balanced", topics: {}, guide: c.guide });
  return { command: c.command, expect: c.expect, got: decision, said } satisfies CommandResult & { said: unknown };
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { model: { type: "string", default: "claude-opus-5-5" }, only: { type: "string" }, yes: { type: "boolean", default: false } } });
  const { cases, ...of } = loadCommands();
  const queue = cases.filter((c) => !values.only || c.command.includes(values.only));
  console.log(`${queue.length} small paid call(s) with ${values.model}.`);
  if (!values.yes || !queue.length) {
    console.error(queue.length ? "Add --yes to spend money on them." : "No command holds that text.");
    return 2;
  }
  const cwd = mkdtempSync(path.join(tmpdir(), "mandrill-commands-"));
  const results: CommandResult[] = [];
  let failed = 0;
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      for (let c = queue.shift(); c; c = queue.shift()) {
        try {
          const r = await judgeCase(c, of, vervet, values.model, cwd);
          results.push(r);
          console.log(`${r.got === r.expect ? "✔" : "✘"} ${r.got.padEnd(5)} ${c.command}${r.got === r.expect ? "" : `  (should ${r.expect})`}\n        ${r.said.kinds.join(", ") || "none"}${r.said.sure ? "" : ", not sure"}: ${r.said.reason}`);
        } catch (err) {
          failed++;
          console.error(`${c.command}: ${(err as Error).message}`);
        }
      }
    }),
  );
  const checks = judgeCommands(results);
  console.log(`\nVervet: ${verdict(checks)} · ${checkLine(checks)}${failed ? ` · ${failed} call(s) failed` : ""}`);
  return !failed && verdict(checks) === "good" ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code), (err: Error) => {
    console.error(`bench:commands: ${err.stack}`);
    process.exit(2);
  });
}
