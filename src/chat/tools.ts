import { z } from "zod";
import { tool } from "../agents/sdk.js";
import { renderPlanMarkdown } from "../graph/render.js";
import type { Graph } from "../graph/schema.js";
import { plain } from "../work/plain.js";
import { NOT_ANSWERED } from "../tui/question.js";
import { settingOf, type Asked } from "../tui/commands.js";
import type { ChatEvent } from "./events.js";

/**
 * The crew, as Mandrill calls on it in a conversation. Each is a command of Mandrill's own CLI, run as the user would,
 * with its locks, gates and reviews; what needs the user's yes is asked here, by code, whatever the agent says.
 */

export interface CrewDeps {
  /** Runs a command of the CLI. */
  cli: (args: string[]) => Promise<{ code: number | null; stdout: string; said: string }>;
  /** Puts questions to the user, one answer for each; null when nobody can be asked. */
  ask: ((a: Asked) => Promise<string[]>) | null;
  tell: (e: ChatEvent) => void;
  /** Uncommitted changes in the checkout. */
  dirty: () => boolean;
  plain: boolean;
  planMode: boolean;
}

/** Only a plain yes: "yes, but smaller" is something to say to the agent, not a go-ahead. */
const yes = (answer: string, option: string) => answer === option || /^\s*(y|yes|e|evet|ok|tamam)[\s.!]*$/i.test(answer);
const no = (answer: string) => /^\s*(n|no|h|hay[ıi]r)[\s.!]*$/i.test(answer);
const TALK_FIRST = "(The user wants to talk about this before answering. Ask them, in your answer and in plain words, what they want to clear up, and end your turn there.)";
const MAX_OUT = 20_000;
const cut = (s: string) => (s.length > MAX_OUT ? `…${s.slice(-MAX_OUT)}` : s);

const said = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], isError });

/** src/tui/commands.ts carries these out; settingOf there says which are taken. */
const SETTINGS = `/skills add <owner/repo, git address or folder>: the skills of a repository, a plugin or a folder, for this user in every project; with --project before it, for everyone on this project
/skills marketplace add <owner/repo, git address or folder>, then /skills install <plugin>@<marketplace>; /skills marketplace [update|remove <name>]
/skills remove <name> · /skills update · /skills
/model <model> · /model
/effort auto|low|medium|high|xhigh|max: how much all agents think · /effort
/providers: the screen where providers and API keys are entered; never put a key into a command
/permissions allow|ask|deny|remove <a command, or its start and " *"> · /permissions mode ask|auto|allow|off|config · /permissions model <model>
/settings: the screen with every setting, such as certificate, proxy, working offline, checks, models
/statusline ccstatusline|claude|default|off|<a command>: the line under the input, drawn by a command as in Claude Code; "claude" takes over the one set there
/update: the latest version of Mandrill`;

