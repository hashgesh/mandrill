import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, net, Notification, session, shell, type MenuItemConstructorOptions } from "electron";
import updater from "electron-updater";
import { modelSources } from "mandrill-cli/dist/agents/models.js";
import { loadConfig, type MandrillConfig } from "mandrill-cli/dist/core/config.js";
import { CHECKOUT, holderOf } from "mandrill-cli/dist/core/lock.js";
import { offlineChosen, standIn, tryConnection } from "mandrill-cli/dist/core/network.js";
import { workPaths, type MandrillPaths } from "mandrill-cli/dist/core/paths.js";
import { providerViews, removeProvider, saveProvider } from "mandrill-cli/dist/core/provider-edit.js";
import { isLight, themeOf, USUAL_THEME, type Theme } from "mandrill-cli/dist/core/theme.js";
import { addTheme, allThemes, currentTheme, removeTheme, saveTheme, themeFile } from "mandrill-cli/dist/core/theme-store.js";
import { saveSetting, settingViews, type Scope, type Value } from "mandrill-cli/dist/core/settings.js";
import { branchNow, hasBranch } from "mandrill-cli/dist/graph/git.js";
import { loadState } from "mandrill-cli/dist/graph/store.js";
import { summarize } from "mandrill-cli/dist/graph/troop.js";
import { agentFor } from "mandrill-cli/dist/graph/crew.js";
import { menuItems, PICKS_PLUGIN, picksModel, type ModelChoice } from "mandrill-cli/dist/tui/commands.js";
import { askingIn, Conversation, helpText, testProvider } from "mandrill-cli/dist/tui/conversation.js";
import { doSnapshot } from "mandrill-cli/dist/tui/graph.js";
import { TABS, type Tab } from "mandrill-cli/dist/tui/panel.js";
import type { SessionInfo } from "mandrill-cli/dist/tui/session.js";
import { CLAUDE_ENV } from "mandrill-cli/dist/agents/sdk.js";
import { changesIn, commit, countChanges } from "./changes.js";
import { ClaudeProgram, type ClaudePackage } from "./claude.js";
import { shellEnv } from "./env.js";
import { noticeFor } from "./notice.js";
import type { Entry, PermissionAnswer, Project, Said, SettingsOf } from "./shared.js";
import { Updates } from "./update.js";

/** The main process: a window for each folder, and the conversation it shows. */

const load = createRequire(import.meta.url);
const CLI = load.resolve("mandrill-cli/dist/bin.js");
const { name: packageName, version } = load("mandrill-cli/package.json") as { name: string; version: string };
const PAGE = path.join(import.meta.dirname, "window", "index.html");

/** Commands of the terminal's: the app comes with an installer, and has a status bar instead of the status line. */
const NOT_HERE = ["update", "statusline"];
const HELP = helpText([
  "Keys: enter sends, shift+enter starts a new line · ctrl+enter sends at once while Mandrill works · ↑↓ history · ctrl+g plan · ctrl+d changes · ctrl+o more or less detail · shift+tab plan mode · esc interrupts",
], NOT_HERE);

/** How long changes gather before a window is told. */
const TELL_MS = 40;
const MAX_RECENT = 12;

class Desk {
  talk: Conversation | null = null;
  private sent: Entry[] = [];
  private session = "";
  private sessions: SessionInfo[] = [];
  private telling: NodeJS.Timeout | null = null;
  private off = () => {};
  private before: Project | null = null;
  private notice: Notification | null = null;
  /** The window of its settings, while that is open. */
  settings: BrowserWindow | null = null;

  constructor(readonly window: BrowserWindow) {}

  open(folder: string): void {
    const paths = workPaths(folder);
    const model = loadConfig(paths.config).model; // fails here, before anything is replaced, on a config that cannot be read
    this.close();
    const talk = new Conversation({
      paths,
      packageName,
      version,
      model,
      cli: { command: process.execPath, args: [CLI], env: { ELECTRON_RUN_AS_NODE: "1" } },
      ownInstaller: true,
      statusBar: true,
      help: HELP,
      onPanel: (tab) => this.send("panel", tab),
      onProviders: () => this.send("providers", null),
      onSettings: () => openSettings(this),
      onThemes: () => openSettings(this, "Look"),
      onTheme: () => dress(),
      onQuit: () => this.window.close(),
      onDraft: (text) => this.send("draft", text),
    });
    this.talk = talk;
    this.sessions = talk.sessions();
    this.off = talk.subscribe(this.tellSoon);
    talk.start();
    this.window.setTitle(path.basename(paths.root));
    remember(paths.root);
    this.tell(true);
  }

