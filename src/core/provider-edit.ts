import { updateUserConfig, type Json } from "./config.js";
import { saveKey } from "./keys.js";
import { isBuiltIn, keySource, providers, type Provider } from "./providers.js";

/** What the providers screens of the TUI and the desktop app show and change. A key goes in here and never comes out. */

export interface ProviderView {
  name: string;
  baseUrl: string;
  api: Provider["api"];
  needsKey: boolean;
  /** Where its key is: the environment, saved by the user, nowhere yet, or not needed. */
  key: "env" | "saved" | "missing" | "none";
  keyEnv: string | null;
  builtIn: boolean;
  /** Whether its address can be changed: a built-in one's with a key cannot. */
  fixed: boolean;
}

export interface ProviderEdit {
  name: string;
  baseUrl: string;
  api: Provider["api"];
  needsKey: boolean;
  /** A new key; empty keeps what there is. */
  key: string;
}

/** The providers as the config last loaded has them. */
export const providerViews = (): ProviderView[] =>
  providers().map((p) => ({
    name: p.name,
    baseUrl: p.baseUrl,
    api: p.api,
    needsKey: p.keyEnv !== null,
    key: p.keyEnv === null ? "none" : (keySource(p) ?? "missing"),
    keyEnv: p.keyEnv,
    builtIn: isBuiltIn(p.name),
    fixed: isBuiltIn(p.name) && p.keyEnv !== null,
  }));

const entries = (c: Json): Json => (typeof c.providers === "object" && c.providers !== null ? (c.providers as Json) : {});

/** Saves a provider for this user's every project. Throws what is wrong with it, in words for the user. */
export function saveProvider(edit: ProviderEdit): void {
  const name = edit.name.trim().toLowerCase();
  const key = edit.key.trim();
  if (!/^[a-z][a-z0-9-]*$/.test(name)) throw new Error("Give it a name of small letters, digits and dashes, e.g. my-server.");
  if (name === "claude") throw new Error("Claude is there already; give this one another name.");
  if (/[^\x21-\x7e]/.test(key)) throw new Error("The key holds a space or a character no key has; paste it again.");
  const known = providers().find((p) => p.name === name);
  if (known && isBuiltIn(name) && known.keyEnv !== null) {
    if (key) saveKey(name, { key, baseUrl: known.baseUrl });
    return;
  }
  const baseUrl = edit.baseUrl.trim().replace(/\/+$/, "");
  if (!URL.canParse(baseUrl) || !/^https?:$/.test(new URL(baseUrl).protocol)) throw new Error("Give its address, e.g. http://localhost:8000/v1.");
  updateUserConfig((c) => {
    const all = entries(c);
    const before = Object.hasOwn(all, name) ? (all[name] as Json) : {};
    return { ...c, providers: { ...all, [name]: { ...before, baseUrl, api: edit.api, key: edit.needsKey } } };
  });
  if (key && edit.needsKey) saveKey(name, { key, baseUrl });
  // One given for another address is not sent to this one.
  else if (!edit.needsKey || known?.baseUrl !== baseUrl) saveKey(name, null);
}

/** Takes out what the user set for a provider, its key included. A built-in one stays, as it came. */
export function removeProvider(name: string): void {
  updateUserConfig((c) => {
    const { [name]: _gone, ...others } = entries(c);
    return { ...c, providers: others };
  });
  saveKey(name, null);
}
