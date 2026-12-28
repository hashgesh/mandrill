import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { LookRunner } from "../src/agents/vervet.js";
import { loadConfig } from "../src/core/config.js";
import { mandrillPaths, userConfigFile } from "../src/core/paths.js";
import { addRules, changePermissions, readPermissions, removeRule } from "../src/core/permissions.js";
import { WriteGuard } from "../src/work/contract.js";
import { mayRun, type PermitOptions } from "../src/work/permit.js";
import { judgeCommand, permissions, type Asker, type ShellRules } from "../src/work/shell.js";
import { tempRepo } from "./helpers.js";

vi.stubEnv("XDG_STATE_HOME", mkdtempSync(path.join(tmpdir(), "mandrill-permissions-")));
const root = tempRepo();
const guard = new WriteGuard(root, ["**"]);
const judge = (command: string, r: Partial<ShellRules> = {}) => judgeCommand(command, guard, { mode: "ask", allow: [], deny: [], gates: [], ...r });

describe("allow, ask and deny", () => {
  it("puts deny before ask, and ask before allow", () => {
    const all = { allow: ["npm run *"], ask: ["npm run deploy *"], deny: ["npm run wipe *"] };
    expect(["npm run lint", "npm run deploy -- x", "npm run lint && npm run deploy", "npm run wipe"].map((c) => judge(c, all).kind)).toEqual(["allow", "ask", "ask", "refuse"]);
    for (const c of ["npm run deploy", "X=1; $(npm run deploy)"]) expect(judge(c, { ...all, mode: "allow" }), c).toEqual({ kind: "ask", rules: null, always: true });
    expect(judge("npm run wipe", { ...all, ask: ["npm run wipe"], mode: "allow" }).kind).toBe("refuse");
  });

  it("keeps the user's rules by project, the last word on a rule counting", () => {
    addRules(root, "allow", ["make x", "make y"]);
    addRules(root, "deny", ["make x"]);
    expect(readPermissions(root)).toEqual({ allow: ["make y"], ask: [], deny: ["make x"] });
    expect([removeRule(root, "make x"), removeRule(root, "make x")]).toEqual([true, false]);
    expect(permissions(root, null).rules()).toEqual(["make y"]);
  });

  it("puts them and the mode over the config; a project's config loosens nothing the user made strict", () => {
    const r = tempRepo();
    const { config, dir } = mandrillPaths(r);
    mkdirSync(dir, { recursive: true });
    mkdirSync(path.dirname(userConfigFile()), { recursive: true });
    writeFileSync(userConfigFile(), JSON.stringify({ work: { shell: { mode: "ask", ask: ["a"] } } }));
    writeFileSync(config, JSON.stringify({ work: { shell: { mode: "auto", ask: ["b"] } } }));
    expect(loadConfig(config).work.shell).toMatchObject({ mode: "ask", ask: ["a", "b"] });
    expect(loadConfig(config).work.shell.model).toBeUndefined();
    changePermissions(r, (now) => ({ ...now, mode: "auto", model: "small", deny: ["c"] }));
    expect(loadConfig(config).work.shell.model).toBe("small");
    expect(loadConfig(config).work.shell).toMatchObject({ mode: "auto", ask: ["a", "b"], deny: ["c"] });
  });
});

describe("auto mode", () => {
  const go = async (command: string, look: LookRunner | undefined, ask: Asker | null, o: { rules?: Partial<ShellRules>; mode?: PermitOptions["mode"] } = {}) =>
    mayRun(() => judge(command, { mode: "auto", ...o.rules }), { root, agent: "Capuchin", command, why: "to see", task: "t", mode: o.mode ?? "auto", model: "m", permissions: permissions(root, ask), look });
  const yes: Asker = async () => ({ allow: true });
  const says = (safe: boolean) => vi.fn<LookRunner>(async () => ({ safe, reason: "it uploads" }));

  it("runs what Vervet finds harmless, and asks about the rest with its reason", async () => {
    const ask = vi.fn(yes);
    expect(await go("make z", says(true), ask)).toBeNull();
    expect(ask).not.toHaveBeenCalled();
    expect(await go("make z", says(false), ask)).toBeNull();
    expect(ask.mock.calls[0]![0].why).toBe("to see · Vervet: it uploads");
    expect(await go("make z", says(false), null)).toMatch(/it uploads.*nobody can be asked/);
  });

  it("asks the user when Vervet fails", async () => {
    const ask = vi.fn(yes);
    await go("make z", async () => { throw new Error("no credit"); }, ask);
    expect(ask).toHaveBeenCalledOnce();
  });

  it("never lets Vervet speak on what a rule settles, nor in another mode", async () => {
    const look = says(true);
    expect(await go("make z", look, async () => ({ allow: false }), { rules: { ask: ["make *"] } })).toMatch(/said no/);
    expect(await go("make z", look, yes, { rules: { deny: ["make *"] } })).toMatch(/deny/);
    expect(await go("git push", look, yes)).toMatch(/Mandrill keeps the branch/);
    await go("make z", look, yes, { mode: "ask" });
    expect(look).not.toHaveBeenCalled();
  });
});
