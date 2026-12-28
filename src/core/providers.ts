import { z } from "zod";
import { savedKey } from "./keys.js";

/**
 * Model providers other than Claude. A model is named "<provider>/<model id>", e.g. "openai/gpt-5.6" or
 * "openrouter/qwen/qwen3-coder", wherever a model can be set; anything else is Claude's and goes to the
 * Agent SDK. All of them speak one of two OpenAI wire formats, which src/agents/openai.ts implements.
 *
 * A config file belongs to a repository, which may be someone else's. So it can never name the environment
 * variable a key is read from, nor point a built-in provider's key at another address: a provider the config
 * adds reads its key only from MANDRILL_<NAME>_API_KEY, which nobody has set by accident.
 */

/** USD per million tokens. */
const PriceSchema = z.strictObject({
  input: z.number().min(0),
  output: z.number().min(0),
  /** Tokens served from the provider's prompt cache; absent = the input price. */
  cacheRead: z.number().min(0).optional(),
});

export const ProviderSchema = z.strictObject({
  /** The API's root, e.g. "http://localhost:8000/v1". Required for a provider that is not built in. */
  baseUrl: z.url({ protocol: /^https?$/ }).optional(),
  /** The wire format: "chat" = /chat/completions, "responses" = /responses. */
  api: z.enum(["chat", "responses"]).optional(),
  /** Whether it needs an API key. */
  key: z.boolean().optional(),
  /** Prices by model id; without one a call's cost is counted as $0 and marked as unknown. */
  prices: z.record(z.string(), PriceSchema).optional(),
});
export type ProviderConfig = z.infer<typeof ProviderSchema>;

export const ProvidersSchema = z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), ProviderSchema);

export interface Provider {
  name: string;
  baseUrl: string;
  api: "chat" | "responses";
  /** The environment variable that holds the key; null = needs none. */
  keyEnv: string | null;
  /** The API reports what a call cost. */
  reportsCost: boolean;
  prices: Record<string, z.infer<typeof PriceSchema>>;
}

const builtIn = (name: string, baseUrl: string, keyEnv: string | null, more: Partial<Provider> = {}): Provider => ({
  name, baseUrl, keyEnv, api: "chat", reportsCost: false, prices: {}, ...more,
});
const BUILT_IN = new Map(
  [
    // Its newer models take tools only through the Responses API.
    builtIn("openai", "https://api.openai.com/v1", "OPENAI_API_KEY", { api: "responses" }),
    builtIn("openrouter", "https://openrouter.ai/api/v1", "OPENROUTER_API_KEY", { reportsCost: true }),
    builtIn("gemini", "https://generativelanguage.googleapis.com/v1beta/openai", "GEMINI_API_KEY"),
    builtIn("deepseek", "https://api.deepseek.com/v1", "DEEPSEEK_API_KEY"),
    builtIn("ollama", "http://localhost:11434/v1", null),
  ].map((p) => [p.name, p]),
);

export const isLocal = (url: URL) => ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

/** What is wrong with a config's providers, beyond what the schema checks. */
export function providerProblems(config: Record<string, ProviderConfig>): string[] {
  const problems: string[] = [];
  for (const [name, c] of Object.entries(config)) {
    const known = BUILT_IN.get(name);
    if (known?.keyEnv && (c.baseUrl !== undefined || c.api !== undefined || c.key !== undefined)) {
      problems.push(`providers.${name} is built in; only its prices can be set. Give another endpoint another name.`);
      continue;
    }
    if (!known && !c.baseUrl) problems.push(`providers.${name} needs a baseUrl (built in are ${[...BUILT_IN.keys()].join(", ")}).`);
    if (!c.baseUrl) continue;
    const url = new URL(c.baseUrl);
    if (url.username || url.password || url.search || url.hash) problems.push(`providers.${name}.baseUrl must be a plain address, without credentials or parameters.`);
    if ((c.key ?? !known) && url.protocol !== "https:" && !isLocal(url)) {
      problems.push(`providers.${name}.baseUrl must use https, since a key is sent to it; set "key": false if it needs none.`);
    }
  }
  return problems;
}

let configured = BUILT_IN;

/** Sets the config's providers for this process, beside the built-in ones. */
export function configureProviders(config: Record<string, ProviderConfig>): void {
  configured = new Map(BUILT_IN);
  for (const [name, c] of Object.entries(config)) {
    const base = BUILT_IN.get(name);
    const keyed = c.key ?? (base ? base.keyEnv !== null : true);
    configured.set(name, {
      name,
      baseUrl: (c.baseUrl ?? base?.baseUrl ?? "").replace(/\/+$/, ""),
      api: c.api ?? base?.api ?? "chat",
      keyEnv: keyed ? (base?.keyEnv ?? `MANDRILL_${name.toUpperCase().replaceAll("-", "_")}_API_KEY`) : null,
      reportsCost: base?.reportsCost ?? false,
      prices: c.prices ?? {},
    });
  }
}

export const providers = (): Provider[] => [...configured.values()];

/** The provider a model name asks for and its id there; null = Claude, through the Agent SDK. */
export function externalModel(model: string): { provider: Provider; id: string } | null {
  const slash = model.indexOf("/");
  const provider = slash > 0 ? configured.get(model.slice(0, slash)) : undefined;
  return provider ? { provider, id: model.slice(slash + 1) } : null;
}

export const isBuiltIn = (name: string): boolean => BUILT_IN.has(name);

/** The key to send, or undefined when the provider needs one and there is none. "" = needs none. The environment goes before a saved one. */
export const providerKey = (p: Provider): string | undefined => (p.keyEnv === null ? "" : process.env[p.keyEnv]?.trim() || savedKey(p.name, p.baseUrl));
export const keySource = (p: Provider): "env" | "saved" | null => (p.keyEnv && process.env[p.keyEnv]?.trim() ? "env" : providerKey(p) ? "saved" : null);
/** A key as status lines tell of it. */
export const keyNote = (p: Provider): string => (p.keyEnv === null ? "needs no key" : { env: `${p.keyEnv} is set`, saved: "its key is saved", none: `${p.keyEnv} is not set` }[keySource(p) ?? "none"]);

/** Why agents could not use these models, found before any of them has run. Empty when they can. */
export function modelProblems(models: string[]): string[] {
  const problems = new Set<string>();
  for (const model of models) {
    const ext = externalModel(model);
    if (ext && !ext.id) problems.add(`Model "${model}" names a provider but no model.`);
    else if (ext && providerKey(ext.provider) === undefined) problems.add(`Model "${model}" needs an API key: add it with /providers, or set ${ext.provider.keyEnv}.`);
    // A gateway behind ANTHROPIC_BASE_URL may use names like these itself; Bedrock's hold colons or dots.
    else if (!ext && /^[a-z][a-z0-9-]*\//.test(model) && !process.env.ANTHROPIC_BASE_URL) {
      problems.add(`Model "${model}": there is no provider "${model.split("/")[0]}". Known: ${[...configured.keys()].join(", ")}; add others with /providers, or under "providers" in the config.`);
    }
  }
  return [...problems];
}