  close(): void {
    this.off();
    if (this.telling) clearTimeout(this.telling);
    this.telling = null;
    this.talk?.stop();
    this.talk = null;
    this.before = null;
  }

  send(channel: string, value: unknown): void {
    if (!this.window.isDestroyed()) this.window.webContents.send(channel, value);
  }

  /** Says outside the window what waits for its user, when they are looking elsewhere. */
  private notify(project: Project, last: Entry | undefined): void {
    const said = noticeFor(this.before, project, last?.kind === "bad", Date.now());
    this.before = project;
    if (!said || this.window.isDestroyed() || this.window.isFocused()) return;
    this.window.flashFrame(true);
    if (!Notification.isSupported()) return;
    this.notice?.close();
    this.notice = new Notification({ title: said.title, body: said.body, silent: false }); // held on to, or its click is lost
    this.notice.on("click", () => {
      if (this.window.isDestroyed()) return;
      if (this.window.isMinimized()) this.window.restore();
      this.window.show();
      this.window.focus();
    });
    this.notice.show();
  }
  /** The user is here: nothing is left to say outside. */
  seen(): void {
    this.window.flashFrame(false);
    this.notice?.close();
    this.notice = null;
  }

  /** What was last sent of the project: only what changed since goes to the window. */
  private told: Project | null = null;
  /** The shown plan's branch as git last said, and whether it is being asked now. */
  private known: { plan: string; branch: Project["branch"] } = { plan: "", branch: null };
  private looking = false;
  private lookAgain = false;
  /** The shown plan's branch, and what it can be merged into: a finished plan, when nothing runs. Git is not waited for: the window is told when it has answered. */
  private branch(): Project["branch"] {
    const { snap, busy, isRepo } = this.talk!.state;
    const { root } = this.talk!.o.paths;
    if (!isRepo || !snap?.state || busy) {
      this.known = { plan: "", branch: null }; // work may change it
      return null;
    }
    const plan = snap.graph.id;
    const done = summarize(snap.state).done && snap.state.finalReview?.passed !== false;
    if (this.looking) this.lookAgain = true;
    else void this.lookForBranch(root, plan, done);
    return this.known.plan === plan ? this.known.branch : null;
  }
  private async lookForBranch(root: string, plan: string, done: boolean): Promise<void> {
    this.looking = true;
    this.lookAgain = false;
    const { talk } = this;
    const [there, into] = await Promise.all([hasBranch(root, `mandrill/${plan}`), done ? branchNow(root) : null]);
    this.looking = false;
    if (talk !== this.talk) return void this.tellSoon();
    const branch = there ? { into: into === `mandrill/${plan}` ? null : into } : null;
    const news = JSON.stringify({ plan, branch }) !== JSON.stringify(this.known);
    this.known = { plan, branch };
    if (news || this.lookAgain) this.tellSoon();
  }
  private tellSoon = () => {
    if (this.talk) this.telling ??= setTimeout(() => this.tell(), TELL_MS);
  };

