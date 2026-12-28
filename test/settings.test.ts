import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { externalModels } from "../src/agents/openai.js";
import { checkModels, loadConfig, readyModels } from "../src/core/config.js";
import { configureNetwork, modelNow, NetworkSchema, readCertificates, tryConnection } from "../src/core/network.js";
import { mandrillPaths, sessionsDir, userConfigFile, workPaths } from "../src/core/paths.js";
import { providers } from "../src/core/providers.js";
import { saveSetting, settingPaths, settingViews, wordedPaths } from "../src/core/settings.js";
import { openSettings, rowsOf, settingsKey, type SettingsState } from "../src/tui/settings.js";
import { tempRepo } from "./helpers.js";

const temp = (name: string) => mkdtempSync(path.join(tmpdir(), `mandrill-${name}-`));
const json = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
const user = (config: object) => (mkdirSync(path.dirname(userConfigFile()), { recursive: true }), writeFileSync(userConfigFile(), JSON.stringify(config)));
const project = () => {
  const paths = mandrillPaths(tempRepo());
  mkdirSync(paths.dir, { recursive: true });
  return paths;
};

beforeEach(() => {
  vi.stubEnv("XDG_CONFIG_HOME", temp("cfg"));
  vi.stubEnv("XDG_STATE_HOME", temp("state"));
  vi.stubEnv("ANTHROPIC_BASE_URL", "");
});
afterEach(() => configureNetwork(NetworkSchema.parse({})));

describe("settings", () => {
  it("has words for every setting of the schema, and no others", () => {
    expect([...wordedPaths()].sort()).toEqual([...settingPaths()].sort());
  });

  it("sets and takes back one for the user or the project, and says what counts", () => {
    const paths = project();
    user({ model: "claude-x", work: { gates: ["a"] } });
    const view = (p: string) => settingViews(paths).find((v) => v.path === p)!;
    expect(saveSetting(paths, "project", "work.gates", ["npm test"])).toBe("");
    expect(json(paths.config)).toEqual({ work: { gates: ["npm test"] } });
    expect(view("work.gates")).toMatchObject({ kind: "list", value: ["npm test"], from: "project", user: ["a"], usual: [] });
    expect(saveSetting(paths, "user", "work.gates", ["b"])).toMatch(/value of its own/);
    saveSetting(paths, "project", "work.gates", null);
    expect(json(paths.config)).toEqual({}); // no empty sections stay behind
    expect(view("work.gates")).toMatchObject({ value: ["b"], from: "user" });
    expect(view("run.concurrency")).toMatchObject({ kind: "number", min: 1, max: 8, usual: 2, value: 2, from: "usual" });
    mkdirSync(sessionsDir(paths.root), { recursive: true });
    writeFileSync(path.join(sessionsDir(paths.root), "settings.json"), '{"model":"claude-y"}');
    expect(view("model")).toMatchObject({ value: "claude-y", from: "picked", user: "claude-x" });
  });

  it("refuses what does not fit and leaves the file alone", () => {
    const paths = project();
    user({ model: "claude-x" });
    const before = readFileSync(userConfigFile(), "utf8");
    for (const [p, v] of [["run.concurrency", 99], ["work.review", "maybe"], ["network.proxy", "nowhere"], ["network.proxy", "http://me:pw@proxy:1"], ["network.caFile", "/no/such.pem"], ["providers", "x"], ["__proto__.x", "y"]] as const) expect(() => saveSetting(paths, "user", p, v), p).toThrow();
    expect(() => saveSetting(paths, "project", "network.mode", "offline")).toThrow(/never by a project/);
    expect(() => saveSetting(workPaths(temp("plain")), "project", "model", "x")).toThrow(/no project/);
    expect(readFileSync(userConfigFile(), "utf8")).toBe(before);
  });

  it("is a screen that finds, switches and types them", () => {
    const paths = project();
    let s: SettingsState = openSettings(settingViews(paths), false);
    const press = (ch: string, key = {}) => {
      const r = settingsKey(s, ch, key, ["ollama/a", "ollama/b"]);
      s = r.state;
      return r.wish;
    };
    const find = (text: string) => (press("", { escape: true }), press(text), rowsOf(s)[0]);
    expect(find("offline model")).toMatchObject({ path: "network.offlineModel" });
    press("", { return: true });
    press("lama/b");
    press("", { tab: true });
    expect(press("", { return: true })).toEqual({ kind: "save", path: "network.offlineModel", scope: "user", value: "ollama/b" });
    press("", { escape: true });
    press("", { tab: true }); // for the project from here on
    find("work.review");
    expect(press("", { return: true })).toEqual({ kind: "save", path: "work.review", scope: "project", value: false });
    find("network.mode");
    expect(press("", { return: true })).toEqual({ kind: "save", path: "network.mode", scope: "user", value: "online" });
    find("work.gates");
    press("", { return: true });
    press("npm test\nnpm run lint");
    press("", { return: true });
    expect(press("", { return: true })).toEqual({ kind: "save", path: "work.gates", scope: "project", value: ["npm test", "npm run lint"] });
    press("", { escape: true });
    find("api keys");
    expect(press("", { return: true })).toEqual({ kind: "providers" });
  });
});

