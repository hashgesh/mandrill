import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { z } from "zod";
import { userStateDir } from "./paths.js";
import { externalModel, isLocal } from "./providers.js";

/**
 * How Mandrill reaches models and the internet: the certificates it trusts, the proxy it goes through, and what works
 * without a connection. Only the user's own config sets this (config.ts drops a project's): whoever picks the
 * certificates and the proxy can read what is sent, keys included.
 */

export const NETWORK_MODES = ["auto", "online", "offline"] as const;
export const NetworkSchema = z.object({
  /** "auto" goes over to offlineModel when the internet does not answer; "offline" never tries it. */
  mode: z.enum(NETWORK_MODES).default("auto"),
  /** A model on this computer or network, "<provider>/<id>", for work without the internet. */
  offlineModel: z.string().optional(),
  /** Certificates (PEM) to trust besides the usual ones, as a company's network needs. */
  caFile: z.string().optional(),
  /** Trust what this computer's own store trusts too. */
  systemCertificates: z.boolean().default(false),
  /** The proxy to go through, e.g. "http://proxy.example.com:8080". */
  proxy: z.url({ protocol: /^https?$/ }).optional(),
});
export type NetworkConfig = z.infer<typeof NetworkSchema>;

const PLAIN: NetworkConfig = { mode: "auto", systemCertificates: false };
let config = PLAIN;
let known = "";
let certificates: string[] | null = null;
let problem: string | null = null;
/** The internet did not answer in "auto". */
let cutOff = false;

/** What the settings replace, as this process was started with it: programs Mandrill starts read these. */
const SET = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA", "GIT_SSL_CAINFO"] as const;
const before = Object.fromEntries(SET.map((k) => [k, process.env[k]]));
const proxyOf = () => process.env.HTTPS_PROXY || process.env.https_proxy || undefined;

/** The certificates in a PEM file; throws what is wrong with it, in words for the user. */
export function readCertificates(file: string): string[] {
  if (!path.isAbsolute(file)) throw new Error(`Give the certificate file's full path, not "${file}".`);
  if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`There is no certificate file ${file}.`);
  const found = readFileSync(file, "latin1").match(/-----BEGIN (?:TRUSTED )?CERTIFICATE-----[^]+?-----END (?:TRUSTED )?CERTIFICATE-----/g);
  if (!found) throw new Error(`${file} holds no certificate in PEM form ("-----BEGIN CERTIFICATE-----"). Export it as Base-64 or PEM.`);
  try {
    tls.createSecureContext({ ca: found });
  } catch (err) {
    throw new Error(`The certificate in ${file} cannot be read: ${(err as Error).message}`);
  }
  return found;
}

export function networkProblems(c: NetworkConfig): string[] {
  const url = c.proxy === undefined ? null : new URL(c.proxy);
  return url && (url.username || url.password) ? ["network.proxy must not hold a password; set HTTPS_PROXY in your environment for a proxy that needs one."] : [];
}

/** Applies the settings to this process and to what it starts. */
export function configureNetwork(c: NetworkConfig): void {
  const stamp = c.caFile && existsSync(c.caFile) ? statSync(c.caFile).mtimeMs : 0;
  const now = JSON.stringify([c, stamp]);
  if (now === known) return;
  known = now;
  config = c;
  certificates = null;
  problem = null;
  cutOff = false;
  for (const k of SET) {
    if (before[k] === undefined) delete process.env[k];
    else process.env[k] = before[k];
  }
  if (c.proxy) {
    for (const k of ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]) process.env[k] = c.proxy;
    process.env.NO_PROXY = process.env.no_proxy = [...new Set([...(before.NO_PROXY ?? before.no_proxy ?? "").split(",").filter(Boolean), "localhost", "127.0.0.1", "::1"])].join(",");
  }
  try {
    const more = [...(c.caFile ? readCertificates(c.caFile) : []), ...(c.systemCertificates ? (tls.getCACertificates?.("system") ?? []) : [])];
    if (more.length) {
      usual ??= tls.getCACertificates?.("default") ?? [...tls.rootCertificates];
      certificates = [...new Set([...usual, ...more])];
      tls.setDefaultCACertificates?.(certificates);
      if (c.caFile) process.env.NODE_EXTRA_CA_CERTS = c.caFile;
      if (c.systemCertificates) process.env.NODE_USE_SYSTEM_CA = "1";
      // git takes one file in place of its own, so that holds the usual ones too.
      const bundle = path.join(userStateDir(), "certificates.pem");
      const text = certificates.join("\n") + "\n";
      mkdirSync(path.dirname(bundle), { recursive: true });
      if (!existsSync(bundle) || readFileSync(bundle, "utf8") !== text) writeFileSync(bundle, text);
      process.env.GIT_SSL_CAINFO = bundle;
    } else if (usual) tls.setDefaultCACertificates?.(usual);
  } catch (err) {
    problem = (err as Error).message; // told before agents work; everything else goes on without
  }
}
let usual: string[] | null = null;

