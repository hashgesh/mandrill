import { mkdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import { ConfigSchema } from "../src/core/config.js";
import { mandrillPaths } from "../src/core/paths.js";
import { choose, route } from "../src/core/routing.js";
import { memoryAccess } from "../src/memory/access.js";
import { changeFact, facts } from "../src/memory/facts.js";
import type { LedgerEntry } from "../src/obs/ledger.js";
import { tempRepo } from "./helpers.js";

it("remembers user notes across sessions, redacts, edits and forgets", () => {
  const paths = mandrillPaths(tempRepo());
  const id = changeFact(paths, "add", ["decision", "Use Prisma token=123456789"], "ADR-3");
  const config = ConfigSchema.parse({});
  expect(facts(paths, "prisma")).toMatchObject([{ id, source: "ADR-3", text: "Use Prisma token=[redacted]" }]);
  expect(memoryAccess(paths, config)?.brief("Prisma")).toContain("ADR-3");
  expect(memoryAccess(paths, config)?.related({ query: "Prisma" })).toContain("Prisma");
  expect(memoryAccess(paths, ConfigSchema.parse({ memory: { enabled: false } }))).toBeUndefined();
  changeFact(paths, "edit", [id, "Use SQL"]);
  expect(memoryAccess(paths, config)?.recall("SQL")).toContain("Use SQL");
  expect(facts(paths, "Prisma")).toEqual([]);
  expect(() => changeFact(paths, "forget", ["../PROJECT.md"])).toThrow();
  changeFact(paths, "forget", [id]);
  expect(memoryAccess(paths, config)).toBeUndefined();
});

it("refuses invalid entries and symbolic directories", () => {
  const paths = mandrillPaths(tempRepo());
  expect(() => changeFact(paths, "add", ["invalid", "note"])).toThrow();
  mkdirSync(paths.memory, { recursive: true });
  symlinkSync(paths.root, path.join(paths.memory, "facts"), "junction");
  expect(() => changeFact(paths, "add", ["decision", "note"])).toThrow();
});

it("honors explicit models, task categories and config defaults", () => {
  const paths = mandrillPaths(tempRepo());
  const config = ConfigSchema.parse({ routing: { work: ["normal"], docs: ["small"], complex: ["large"], review: ["other"] }, review: { model: "pinned" } });
  route(config, paths.ledger, "update README");
  expect(config.work.model).toBe("small");
  expect(config.review.model).toBe("pinned");
  route(config, paths.ledger, "migration docs", "auto");
  expect(config.work.model).toBe("large");
  route(config, paths.ledger, "update README", "manual");
  expect(config.work.model).toBe("manual");
  expect(() => ConfigSchema.parse({ routing: { docs: [] } })).toThrow();
});

it("requires evidence and uses finished work results before price", () => {
  const entries: LedgerEntry[] = [];
  for (const model of ["small", "large"]) for (let i = 0; i < 3; i++) {
    const base = { v: 1 as const, ts: new Date().toISOString(), ctx: { runId: model + i }, costUsd: model === "small" ? 1 : 2, durationMs: 50 };
    entries.push({ ...base, type: "agent", agent: "capuchin", model, ok: true, turns: 1, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } });
    entries.push({ ...base, type: "work", status: model === "small" ? "failed" : "passed", attempts: 1, files: 1, reason: null });
  }
  expect(choose(["small", "large"], "work", entries.slice(0, 10))).toBe("small");
  expect(choose(["small", "large"], "work", entries)).toBe("large");
  for (const e of entries) if (e.type === "work") e.status = "passed";
  expect(choose(["large", "small"], "work", entries)).toBe("small");
});
