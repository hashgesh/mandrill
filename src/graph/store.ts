import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { z } from "zod";
import type { MandrillPaths } from "../core/paths.js";
import { GraphSchema, GraphStateSchema, type Graph, type GraphState } from "./schema.js";

export class GraphStoreError extends Error {}

export function graphDir(paths: MandrillPaths, id: string): string {
  return path.join(paths.graphs, id);
}

function writeJson(file: string, data: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n");
  renameSync(tmp, file);
}

function readJson<T>(file: string, schema: z.ZodType<T>, what: string): T {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new GraphStoreError(`Cannot read ${what} ${file}: ${(err as Error).message}`);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new GraphStoreError(`${what} ${file} has an unexpected shape.`);
  return parsed.data;
}

export const saveGraph = (paths: MandrillPaths, g: Graph) => writeJson(path.join(graphDir(paths, g.id), "graph.json"), g);
export const saveState = (paths: MandrillPaths, s: GraphState) => writeJson(path.join(graphDir(paths, s.graphId), "state.json"), s);

export function loadGraph(paths: MandrillPaths, id: string): Graph {
  const file = path.join(graphDir(paths, id), "graph.json");
  if (!existsSync(file)) throw new GraphStoreError(`No plan "${id}". Run mandrill status to list plans.`);
  return readJson(file, GraphSchema, "Plan");
}

export function loadState(paths: MandrillPaths, id: string): GraphState | null {
  const file = path.join(graphDir(paths, id), "state.json");
  return existsSync(file) ? readJson(file, GraphStateSchema, "Run state") : null;
}

/** Plan ids, newest first. (Single-node `mandrill do` runs have no graph.json and are skipped.) */
export function listGraphs(paths: MandrillPaths): string[] {
  if (!existsSync(paths.graphs)) return [];
  return readdirSync(paths.graphs)
    .filter((d) => existsSync(path.join(paths.graphs, d, "graph.json")))
    .sort()
    .reverse();
}