export function crewTools(d: CrewDeps) {
  const report = (r: Awaited<ReturnType<CrewDeps["cli"]>>) =>
    said(cut([r.stdout.trim(), r.code !== 0 && r.said.trim(), `(${r.code === 0 ? "done" : r.code === 1 ? "a check or review did not pass" : r.code === null ? "stopped" : `failed with exit code ${r.code}`})`].filter(Boolean).join("\n\n")), r.code !== 0 && r.code !== 1);
  const run = async (id: string, args: string[] = []) => {
    d.tell({ kind: "plan", id });
    return report(await d.cli(["run", "--yes", ...args, id]));
  };

  /** One question of this code's own. */
  const put = async (question: string, options: string[], own?: string) => (await d.ask!({ questions: [{ question, options }], ...(own ? { own } : {}) }))[0] ?? NOT_ANSWERED;

  const ask = tool(
    "ask_user",
    "Asks the user and returns the answers. For what only they can decide and what matters. Put questions that are open at the same time into one call. Give each its likely answers as options, the one you would take first with \"(Recommended)\" at the end of its label; the user can always type an answer of their own, so offer no \"other\".",
    {
      questions: z
        .array(
          z.object({
            question: z.string().describe("The whole question, ending with a question mark"),
            header: z.string().optional().describe("Its name in at most 12 letters, e.g. \"Storage\""),
            options: z
              .array(z.object({ label: z.string().describe("The answer, in 1 to 5 words"), description: z.string().optional().describe("What it means or leads to, in one sentence") }))
              .max(5)
              .optional()
              .describe("2 to 4 answers; none when it must be written freely"),
            multi_select: z.boolean().optional().describe("Several may be picked, as when they do not exclude each other"),
          }),
        )
        .min(1)
        .max(4),
    },
    async ({ questions }) => {
      if (!d.ask) return said("Nobody can be asked now. Decide yourself and say what you decided, or stop and put the question into your answer.", true);
      const answers = await d.ask({
        questions: questions.map((q) => ({
          question: plain(q.question),
          options: (q.options ?? []).map((o) => plain(o.label)),
          details: (q.options ?? []).map((o) => plain(o.description ?? "")),
          ...(q.header?.trim() ? { header: plain(q.header.trim()).slice(0, 16) } : {}),
          ...(q.multi_select && q.options?.length ? { multi: true } : {}),
        })),
        aside: { label: "Chat about this", answer: TALK_FIRST },
      });
      const word = (a: string | undefined) => (!a || a === NOT_ANSWERED ? "(not answered: decide yourself, and say what you decided)" : a);
      return said(questions.length === 1 ? word(answers[0]) : questions.map((q, i) => `${q.question}\n→ ${word(answers[i])}`).join("\n"));
    },
  );
  const todo = tool(
    "todo",
    "Shows the user your list of steps for this work; each call gives the whole list. Keep exactly one step \"now\" while you work, and give a new list when the work changes course. A plan takes its place: do not list the parts of a plan.",
    { items: z.array(z.object({ text: z.string(), status: z.enum(["open", "now", "done"]) })) },
    async ({ items }) => {
      // Each is one row on the screen, whatever the model wrote.
      d.tell({ kind: "todo", items: items.map((i) => ({ ...i, text: plain(i.text).replace(/\s+/g, " ").trim() })).filter((i) => i.text) });
      return said("Shown.");
    },
  );
  const setting = tool(
    "setting",
    `Changes Mandrill itself, or opens the screen for it. The user is asked before anything changes, so do not ask yourself. The commands:\n${SETTINGS}`,
    { command: z.string().describe("The whole command, filled in") },
    async ({ command }) => {
      const s = settingOf(command);
      if (!s) return said("That is none of the commands above.", true);
      if (!s.looks) {
        if (!d.ask) return said("Nobody can be asked now, so nothing was changed.", true);
        const answer = await put(`Run ${s.command}?`, ["Yes, do it", "No"]);
        if (!yes(answer, "Yes, do it")) return said(`Not changed. The user said: ${answer}`);
      }
      if (s.action.kind === "cli") return report(await d.cli(s.action.args));
      d.tell({ kind: "perform", command: s.command });
      return said("Done; the user sees it on their screen.");
    },
  );
  if (d.plain) return [ask, todo, setting];

  const plan = tool(
    "plan",
    "Has Silverback plan a goal as a graph of parts, reviewed by Orangutan and Baboon, shows it to the user and asks whether to run it. With their yes it is run at once, and you get the result. Takes minutes and costs more than doing it yourself.",
    {
      goal: z.string().describe("The whole goal with everything the user said that matters; or with revise, what to change in the plan"),
      revise: z.string().optional().describe("The id of a plan or draft to change"),
    },
    async ({ goal, revise }) => {
      const made = await d.cli(["plan", ...(revise ? ["--revise", revise] : []), "--json", "--", goal]);
      let graph: Graph;
      try {
        if (made.code !== 0) throw new Error();
        graph = JSON.parse(made.stdout) as Graph;
      } catch {
        return report(made);
      }
      d.tell({ kind: "said", text: renderPlanMarkdown(graph) });
      const verdict = !graph.review ? "" : graph.review.approved ? "Orangutan and Baboon approved it. " : "Orangutan and Baboon still had objections; they are under Plan review. ";
      if (!d.ask) return said(`The plan stays a draft, ${graph.id}, as nobody can be asked now.\n\n${cut(renderPlanMarkdown(graph))}`);
      const answer = await put(`${verdict}Run this plan?`, ["Yes, run it", "Keep it for later", "No"], "Say what to change in the plan");
      if (no(answer)) return said(`The user does not want this plan. It stays a draft, ${graph.id}.`);
      const go = yes(answer, "Yes, run it");
      if (!go && answer !== "Keep it for later") return said(`Not run yet. About this plan (draft ${graph.id}) the user says: ${answer}\nTo change the plan, call plan again with revise: "${graph.id}".`);
      const kept = await d.cli(["plan", "--save", graph.id]);
      if (kept.code !== 0) return report(kept);
      d.tell({ kind: "plan", id: graph.id });
      if (!go) return said(`Kept as plan ${graph.id}; the user runs it later.`);
      return run(graph.id);
    },
  );
  const review = tool(
    "review",
    "Has Howler review the uncommitted changes and returns its findings.",
    { goal: z.string().optional().describe("What the changes were for, with what the user required") },
    async ({ goal }) => report(await d.cli(["review", ...(goal ? [`--goal=${goal}`] : [])])),
  );
  if (d.planMode) return [ask, todo, setting, plan, review];

  return [
    ask,
    todo,
    setting,
    plan,
    review,
    tool(
      "run_plan",
      "Carries out a plan the user has accepted, or goes on with one that stopped; parts that passed are kept. The user is asked first.",
      { plan: z.string().describe("Its id"), without_uncommitted: z.boolean().optional().describe("Run although there are uncommitted changes, which the parts will not see") },
      async ({ plan: id, without_uncommitted }) => {
        if (!d.ask) return said("Nobody can be asked now, so nothing was run.", true);
        const answer = await put(`Run plan ${id}${without_uncommitted ? ", without the uncommitted changes" : ""}?`, ["Yes, run it", "No"]);
        return yes(answer, "Yes, run it") ? run(id, without_uncommitted ? ["--allow-dirty"] : []) : said(`Not run. The user said: ${answer}`);
      },
    ),
    tool(
      "delegate",
      "Has Capuchin do one change, checked by the project's gates and by Howler, with repairs. It knows nothing of this conversation.",
      {
        task: z.string().describe("The whole task, with everything that matters for it"),
        where: z.enum(["here", "worktree", "home"]).default("here").describe("here: in the checkout, uncommitted. worktree: beside it, on a branch of its own. home: in the user's home folder, apart from this project, without checks"),
        on: z.string().optional().describe("Goes on with a change on a branch of its own: its id, without mandrill/"),
      },
      async ({ task, where, on }) =>
        report(await d.cli(["do", ...(where === "home" ? ["--home"] : on ? ["--on", on] : where === "worktree" ? ["--worktree"] : d.dirty() ? ["--allow-dirty"] : []), "--", task])),
    ),
    tool(
      "merge",
      "Merges the branch of a finished plan, or of a change made beside the checkout, into the branch checked out. The user is asked first.",
      { id: z.string().describe("The plan's or change's id, without mandrill/") },
      async ({ id }) => {
        if (!d.ask) return said("Nobody can be asked now, so nothing was merged.", true);
        const answer = await put(`Merge mandrill/${id} into the branch checked out?`, ["Yes, merge it", "No, keep the branch for now"]);
        return yes(answer, "Yes, merge it") ? report(await d.cli(["merge", id])) : said(`Not merged. The user said: ${answer}`);
      },
    ),
  ];
}
