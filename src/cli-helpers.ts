import type { Command } from "commander";

/** A boolean flag's value only when given on the command line, so config can decide otherwise. */
export function explicitFlag(cmd: Command, name: string, value: boolean): boolean | undefined {
  return cmd.getOptionValueSource(name) === "cli" ? value : undefined;
}

/** Repeatable option: each occurrence takes exactly one value. */
export function collect(value: string, previous: string[] | undefined): string[] {
  return [...(previous ?? []), value];
}
