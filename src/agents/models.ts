import { externalModels } from "./openai.js";
import { supportedModels } from "./sdk.js";
import { offlineChosen } from "../core/network.js";
import { isLocal, providerKey, providers, type Provider } from "../core/providers.js";
import type { ModelChoice } from "../tui/commands.js";

/** The models to choose from, of Claude and of every other provider. Asks no model anything. */

/** Each source by itself, so that one that is slow or down does not hold up the rest. */
export interface ModelSource {
  name: string;
  /** Why it has none to offer before it is asked; null = it can be asked. */
  missing: string | null;
  list: () => Promise<ModelChoice[]>;
}

/** Ids that are plainly not for conversation; every other one is offered, since providers do not say which take tools. */
const NOT_CHAT = /embed|whisper|\btts\b|dall-e|moderation|transcribe|realtime|audio|image|sora|imagen|\bveo\b/i;

const external = (p: Provider): ModelSource => ({
  name: p.name,
  missing: offlineChosen() && !isLocal(new URL(p.baseUrl)) ? "Mandrill works offline (/settings)" : providerKey(p) === undefined ? `add its key with /providers, or set ${p.keyEnv}` : null,
  list: async () =>
    (await externalModels(p).catch((err: Error) => {
      throw new Error(/ECONNREFUSED/.test(err.message) ? `does not answer at ${p.baseUrl}` : err.message.replace(`${p.name}: `, ""));
    })).filter((id) => !NOT_CHAT.test(id)).map((id) => ({ value: `${p.name}/${id}`, displayName: `${p.name}/${id}`, description: "" })),
});

/** The sources as the config last loaded names them. */
export const modelSources = (cwd: string): ModelSource[] => [{ name: "claude", missing: offlineChosen() ? "Mandrill works offline (/settings)" : null, list: () => supportedModels(cwd) }, ...providers().map(external)];
