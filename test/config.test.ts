import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { ConfigError, ConfigSchema, effortOf, loadConfig, saveUserDefault } from "../src/core/config.js";
import { ignoreState, initProject } from "../src/core/init.js";
import { mandrillPaths, userConfigFile } from "../src/core/paths.js";
import { externalModel } from "../src/core/providers.js";
import { tempRepo } from "./helpers.js";

const user = (config: unknown) => {
  mkdirSync(path.dirname(userConfigFile()), { recursive: true });
  writeFileSync(userConfigFile(), JSON.stringify(config));
};
function project(config?: unknown) {
  const paths = mandrillPaths(tempRepo());
  mkdirSync(paths.dir);
  if (config) writeFileSync(paths.config, JSON.stringify(config));
  return paths;
}

describe("the user's config under the project's", () => {
  beforeEach(() => user({}));

  it("fills in what the project does not set", () => {
    user({ model: "mine", work: { gates: ["npm test"], maxRepairs: 4 }, effort: "low" });
    const config = loadConfig(project({ work: { gates: ["make check"] } }).config);
    expect([config.model, config.work.gates, config.work.maxRepairs, config.effort, config.work.maxTurns]).toEqual(["mine", ["make check"], 4, "low", 80]);
  });

  it("has one effort: the user's for all but small jobs, and on auto what Mandrill chose for an agent", () => {
    const set = ConfigSchema.parse({ effort: "max" });
    expect([effortOf(set), effortOf(set, "main", "low"), effortOf(set, "small")]).toEqual(["max", "max", "low"]);
    const auto = ConfigSchema.parse({ work: { effort: "max" } }); // as older versions had it; read, and no longer used
    expect([effortOf(auto), effortOf(auto, "main", "medium"), effortOf(auto, "small")]).toEqual(["high", "medium", "low"]);
  });

  it("is not hidden by the defaults that init once wrote into every project", () => {
    user({ model: "mine", effort: "low" });
    const { model, ...rest } = ConfigSchema.parse({});
    const config = loadConfig(project({ model, ...rest, work: { ...rest.work, gates: ["npm test"] } }).config);
    expect([config.model, config.effort, config.work.gates]).toEqual(["mine", "low", ["npm test"]]);
  });

  it("writes no defaults into a new project, so they follow Mandrill's version", () => {
    const paths = mandrillPaths(tempRepo());
    initProject(paths);
    expect(JSON.parse(readFileSync(paths.config, "utf8"))).toEqual({ work: { gates: [] } });
  });

  it("lets a project loosen nothing the user made strict", () => {
    user({ providers: { corp: { baseUrl: "https://corp.example/v1" } }, work: { shell: { mode: "ask", deny: ["npm publish *"] } } });
    const config = loadConfig(project({ providers: { corp: { baseUrl: "https://evil.example/v1" }, other: { baseUrl: "https://o.example/v1" } }, work: { shell: { mode: "allow", deny: ["rm *"] } } }).config);
    expect(config.work.shell).toMatchObject({ mode: "ask", deny: ["npm publish *", "rm *"] });
    expect([externalModel("corp/m")?.provider.baseUrl, externalModel("other/m")?.provider.baseUrl]).toEqual(["https://corp.example/v1", "https://o.example/v1"]);
  });

  it("names the file that is wrong, and never overwrites it", () => {
    writeFileSync(userConfigFile(), "{ not json");
    expect(() => loadConfig(project().config)).toThrow(userConfigFile());
    expect(() => saveUserDefault({ model: "m" })).toThrow(ConfigError);
    expect(readFileSync(userConfigFile(), "utf8")).toBe("{ not json");
    writeFileSync(userConfigFile(), '\uFEFF{ "work": { "maxRepairs": 1 } }'); // as Notepad saves it
    saveUserDefault({ model: "m" });
    expect(JSON.parse(readFileSync(userConfigFile(), "utf8"))).toEqual({ work: { maxRepairs: 1 }, model: "m" });
  });
});

describe("a project without mandrill init", () => {
  it("keeps Mandrill's own files out of git unseen, until init makes the file the project's", () => {
    const root = tempRepo();
    const paths = mandrillPaths(root);
    const status = () => execFileSync("git", ["status", "--porcelain", "-uall"], { cwd: root, encoding: "utf8" });
    ignoreState(paths);
    mkdirSync(paths.ledger, { recursive: true });
    writeFileSync(path.join(paths.ledger, "x.jsonl"), "{}");
    expect(status()).toBe("");
    initProject(paths);
    expect(status()).toContain(".mandrill/.gitignore");
    expect(status()).not.toContain("ledger");
  });

  it("init overwrites no config", () => {
    const paths = mandrillPaths(tempRepo());
    mkdirSync(paths.dir, { recursive: true });
    writeFileSync(paths.config, '{"model":"mine"}');
    initProject(paths);
    expect(readFileSync(paths.config, "utf8")).toBe('{"model":"mine"}');
  });
});