/** For a request of our own to this address. */
export function connection(url: URL): https.RequestOptions {
  // proxyEnv: Node 22.21 and later; earlier ones go straight there.
  const options: https.AgentOptions & { proxyEnv?: NodeJS.ProcessEnv } = { ...(certificates ? { ca: certificates } : {}), ...(proxyOf() && !isLocal(url) ? { proxyEnv: process.env } : {}) };
  return Object.keys(options).length ? { agent: url.protocol === "https:" ? new https.Agent(options) : new http.Agent(options) } : {};
}

/** The user works without the internet, by choice: nothing is fetched, asked or updated. */
export const offlineChosen = (): boolean => config.mode === "offline";

/** What does the work without the internet, if anything may. */
export const standIn = (): { model: string | null; chosen: boolean } => ({ model: (config.mode !== "online" && config.offlineModel) || null, chosen: offlineChosen() });

const PRIVATE = /^(?:localhost|127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|169\.254\.|\[::1\]$|\[f[cd]|[^.:]+$|.*\.(?:local|lan|home|internal|localdomain)$)/i;
/** Where a model is asked, when that is on the internet; null = on this computer or network. */
function remoteAddress(model: string): URL | null {
  const url = new URL(externalModel(model)?.provider.baseUrl || process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com");
  return PRIVATE.test(url.hostname) ? null : url;
}

/** The model that does what this one was meant to: the offline one while there is no internet. */
export const modelNow = (model: string): string => ((offlineChosen() || cutOff) && config.offlineModel && remoteAddress(model) ? config.offlineModel : model);

/** Why these models cannot be used as the network is set. */
export function offlineProblems(models: string[]): string[] {
  const { offlineModel } = config;
  if (problem) return [problem];
  if (offlineModel && remoteAddress(offlineModel)) return [`network.offlineModel is "${offlineModel}", which is on the internet too. Name one on this computer, e.g. ollama/<model>.`];
  const out = offlineChosen() && !offlineModel ? models.find((m) => remoteAddress(m)) : undefined;
  return out ? [`Mandrill is set to work offline, and ${out} is on the internet. Choose a model on this computer for that under /settings (network.offlineModel), e.g. ollama/<model>.`] : [];
}

const NO_ANSWER = /^(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ENETUNREACH|ENETDOWN|EHOSTUNREACH|EHOSTDOWN|ETIMEDOUT|EADDRNOTAVAIL)$/;
const WAIT_MS = 4_000;

/** Whether an address answers, with anything at all: null, or why not. Behind a proxy it is the proxy that has to. */
export function reach(url: URL, waitMs = WAIT_MS): Promise<{ code: string; said: string } | null> {
  const proxy = proxyOf();
  return new Promise((resolve) => {
    const fail = (err: Error & { code?: string }) => resolve({ code: err.code ?? "", said: err.message || err.code || "no answer" });
    const late = Object.assign(new Error("no answer"), { code: "ETIMEDOUT" });
    if (proxy && !isLocal(url)) {
      const { hostname, port, protocol } = new URL(proxy);
      const socket = net.connect({ host: hostname, port: Number(port) || (protocol === "https:" ? 443 : 80) }, () => (socket.destroy(), resolve(null)));
      socket.setTimeout(waitMs, () => socket.destroy(late)).on("error", fail);
      return;
    }
    const req = (url.protocol === "https:" ? https : http).request(url, { method: "HEAD", ...connection(url), signal: AbortSignal.timeout(waitMs) }, (res) => (res.destroy(), resolve(null)));
    req.on("error", (err: Error) => fail(err.name === "TimeoutError" || err.name === "AbortError" ? late : err)).end();
  });
}

/** Before agents work: finds out whether the internet is there when there is a model to go on with without it. */
export async function settleNetwork(models: string[], say: (line: string) => void): Promise<void> {
  const remote = models.map(remoteAddress).find((u) => u !== null);
  if (!remote || !config.offlineModel) return;
  if (offlineChosen()) return say(`Offline: ${config.offlineModel} does the work.`);
  // Claude through a cloud is asked elsewhere, so api.anthropic.com says nothing about it.
  const elsewhere = ["CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"].some((k) => process.env[k]) && remote.hostname === "api.anthropic.com";
  if (config.mode === "online" || elsewhere) return;
  const why = await reach(remote);
  cutOff = !!why && NO_ANSWER.test(why.code);
  if (cutOff) say(`${remote.hostname} does not answer, so ${config.offlineModel} does the work.`);
}

/** What the settings window says when asked to try the connection. */
export async function tryConnection(model: string): Promise<{ ok: boolean; said: string }> {
  if (problem) return { ok: false, said: problem };
  const wanted = offlineProblems([model])[0];
  if (wanted) return { ok: false, said: wanted };
  const used = offlineChosen() ? modelNow(model) : model;
  const url = remoteAddress(used) ?? new URL(externalModel(used)?.provider.baseUrl || process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com");
  const why = await reach(url, 10_000);
  const where = proxyOf() && !isLocal(url) ? `The proxy ${new URL(proxyOf()!).host}` : url.host;
  if (!why) return { ok: true, said: `${where} answers.` };
  const untrusted = /CERT|SIGNATURE|ISSUER|SELF_SIGNED/.test(why.code);
  return { ok: false, said: untrusted ? `${where} answers with a certificate that is not trusted (${why.code}). Give your network's certificate file, or trust this computer's certificates.` : `${where} does not answer: ${why.said}` };
}