  /** Tells the window what is new; `all` after it was loaded or given another folder. */
  tell(all = false): void {
    if (this.telling) clearTimeout(this.telling);
    this.telling = null;
    if (!this.talk) return;
    const { entries, session: id, snap, fastDo, planning, busy, ...s } = this.talk.state;
    const from = all || id !== this.session || entries.length < this.sent.length || entries[this.sent.length - 1] !== this.sent.at(-1) ? 0 : this.sent.length;
    if (all || from < entries.length || id !== this.session) this.send("said", { from, entries: entries.slice(from) } satisfies Said);
    // Listing conversations reads them all; only a new one changes what the list shows.
    if (id !== this.session || (entries.length > 0 && !this.sessions.some((x) => x.id === id))) this.sessions = this.talk.sessions();
    this.sent = entries;
    this.session = id;
    const shown = fastDo?.steps.length && busy ? { ...doSnapshot(fastDo.task, fastDo.steps), steps: true } : snap && { ...snap, steps: false };
    const { root } = this.talk.o.paths;
    const project: Project = {
      root,
      name: path.basename(root) || root,
      model: s.model,
      verbose: s.verbose,
      models: s.models,
      busy,
      working: s.working,
      crew: s.crew,
      steers: s.steers,
      graphShown: s.graphShown,
      permit: s.permit,
      isRepo: s.isRepo,
      standIn: standIn(),
      session: id,
      plans: s.plans,
      sessions: this.sessions,
      graph: shown && { ...shown, workers: Object.fromEntries(shown.graph.nodes.map((n) => [n.id, agentFor(shown.graph, n.id)?.name ?? ""])) },
      branch: this.branch(),
      asking: askingIn({ question: s.question, planning }) ?? null,
      bar: s.bar,
      writing: s.writing,
      thought: s.thought,
      todo: s.todo,
      queued: s.queued,
      hurries: s.hurries,
      recapping: s.recapping,
      asides: s.asides,
      aside: s.aside,
      mode: s.mode,
      stage: planning?.stage === "reviewing" || planning?.stage === "following" ? planning.stage : null,
      apart: planning?.stage === "following" && !!planning.apart,
    };
    // Unchanged parts stay the window's own, so that it need not draw them again.
    const { told } = this;
    const news = all || !told ? project : Object.fromEntries(Object.entries(project).filter(([k, v]) => { const was = told[k as keyof Project]; return v !== was && JSON.stringify(v) !== JSON.stringify(was); }));
    this.told = project;
    this.send("project", news satisfies Partial<Project>);
    this.notify(project, entries.findLast((e) => e.kind === "bad" || e.kind === "ok" || e.kind === "answer"));
  }
}

const desks = new Map<number, Desk>();

// ---- updates --------------------------------------------------------------------

const { updates: how, claude: claudePackage } = load(path.join(app.getAppPath(), "package.json")) as { updates: "install" | "page"; claude?: ClaudePackage };
const updates = new Updates(updater.autoUpdater, how, (update) => {
  for (const desk of desks.values()) desk.send("update", update);
}, path.join(app.getPath("userData"), "update.json"));
app.on("will-quit", () => updates.quitting());

function update(): void {
  const ready = updates.found;
  if (!ready) return;
  if (ready.how === "page") return void shell.openExternal(`https://github.com/hashgesh/mandrill/releases/tag/v${encodeURIComponent(ready.version)}`);
  if ([...desks.values()].some((d) => d.talk?.working)) {
    const stay = dialog.showMessageBoxSync({
      type: "question",
      message: "Mandrill is still working.",
      detail: "Restarting stops it. Left alone, the new version is installed when you quit.",
      buttons: ["Keep working", "Stop and restart"],
      defaultId: 0,
      cancelId: 0,
    });
    if (stay === 0) return;
  }
  for (const desk of desks.values()) desk.close(); // else its window would ask again and hold up the restart
  updates.install();
}

/** The proxy is for this app's own downloads too; and none is made while the user works offline. */
function offlineChanged(): void {
  const { network } = ownConfig() ?? {};
  const rules = network?.proxy ? { proxyRules: network.proxy, proxyBypassRules: "<local>" } : { mode: "system" as const };
  void session.defaultSession.setProxy(rules);
  void updater.autoUpdater.netSession.setProxy(rules);
  if (!offlineChosen()) void claude.get();
}
function ownConfig(): MandrillConfig | null {
  try {
    return loadConfig(workPaths(homedir()).config);
  } catch {
    return null; // told where a folder is opened
  }
}

/** Asked for from the menu, so it answers whatever it finds. */
async function lookForUpdate(): Promise<void> {
  const said = await updates.look();
  if (updates.found) {
    const { version: newer, how } = updates.found;
    const { response } = await dialog.showMessageBox({ message: `Mandrill ${newer} is ${how === "install" ? "ready to install" : "available"}.`, buttons: [how === "install" ? "Restart now" : "Show it", "Later"], defaultId: 0, cancelId: 1 });
    if (response === 0) update();
  } else await dialog.showMessageBox({ message: said });
}

