import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { z } from "zod";
import type { MandrillPaths } from "../core/paths.js";
import { renderPlanMarkdown } from "./render.js";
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
/** A plan the user has not approved yet: draft.json, which listGraphs and mandrill run do not see. */
export const saveDraft = (paths: MandrillPaths, g: Graph) => writeJson(path.join(graphDir(paths, g.id), "draft.json"), g);

/** Saves a plan as graph.json with its plan.md, replacing its draft. */
export function savePlan(paths: MandrillPaths, g: Graph): void {
  saveGraph(paths, g);
  writeFileSync(path.join(graphDir(paths, g.id), "plan.md"), renderPlanMarkdown(g));
  rmSync(path.join(graphDir(paths, g.id), "draft.json"), { force: true });
}

export function loadDraft(paths: MandrillPaths, id: string): Graph {
  const file = path.join(graphDir(paths, id), "draft.json");
  if (!existsSync(file)) throw new GraphStoreError(`No draft plan "${id}".`);
  return readJson(file, GraphSchema, "Draft plan");
}

/** A saved plan, else a draft of that id; `draft` says which. */
export function loadAnyPlan(paths: MandrillPaths, id: string): { graph: Graph; draft: boolean } {
  return existsSync(path.join(graphDir(paths, id), "graph.json")) ? { graph: loadGraph(paths, id), draft: false } : { graph: loadDraft(paths, id), draft: true };
}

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

/** Plan ids, newest first. (Drafts and single-node `mandrill do` runs have no graph.json and are skipped.) */
export function listGraphs(paths: MandrillPaths): string[] {
  if (!existsSync(paths.graphs)) return [];
  // Ids are names, so the order comes from createdAt; an unreadable plan sorts last.
  const created = (id: string) => {
    try {
      return Date.parse((JSON.parse(readFileSync(path.join(paths.graphs, id, "graph.json"), "utf8")) as { createdAt?: string }).createdAt ?? "") || 0;
    } catch {
      return 0;
    }
  };
  return readdirSync(paths.graphs)
    .filter((d) => existsSync(path.join(paths.graphs, d, "graph.json")))
    .map((id) => ({ id, at: created(id) }))
    .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1))
    .map((p) => p.id);
}
