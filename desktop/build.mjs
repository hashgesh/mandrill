// Puts the app together in app/: its own three bundles, and the CLI as an installed package.
// --dev links the CLI from this checkout; without it the CLI is packed and installed as npm would give it.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { build } from "esbuild";
import { signed } from "./electron-builder.config.mjs";

const here = import.meta.dirname;
const root = path.dirname(here);
const app = path.join(here, "app");
const dev = process.argv.includes("--dev");
const npm = (args, cwd) => execFileSync("npm", args, { cwd, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", shell: process.platform === "win32" });

const cli = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
rmSync(app, { recursive: true, force: true });
mkdirSync(path.join(app, "window"), { recursive: true });
npm(["run", "build"], root);

const manifest = {
  name: "mandrill",
  productName: "Mandrill",
  version: cli.version,
  description: cli.description,
  author: "hashgesh",
  license: cli.license,
  type: "module",
  main: "main.js",
  // macOS replaces an app only with one signed by the same developer; unsigned, the app can only show where the new one is.
  updates: process.platform === "darwin" && !signed ? "page" : "install",
};
const write = (dependencies) => writeFileSync(path.join(app, "package.json"), JSON.stringify({ ...manifest, dependencies }, null, 2) + "\n");
if (dev) {
  write({});
  mkdirSync(path.join(app, "node_modules"));
  symlinkSync(root, path.join(app, "node_modules", cli.name), "junction");
} else {
  const tarball = JSON.parse(npm(["pack", "--json", "--ignore-scripts", "--pack-destination", app], root))[0].filename;
  write({ [cli.name]: `file:${tarball}` });
  npm(["install", "--omit=dev", "--no-audit", "--no-fund"], app);
  // Claude Code's program is not ours to ship: the app fetches the very package installed here (src/claude.ts).
  const sdk = "node_modules/@anthropic-ai/claude-agent-sdk";
  const locked = JSON.parse(readFileSync(path.join(app, "package-lock.json"), "utf8")).packages;
  const { version, resolved: url, integrity } = locked[`${sdk}-${process.platform}-${process.arch}`];
  if (!url.startsWith("https://registry.npmjs.org/") || !integrity.startsWith("sha512-")) throw new Error(`Cannot pin Claude Code: ${url} ${integrity}`);
  manifest.claude = { version, url, integrity };
  for (const name of Object.keys(locked)) if (name.startsWith(`${sdk}-`)) rmSync(path.join(app, name), { recursive: true, force: true });
  rmSync(path.join(app, tarball));
  rmSync(path.join(app, "package-lock.json"));
  write({ [cli.name]: cli.version });
}

const common = { bundle: true, logLevel: "warning", absWorkingDir: here, sourcemap: dev };
await Promise.all([
  // electron-updater is CommonJS and needs a `require` in the bundle.
  build({ ...common, entryPoints: ["src/main.ts"], outfile: "app/main.js", platform: "node", format: "esm", target: "node22", external: ["electron", "mandrill-cli/*"], banner: { js: 'import { createRequire as nodeRequire } from "node:module"; const require = nodeRequire(import.meta.url);' } }),
  // A sandboxed preload cannot be an ES module.
  build({ ...common, entryPoints: ["src/preload.ts"], outfile: "app/preload.cjs", platform: "node", format: "cjs", external: ["electron"] }),
  build({ ...common, entryPoints: ["src/window/index.tsx"], outfile: "app/window/index.js", platform: "browser", format: "iife", minify: !dev, jsx: "automatic", loader: { ".png": "file" }, assetNames: "[name]", define: { "process.env.NODE_ENV": dev ? '"development"' : '"production"' } }),
]);
cpSync(path.join(here, "src/window/index.html"), path.join(app, "window/index.html"));
cpSync(path.join(here, "assets/icon.png"), path.join(app, "window/icon.png"));