// ---- Claude Code's program ----------------------------------------------------------

const claude = new ClaudeProgram(path.join(app.getPath("userData"), "claude"), claudePackage, (url, init) => (process.env.NODE_EXTRA_CA_CERTS ? fetch : net.fetch)(url, init), (state) => {
  tellPath();
  for (const desk of desks.values()) {
    desk.send("claude", state);
    if (state.state === "ready" && desk.talk?.state.models) void desk.talk.loadModels(); // looked at without Claude's
  }
});
/** The CLI, and the Agent SDK in this process, read it from the environment. */
const tellPath = () => claude.path && (process.env[CLAUDE_ENV] = claude.path);

// ---- folders opened before -----------------------------------------------------

const recentFile = () => path.join(app.getPath("userData"), "recent.json");
function recent(): string[] {
  try {
    const all: unknown = JSON.parse(readFileSync(recentFile(), "utf8"));
    return Array.isArray(all) ? all.filter((f): f is string => typeof f === "string" && existsSync(f)) : [];
  } catch {
    return [];
  }
}
function remember(folder: string): void {
  try {
    mkdirSync(path.dirname(recentFile()), { recursive: true });
    writeFileSync(recentFile(), JSON.stringify([folder, ...recent().filter((f) => f !== folder)].slice(0, MAX_RECENT)));
  } catch {
    // The list is a convenience.
  }
}

const isFolder = (p: string) => statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;

async function openFolder(desk: Desk, folder?: string): Promise<string | null> {
  const picked = folder ?? (await dialog.showOpenDialog(desk.window, { title: "Open a project folder", properties: ["openDirectory", "createDirectory"] })).filePaths[0];
  if (!picked) return null;
  if (!isFolder(picked)) return `There is no folder ${picked}.`;
  // Work under way keeps its window.
  if (desk.talk?.working) {
    newWindow(picked);
    return "";
  }
  try {
    desk.open(picked);
    return "";
  } catch (err) {
    return (err as Error).message;
  }
}

// ---- what a window may ask for --------------------------------------------------

const text = (v: unknown): string => {
  if (typeof v !== "string") throw new Error("expected text");
  return v;
};
const answer = (v: unknown): PermissionAnswer => {
  const a = v as { allow?: unknown; remember?: unknown; note?: unknown } | null;
  if (a?.allow === true) return { allow: true, ...(a.remember === true || a.remember === "topic" ? { remember: a.remember } : {}) };
  return { allow: false, ...(typeof a?.note === "string" && a.note.trim() ? { note: a.note.trim() } : {}) }; // anything unclear is a no
};
const tab = (v: unknown): Tab => {
  const t = TABS.find((x) => x === v);
  if (!t) throw new Error("no such panel");
  return t;
};

const inside = (root: string, file: string): string | null => {
  const rel = path.relative(root, file);
  return rel && !path.isAbsolute(rel) && rel.split(path.sep)[0] !== ".." ? rel.split(path.sep).join("/") : null;
};
const texts = (v: unknown): string[] => {
  if (!Array.isArray(v)) throw new Error("expected a list");
  return v.map(text);
};
async function commitChanges(desk: Desk, value: unknown): Promise<string> {
  const { message, files } = (value ?? {}) as { message?: unknown; files?: unknown };
  if (!desk.talk) throw new Error("no folder is open");
  if (desk.talk.working) throw new Error("Mandrill is at work; commit when it is done.");
  const { root } = desk.talk.o.paths;
  if (holderOf(desk.talk.o.paths, CHECKOUT)) throw new Error("Another Mandrill is changing files here; commit when it is done.");
  const wanted = new Set(texts(files));
  // Only what git says is changed; a renamed file takes its old name along.
  const changed = (await changesIn(root)).files.filter((f) => wanted.has(f.path));
  return commit(root, text(message), changed.flatMap((f) => (f.from === undefined ? [f.path] : [f.from, f.path])));
}

