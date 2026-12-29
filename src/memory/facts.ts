import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { MandrillPaths } from "../core/paths.js";
import { redact } from "./store.js";

const Fact = z.object({
  id: z.uuid(),
  category: z.enum(["architecture", "decision", "convention", "mistake", "preference", "solution"]),
  text: z.string().trim().min(1).max(1000),
  source: z.string().trim().min(1).max(200),
  at: z.iso.datetime(),
});
type Fact = z.infer<typeof Fact>;

function directory(paths: MandrillPaths): string {
  const dir = path.join(paths.memory, "facts");
  for (const part of [paths.dir, paths.memory, dir]) {
    if (existsSync(part) && !lstatSync(part).isDirectory()) throw new Error("Expected a real directory: " + part);
  }
  return dir;
}

export function facts(paths: MandrillPaths, query = ""): Fact[] {
  const dir = directory(paths);
  if (!existsSync(dir)) return [];
  const result: Fact[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const file = path.join(dir, name);
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || stat.size > 16384) continue;
      const fact = Fact.parse(JSON.parse(readFileSync(file, "utf8")));
      if (name !== fact.id + ".json") continue;
      fact.text = redact(fact.text);
      fact.source = redact(fact.source);
      if (formatFact(fact).toLowerCase().includes(query.toLowerCase())) result.push(fact);
    } catch {
      continue; // A partial merge should not break recall.
    }
  }
  return result.sort((a, b) => b.at.localeCompare(a.at));
}

export function formatFact(f: Fact): string {
  return `[${f.category}] ${f.text} (${f.source}, ${f.at.slice(0, 10)})`;
}

/** Caller holds the project memory lock. Only user entries are editable. */
export function changeFact(paths: MandrillPaths, action: "add" | "edit" | "forget", args: string[], source?: string): string {
  const dir = directory(paths);
  const [key, ...words] = args;
  const previous = action === "add" ? undefined : facts(paths).find((f) => f.id === key);
  if (action !== "add" && !previous) throw new Error("Unknown memory id. See mandrill memory list.");
  if (action === "forget" && previous) {
    if (words.length || source !== undefined) throw new Error("Expected only the memory id.");
    unlinkSync(path.join(dir, previous.id + ".json"));
    return previous.id;
  }
  const parsed = Fact.safeParse({
    id: previous?.id ?? randomUUID(), category: previous?.category ?? key,
    text: redact(words.join(" ")), source: redact(source ?? previous?.source ?? "user"),
    at: new Date().toISOString(),
  });
  if (!parsed.success) throw new Error("Expected a valid category or id, text (1–1000 characters) and optional source (1–200 characters).");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, parsed.data.id + ".json");
  const tmp = file + "." + randomUUID() + ".tmp";
  writeFileSync(tmp, JSON.stringify(parsed.data, null, 2) + "\n", { flag: "wx" });
  renameSync(tmp, file);
  return parsed.data.id;
}
