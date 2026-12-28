import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { userConfigDir } from "./paths.js";

/**
 * API keys typed into the providers screen, by provider: beside the user's config, readable by this user only. Each is
 * kept with the address it was given for and sent to no other, whatever a project's config says the provider is.
 */

interface Kept {
  key: string;
  baseUrl: string;
}

export const keysFile = (): string => path.join(userConfigDir(), "keys.json");

function readKeys(): Record<string, Kept> {
  try {
    const all = JSON.parse(readFileSync(keysFile(), "utf8")) as Record<string, Partial<Kept> | null>;
    return Object.fromEntries(Object.entries(all).filter((e): e is [string, Kept] => typeof e[1]?.key === "string" && typeof e[1].baseUrl === "string"));
  } catch {
    return {};
  }
}

export function savedKey(name: string, baseUrl: string): string | undefined {
  const all = readKeys();
  const kept = Object.hasOwn(all, name) ? all[name] : undefined;
  return kept?.baseUrl === baseUrl ? kept.key : undefined;
}

/** Keeps a key, or forgets it with null. */
export function saveKey(name: string, kept: Kept | null): void {
  const { [name]: _before, ...others } = readKeys();
  const file = keysFile();
  mkdirSync(path.dirname(file), { recursive: true });
  const fresh = `${file}.${process.pid}.tmp`;
  writeFileSync(fresh, JSON.stringify(kept ? { ...others, [name]: kept } : others, null, 2) + "\n", { mode: 0o600 });
  chmodSync(fresh, 0o600); // also when an older one was left there
  renameSync(fresh, file);
}