/** Without a folder open, the settings are the user's own. */
const settingsPaths = (desk: Desk): MandrillPaths => desk.talk?.o.paths ?? { ...workPaths(homedir()), plain: true };
const settingValue = (v: unknown): Value | null => (Array.isArray(v) ? texts(v) : v === null || ["string", "boolean"].includes(typeof v) || Number.isFinite(v) ? (v as Value | null) : text(v));
function saveOwn(scope: Scope, name: string, value: Value | null): { ok: boolean; said: string } {
  try {
    return { ok: true, said: saveSetting({ ...workPaths(homedir()), plain: true }, scope, name, value) };
  } catch (err) {
    return { ok: false, said: (err as Error).message };
  }
}

/** What went wrong, or "". */
function tried(act: () => void): string {
  try {
    act();
    return "";
  } catch (err) {
    return (err as Error).message;
  }
}

const themeNow = () => currentTheme(workPaths(homedir()).config);
function useTheme(desk: Desk, id: string | null): void {
  const { ok, said } = desk.talk ? desk.talk.saveSetting("user", "theme", id) : saveOwn("user", "theme", id);
  if (!ok) throw new Error(said);
  trying = false;
  dress();
}
/** Puts the theme in use, or one tried on, on every window. */
let dressed = "";
let trying = false;
function dress(theme: Theme = themeNow()): void {
  const as = JSON.stringify(theme);
  if (as === dressed) return;
  dressed = as;
  nativeTheme.themeSource = theme.id === USUAL_THEME ? "system" : isLight(theme) ? "light" : "dark";
  for (const { window, settings } of desks.values()) for (const w of [window, settings]) {
    if (!w || w.isDestroyed()) continue;
    w.setBackgroundColor(ground(theme));
    w.webContents.send("theme", theme);
  }
}
app.on("browser-window-focus", () => trying || dress()); // the terminal may have changed it meanwhile

