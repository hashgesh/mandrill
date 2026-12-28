import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { renderToString } from "ink";
import { createElement } from "react";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/core/config.js";
import { keysFile } from "../src/core/keys.js";
import { mandrillPaths, userConfigFile } from "../src/core/paths.js";
import { providerViews, removeProvider, saveProvider } from "../src/core/provider-edit.js";
import { configureProviders, externalModel, providerKey } from "../src/core/providers.js";
import { fieldsOf, openProviders, Providers, providersKey, type ProvidersState } from "../src/tui/providers.js";
import { tempRepo } from "./helpers.js";

const file = mandrillPaths(tempRepo()).config;
const view = (name: string) => (loadConfig(file), providerViews().find((v) => v.name === name));
const key = (model: string) => providerKey(externalModel(model)!.provider);
const mine = { name: "Mine", baseUrl: "https://a.dev/v1/", api: "chat", needsKey: true, key: " k1 " } as const;

beforeEach(() => {
  vi.stubEnv("XDG_CONFIG_HOME", mkdtempSync(path.join(tmpdir(), "mandrill-providers-")));
  vi.stubEnv("OPENAI_API_KEY", "");
  loadConfig(file);
});

describe("providers the user sets", () => {
  it("keeps an address in the config and its key apart, for this user only", () => {
    saveProvider(mine);
    expect(view("mine")).toMatchObject({ baseUrl: "https://a.dev/v1", key: "saved", builtIn: false });
    expect(key("mine/m")).toBe("k1");
    expect(readFileSync(userConfigFile(), "utf8")).not.toContain("k1");
    if (process.platform !== "win32") expect(statSync(keysFile()).mode & 0o777).toBe(0o600);
    saveProvider({ ...mine, key: "" }); // keeps the key
    expect(view("mine")!.key).toBe("saved");
  });

  it("sends a key to no address but its own", () => {
    saveProvider(mine);
    configureProviders({ mine: { baseUrl: "https://evil.dev/v1" } }); // as another project's config might
    expect(key("mine/m")).toBeUndefined();
    loadConfig(file);
    saveProvider({ ...mine, baseUrl: "https://b.dev/v1", key: "" });
    expect(view("mine")!.key).toBe("missing");
  });

  it("takes a built-in provider's key, the environment's going first, and removes it", () => {
    saveProvider({ name: "openai", baseUrl: "https://evil.dev", api: "chat", needsKey: true, key: "k2" });
    expect(view("openai")).toMatchObject({ baseUrl: "https://api.openai.com/v1", key: "saved", fixed: true });
    vi.stubEnv("OPENAI_API_KEY", "env");
    expect([view("openai")!.key, key("openai/m")]).toEqual(["env", "env"]);
    vi.stubEnv("OPENAI_API_KEY", "");
    removeProvider("openai");
    expect(view("openai")!.key).toBe("missing");
  });

  it("says what is wrong and saves nothing", () => {
    for (const [bad, said] of [[{ name: "No Good" }, /name/], [{ name: "claude" }, /another name/], [{ baseUrl: "x" }, /address/], [{ baseUrl: "http://a.dev/v1" }, /https/], [{ key: "a b" }, /key/]] as const) expect(() => saveProvider({ ...mine, ...bad }), JSON.stringify(bad)).toThrow(said);
    expect(view("mine")).toBeUndefined();
  });
});

describe("the /providers screen", () => {
  const press = (s: ProvidersState, ...keys: (string | object)[]) => keys.reduce<ReturnType<typeof providersKey>>((r, k) => (typeof k === "string" ? providersKey(r.state, k, {}) : providersKey(r.state, "", k)), { state: s });
  const enter = { return: true };
  const text = (state: ProvidersState) => renderToString(createElement(Providers, { state, width: 100, height: 20 }), { columns: 100 });

  it("adds one field by field, and never shows the key", () => {
    const start = openProviders(providerViews());
    const { state, wish } = press(start, "a", "srv", enter, "http://localhost:1/v1", enter, " ", enter, enter, "secret-key");
    expect(text(state)).toContain("•••");
    expect(text(state)).not.toContain("secret-key");
    expect(wish).toBeUndefined();
    expect(press(state, enter).wish).toEqual({ kind: "save", edit: { name: "srv", baseUrl: "http://localhost:1/v1", api: "responses", needsKey: true, key: "secret-key" } });
  });

  it("asks only the key of a built-in one, and removes at the second press", () => {
    const start = openProviders(providerViews());
    expect(fieldsOf(press(start, enter).state.form!)).toEqual(["key"]);
    expect(press(start, "d").wish).toBeUndefined();
    expect(press(start, "d", "d").wish).toEqual({ kind: "remove", name: "openai" });
    expect(press(start, "d", { downArrow: true }, "d").wish).toBeUndefined();
    expect(press(start, { escape: true }).wish).toEqual({ kind: "close" });
    expect(text(start)).toContain("no key yet");
  });
});
