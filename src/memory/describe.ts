import path from "node:path";
import type { DescribeRunner } from "../agents/describe.js";
import { asJob } from "../agents/working.js";
import { effortOf, ConfigError, type MandrillConfig } from "../core/config.js";
import type { MandrillPaths } from "../core/paths.js";
import { planningMap } from "../graph/plan.js";
import { loadDescription, loadProject, redact, saveDescription } from "./store.js";

/** Has Chimp read the repository and write what the project is. Unlike a note it was asked for, so a failure is an error. */
export async function describe(
  paths: MandrillPaths,
  config: MandrillConfig,
  chimp: DescribeRunner,
  opts: { about?: string; signal?: AbortSignal; onEvent?: (e: string) => void; now?: () => Date } = {},
): Promise<string> {
  if (!config.memory.enabled) throw new ConfigError("The project memory is off (memory.enabled), so no agent would read the description.");
  opts.onEvent?.("Chimp is reading the project to describe it…");
  const { description, costUsd } = await asJob("chimp", "describing the project", () => chimp({
    cwd: paths.root,
    about: opts.about && redact(opts.about),
    previous: redact(loadDescription(paths)) || undefined,
    project: redact(loadProject(paths)) || undefined,
    repoMap: planningMap(paths, config.plan.mapBytes, opts.onEvent),
    model: config.memory.model ?? config.model,
    effort: effortOf(config, "small"),
    maxTurns: config.memory.describeTurns,
    signal: opts.signal,
  }));
  const text = redact(description);
  const file = saveDescription(paths, text, (opts.now ?? (() => new Date()))());
  opts.onEvent?.(`Saved in ${path.relative(paths.root, file)} ($${costUsd.toFixed(4)}). Edit it as you like; mandrill describe keeps what you write.`);
  return text;
}