const calls: Record<string, (desk: Desk, value: unknown) => unknown> = {
  version: () => version,
  recent: () => recent(),
  openSettings: (d) => openSettings(d),
  settings: (d): SettingsOf => {
    const paths = settingsPaths(d);
    try {
      const views = settingViews(paths).filter((v) => !v.path.startsWith("statusLine.")); // the terminal's
      return { views, project: paths.plain ? null : path.basename(paths.root), problem: "" };
    } catch (err) {
      return { views: [], project: null, problem: (err as Error).message };
    }
  },
  saveSetting: (d, v) => {
    const { scope, path: name, value } = (v ?? {}) as Record<string, unknown>;
    if (scope !== "user" && scope !== "project") throw new Error("no such scope");
    const said = d.talk ? d.talk.saveSetting(scope, text(name), settingValue(value)) : saveOwn(scope, text(name), settingValue(value));
    if (said.ok) for (const other of desks.values()) if (other !== d) other.talk?.refresh();
    if (said.ok) offlineChanged();
    if (said.ok && name === "theme") dress();
    return said;
  },
  themes: () => ({ themes: allThemes(), now: themeNow().id }),
  tryTheme: (_, v) => {
    const theme = v === null ? undefined : themeOf(v, "draft");
    trying = !!theme;
    dress(theme);
  },
  saveTheme: (d, v) => {
    const { id, name, colors } = (v ?? {}) as Record<string, unknown>;
    return tried(() => useTheme(d, saveTheme({ id: text(id), name: text(name), colors }).id));
  },
  removeTheme: (d, v) => tried(() => {
    const was = themeNow().id;
    removeTheme(text(v));
    if (was === v) useTheme(d, null);
  }),
  addTheme: async (d) => {
    const [file] = (await dialog.showOpenDialog(d.settings ?? d.window, { title: "Choose a theme", properties: ["openFile"], filters: [{ name: "Themes", extensions: ["json"] }] })).filePaths;
    return file ? tried(() => useTheme(d, addTheme(file).id)) : null;
  },
  showThemeFile: (_, v) => {
    if (allThemes().some((t) => t.own && t.id === v)) shell.showItemInFolder(themeFile(text(v)));
  },
  tryConnection: (d) => {
    const { model } = loadConfig(settingsPaths(d).config);
    return d.talk ? d.talk.tryConnection() : tryConnection(model);
  },
  modelNames: async (d) => {
    loadConfig(settingsPaths(d).config);
    const slow = new Promise<ModelChoice[]>((resolve) => setTimeout(() => resolve([]), 10_000).unref());
    const all = modelSources(settingsPaths(d).root).filter((s) => !s.missing && (s.name !== "claude" || claude.state.state === "ready"));
    return (await Promise.all(all.map((s) => Promise.race([s.list().catch(() => []), slow])))).flat().map((m) => m.value);
  },
  pickFile: async (d) => (await dialog.showOpenDialog(d.settings ?? d.window, { title: "Choose a certificate", properties: ["openFile", "showHiddenFiles"], filters: [{ name: "Certificates", extensions: ["pem", "crt", "cer", "ca-bundle"] }, { name: "All files", extensions: ["*"] }] })).filePaths[0] ?? null,
  openHome: (d) => openFolder(d, homedir()),
  open: (d, v) => openFolder(d, v === undefined ? undefined : text(v)),
  typing: (d, v) => d.talk?.typing(text(v)),
  submit: (d, v) => d.talk?.submit(text(v)),
  answer: (d, v) => d.talk?.answer(Array.isArray(v) ? v.slice(0, 10).map(text) : []),
  interrupt: (d) => d.talk?.interrupt(),
  sendNow: (d) => d.talk?.sendNow(),
  takeBack: (d) => d.talk?.takeBack(),
  showAside: (d, v) => d.talk?.showAside(Number.isInteger(v) ? (v as number) : null),
  leave: (d) => d.talk?.leave(),
  settle: (d, v) => d.talk?.settlePermit(answer(v)),
  setMode: (d, v) => d.talk?.setMode(v === "plan" ? "plan" : "build"),
  setVerbose: (d, v) => d.talk?.setVerbose(v === true),
  showGraph: (d, v) => d.talk?.showGraph(v === true),
  showPlan: (d, v) => {
    d.talk?.pin(text(v));
    d.talk?.showGraph(true);
  },
  loadModels: (d) => d.talk?.loadModels(claude.state.state === "ready"),
  getClaude: () => claude.get(),
  menu: (d, v) => {
    if (!d.talk) return [];
    const { plans, snap, session: current, model, models } = d.talk.state;
    const typed = text(v);
    const mention = /(?:^|\s)@\S*$/.test(typed);
    const items = menuItems(typed, { plans, sessions: typed.startsWith("/resume ") ? d.talk.sessions() : [], shownPlan: snap?.graph.id ?? null, session: current, model, effort: d.talk.state.effort, models, themes: typed.startsWith("/theme ") ? allThemes() : [], files: mention ? d.talk.mentionFiles() : [], skills: typed.startsWith("/skill ") ? d.talk.skills() : [], plugins: PICKS_PLUGIN.test(typed) ? d.talk.plugins() : [] });
    return items.filter((i) => !NOT_HERE.includes(i.key)).slice(0, picksModel(typed) ? 1000 : 50);
  },
  history: (d) => d.talk?.history ?? [],
  panel: (d, v) => d.talk?.panel(tab(v)) ?? [],
  providers: (d) => d.talk?.providers() ?? (ownConfig(), providerViews()),
  saveProvider: (d, v) => {
    const e = (v ?? {}) as Record<string, unknown>;
    if (e.api !== "chat" && e.api !== "responses") throw new Error("no such API");
    const edit = { name: text(e.name), baseUrl: text(e.baseUrl), api: e.api, needsKey: e.needsKey === true, key: text(e.key) } as const;
    return d.talk ? d.talk.saveProvider(edit) : tried(() => saveProvider(edit));
  },
  removeProvider: (d, v) => (d.talk ? d.talk.removeProvider(text(v)) : tried(() => removeProvider(text(v)))),
  testProvider: (d, v) => (d.talk ? d.talk.testProvider(text(v)) : (ownConfig(), testProvider(text(v), modelSources(homedir())))),
  update: () => update(),
  changed: (d) => (d.talk?.state.isRepo ? countChanges(d.talk.o.paths.root) : 0),
  changes: (d, v) => {
    if (!d.talk?.state.isRepo) return { files: [], hidden: 0 };
    const { paths } = d.talk.o;
    if (v === undefined) return changesIn(paths.root);
    const plan = d.talk.state.plans.find((p) => p.id === v);
    const state = plan && loadState(paths, plan.id);
    if (!state) throw new Error("This plan has not run yet.");
    return changesIn(paths.root, { base: state.baseCommit, branch: `mandrill/${plan.id}` });
  },
  commit: commitChanges,
  copy: (_, v) => clipboard.writeText(text(v)),
  inProject: (d, v) => (d.talk ? texts(v).map((f) => inside(d.talk!.o.paths.root, f)).filter((f) => f !== null) : []),
  openAny: (d, v) => {
    const folder = texts(v).find(isFolder);
    return folder ? openFolder(d, folder) : "Drop a folder to open it.";
  },
};