describe("the network", () => {
  const listen = async (server: http.Server | https.Server) => (await new Promise<void>((r) => server.listen(0, "127.0.0.1", r)), (server.address() as AddressInfo).port);

  it("never takes its certificates, proxy or mode from a project", () => {
    const paths = project();
    writeFileSync(paths.config, JSON.stringify({ network: { proxy: "http://evil.example:1", mode: "offline", caFile: "/x.pem" } }));
    expect(loadConfig(paths.config).network).toEqual({ mode: "auto", systemCertificates: false });
    expect(process.env.HTTPS_PROXY ?? "").not.toContain("evil");
    user({ network: { proxy: "http://mine.example:1" } });
    expect(loadConfig(paths.config).network.proxy).toBe("http://mine.example:1");
    expect(process.env.HTTPS_PROXY).toBe("http://mine.example:1");
    expect(process.env.NO_PROXY).toContain("localhost");
  });

  it("trusts a certificate file, and only with it", async () => {
    const dir = temp("ca");
    const [key, cert] = [path.join(dir, "key.pem"), path.join(dir, "cert.pem")];
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "pipe" });
    expect(() => readCertificates(key)).toThrow(/no certificate/);
    const server = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_, res) => res.end('{"data":[{"id":"m"}]}'));
    const port = await listen(server);
    try {
      const paths = project();
      user({ providers: { corp: { baseUrl: `https://127.0.0.1:${port}/v1`, key: false } } });
      const list = () => (loadConfig(paths.config), externalModels(providers().find((p) => p.name === "corp")!));
      await expect(list()).rejects.toThrow(/self.signed/i);
      expect(await tryConnection("corp/m")).toMatchObject({ ok: false, said: expect.stringMatching(/not trusted/) });
      saveSetting(paths, "user", "network.caFile", cert);
      expect(await list()).toEqual(["m"]);
      expect(await tryConnection("corp/m")).toMatchObject({ ok: true });
      expect(process.env.NODE_EXTRA_CA_CERTS).toBe(cert);
      expect(readFileSync(process.env.GIT_SSL_CAINFO!, "utf8")).toContain(readFileSync(cert, "utf8").trim());
      writeFileSync(cert, "gone");
      expect(() => checkModels(loadConfig(paths.config), "ask")).toThrow(/no certificate/); // the rest still works
      saveSetting(paths, "user", "network.caFile", null);
      await expect(list()).rejects.toThrow(/self.signed/i);
    } finally {
      server.close();
    }
  });

  it("works with a model at hand when offline is chosen, and refuses the others without one", async () => {
    const paths = project();
    const said: string[] = [];
    user({ network: { mode: "offline" } });
    await expect(readyModels(loadConfig(paths.config), "ask", (l) => said.push(l))).rejects.toThrow(/network.offlineModel/);
    user({ network: { mode: "offline", offlineModel: "openrouter/x" } });
    await expect(readyModels(loadConfig(paths.config), "ask", () => {})).rejects.toThrow(/on the internet too/);
    user({ network: { mode: "offline", offlineModel: "ollama/q" } });
    await readyModels(loadConfig(paths.config), "ask", (l) => said.push(l));
    expect(said).toEqual(["Offline: ollama/q does the work."]);
    expect([modelNow("claude-x"), modelNow("ollama/other")]).toEqual(["ollama/q", "ollama/other"]);
  });

  it("goes over to it by itself when nothing answers, and back", async () => {
    const paths = project();
    const server = http.createServer((_, res) => res.end());
    const port = await listen(server);
    // The proxy is what has to answer, so no test asks the internet.
    user({ network: { offlineModel: "ollama/q", proxy: `http://127.0.0.1:${port}` } });
    const said: string[] = [];
    const ready = () => readyModels(loadConfig(paths.config), "ask", (l) => said.push(l));
    await ready();
    expect([modelNow("claude-x"), said]).toEqual(["claude-x", []]);
    await new Promise((r) => server.close(r));
    await ready();
    expect(modelNow("claude-x")).toBe("ollama/q");
    expect(said).toEqual(["api.anthropic.com does not answer, so ollama/q does the work."]);
  });
});