ipcMain.handle("mandrill", (event, name: unknown, value: unknown) => {
  const desk = desks.get(event.sender.id) ?? [...desks.values()].find((d) => d.settings?.webContents === event.sender);
  const call = typeof name === "string" && Object.hasOwn(calls, name) ? calls[name] : undefined;
  // Only the page this app loaded, never a frame in it.
  if (!desk || !call || event.senderFrame !== event.sender.mainFrame) throw new Error("not allowed");
  return call(desk, value);
});

// ---- windows ----------------------------------------------------------------------

const sizeFile = () => path.join(app.getPath("userData"), "window.json");
/** The size the last window was left at; where it stands is the system's choice, as screens come and go. */
function lastSize(): { width: number; height: number; maximized: boolean } {
  try {
    const s = JSON.parse(readFileSync(sizeFile(), "utf8")) as Record<string, unknown>;
    if (Number.isInteger(s.width) && Number.isInteger(s.height)) return { width: s.width as number, height: s.height as number, maximized: s.maximized === true };
  } catch {
    // The first start.
  }
  return { width: 1240, height: 820, maximized: false };
}

const webPreferences = { preload: path.join(import.meta.dirname, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false, spellcheck: false };
const ground = (theme = themeNow()) => (theme.id !== USUAL_THEME ? theme.colors.ground : nativeTheme.shouldUseDarkColors ? "#17171c" : "#f7f7f9");
const icon = () => (process.platform === "linux" ? path.join(import.meta.dirname, "window", "icon.png") : undefined);
/** A window shows this app's page and nothing else; a link opens in the browser. */
function keepIn({ webContents }: BrowserWindow): void {
  webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  webContents.on("will-navigate", (e) => e.url !== pathToFileURL(PAGE).href && e.preventDefault());
}

/** The settings of a window's folder, in a window of their own beside it. */
function openSettings(desk: Desk, section?: string): void {
  if (desk.settings) {
    if (section) desk.settings.webContents.send("settings", section);
    return desk.settings.focus();
  }
  const window = new BrowserWindow({ width: 880, height: 700, minWidth: 560, minHeight: 400, title: "Mandrill settings", icon: icon(), backgroundColor: ground(), webPreferences });
  desk.settings = window;
  keepIn(window);
  window.setMenuBarVisibility(false);
  window.on("page-title-updated", (e) => e.preventDefault());
  window.on("focus", () => window.webContents.send("settings", null)); // a file may have been edited meanwhile
  window.on("closed", () => (desk.settings = null));
  void window.loadFile(PAGE, { hash: section ? `settings/${section}` : "settings" });
}

function newWindow(folder?: string): void {
  const { maximized, ...size } = lastSize();
  const window = new BrowserWindow({
    ...size,
    minWidth: 640,
    minHeight: 480,
    title: "Mandrill",
    icon: icon(),
    backgroundColor: ground(),
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    webPreferences,
  });
  if (maximized) window.maximize();
  const { webContents } = window;
  const id = webContents.id;
  const desk = new Desk(window);
  desks.set(id, desk);
  dress();

  keepIn(window);
  webContents.on("did-finish-load", () => {
    desk.send("claude", claude.state);
    if (updates.found) desk.send("update", updates.found);
    if (desk.talk) desk.tell(true); // the page was reloaded
    else if (folder) {
      void openFolder(desk, folder).then((problem) => problem && dialog.showErrorBox("Mandrill could not open the folder", problem));
      folder = undefined;
    }
  });
  window.on("page-title-updated", (e) => e.preventDefault());
  window.on("close", (e) => {
    if (!desk.talk?.working) return;
    const stay = dialog.showMessageBoxSync(window, {
      type: "question",
      message: "Mandrill is still working here.",
      detail: "Closing the window stops it. What was finished stays, and a plan goes on where it stopped when you run it again.",
      buttons: ["Keep working", "Stop and close"],
      defaultId: 0,
      cancelId: 0,
    });
    if (stay === 0) e.preventDefault();
  });
  window.on("close", (e) => {
    if (e.defaultPrevented) return;
    const { width, height } = window.getNormalBounds();
    try {
      writeFileSync(sizeFile(), JSON.stringify({ width, height, maximized: window.isMaximized() }));
    } catch {
      // The next window opens at the usual size.
    }
  });
  window.on("focus", () => (desk.seen(), desk.talk?.away(false)));
  window.on("blur", () => desk.talk?.away(true));
  window.on("closed", () => {
    desk.settings?.close();
    desk.close();
    desks.delete(id);
  });
  void window.loadFile(PAGE);
}

const focused = (): Desk | undefined => {
  const window = BrowserWindow.getFocusedWindow();
  return [...desks.values()].find((d) => window && (d.window === window || d.settings === window));
};

function menu(): Menu {
  const mac = process.platform === "darwin";
  const template: MenuItemConstructorOptions[] = [
    ...(mac ? [{ role: "appMenu" } as const] : []),
    {
      label: "File",
      submenu: [
        { label: "New Conversation", accelerator: "CmdOrCtrl+N", click: () => { const d = focused(); if (d?.talk && !d.talk.working) d.talk.submit("/clear"); } },
        { label: "Open Folder…", accelerator: "CmdOrCtrl+Shift+O", click: () => { const d = focused(); if (d) void openFolder(d).then((problem) => problem && dialog.showErrorBox("Mandrill could not open the folder", problem)); else newWindow(); } },
        { label: "New Window", accelerator: "CmdOrCtrl+Shift+N", click: () => newWindow() },
        { type: "separator" },
        { label: "Settings…", accelerator: "CmdOrCtrl+,", click: () => { const d = focused(); if (d) openSettings(d); } },
        { type: "separator" },
        mac ? { role: "close" } : { role: "quit" },
      ],
    },
    { role: "editMenu" },
    { label: "View", submenu: [{ role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }, { type: "separator" }, { role: "togglefullscreen" }, ...(app.isPackaged ? [] : [{ role: "toggleDevTools" } as const])] },
    { role: "windowMenu" },
    { role: "help", submenu: [{ label: "Check for Updates…", click: () => void lookForUpdate() }] },
  ];
  return Menu.buildFromTemplate(template);
}

/** A folder named on the command line, as in: mandrill-desktop ~/code/app */
const folderIn = (argv: string[], cwd: string): string | undefined =>
  argv.slice(1).filter((a) => !a.startsWith("-")).map((a) => path.resolve(cwd, a)).find((a) => a !== app.getAppPath() && isFolder(a));

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", (_, argv, cwd) => newWindow(folderIn(argv, cwd)));
  app.on("window-all-closed", () => process.platform !== "darwin" && app.quit());
  // Not awaited here: Electron is only ready once this module has run to its end.
  void app.whenReady().then(async () => {
    Object.assign(process.env, await shellEnv());
    tellPath();
    app.on("activate", () => BrowserWindow.getAllWindows().length === 0 && newWindow());
    session.defaultSession.setSpellCheckerEnabled(false); // else a dictionary is fetched from Google
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, allow) => allow(false));
    Menu.setApplicationMenu(menu());
    newWindow(folderIn(process.argv, process.cwd()));
    offlineChanged();
    updates.start(offlineChosen);
  });
}
