/**
 * What agents' commands are about, and what becomes of each kind in the shell's auto mode. Vervet only says which kinds
 * a command is of (src/agents/vervet.ts); what then happens is read off the table here, so a topic set to "ask" is asked
 * about whatever the model thinks of it.
 */

/** From the strictest on. vervet = it judges the command itself. */
export const DECISIONS = ["deny", "ask", "vervet", "allow"] as const;
export type Decision = (typeof DECISIONS)[number];
export const LEVELS = ["strict", "balanced", "relaxed"] as const;
export type Level = (typeof LEVELS)[number];

export const TOPICS = ["edit", "build", "packages", "delete", "internet", "services", "deploy", "system"] as const;
export type Topic = (typeof TOPICS)[number];
export const TOPIC_WORDS: Record<Topic, { label: string; help: string }> = {
  edit: { label: "Changing files", help: "Creating, moving and changing files in the project" },
  build: { label: "Tests, builds, running", help: "Tests, linters, type checks, builds, running the project here" },
  packages: { label: "Packages", help: "Installing them; usually those the project declares run, and new ones are asked about" },
  delete: { label: "Deleting", help: "Usually build output and caches may go, and anything else is asked about" },
  internet: { label: "Internet", help: "Requests to and downloads from elsewhere" },
  services: { label: "Services, databases", help: "Docker, databases, migrations, services started or stopped" },
  deploy: { label: "Publishing, deploying", help: "Releases, uploads, deployments, messages to others" },
  system: { label: "Outside the project", help: "Files elsewhere on this computer, other programs, its settings" },
};

/** What Vervet sorts a command into: the topics, two of them in halves, and what no setting is about. */
export const KINDS = ["read", "edit", "build", "packages-declared", "packages-new", "delete-made", "delete-work", "internet", "services", "deploy", "system", "secrets", "git", "harmful"] as const;
export type Kind = (typeof KINDS)[number];

const TOPIC_OF: Partial<Record<Kind, Topic>> = {
  edit: "edit", build: "build", "packages-declared": "packages", "packages-new": "packages", "delete-made": "delete", "delete-work": "delete",
  internet: "internet", services: "services", deploy: "deploy", system: "system",
};
/** Refused at every level and whatever a topic says. */
const NEVER: Partial<Record<Kind, string>> = { secrets: "Keys and passwords", git: "Git changes", harmful: "Harmful" };

/** strict, balanced, relaxed. */
const TABLE: Partial<Record<Kind, readonly [Decision, Decision, Decision]>> = {
  edit: ["allow", "allow", "allow"],
  build: ["vervet", "allow", "allow"],
  "packages-declared": ["ask", "allow", "allow"],
  "packages-new": ["ask", "ask", "allow"],
  "delete-made": ["ask", "allow", "allow"],
  "delete-work": ["ask", "ask", "vervet"],
  internet: ["deny", "ask", "vervet"],
  services: ["ask", "ask", "vervet"],
  deploy: ["deny", "ask", "ask"],
  system: ["deny", "ask", "ask"],
};

export type TopicPick = Decision | "usual";
export interface Policy {
  level: Level;
  /** Over the level's. */
  topics: Partial<Record<Topic, TopicPick>>;
  /** The user's own words, each "<topic>: …". */
  guide: string[];
}
export const GUIDE_LINE = new RegExp(`^(${TOPICS.join("|")}):\\s*\\S`);
export const guideTopic = (line: string): Topic | undefined => GUIDE_LINE.exec(line)?.[1] as Topic | undefined;

/** What Vervet says of a command. */
export interface Look {
  reason: string;
  kinds: Kind[];
  /** It can tell what the command does. */
  sure: boolean;
  /** Its own judgement, for what is left to it. */
  safe: boolean;
  /** The task itself says to do this very thing. */
  asked: boolean;
  /** What the user's own words say of it; none = nothing. */
  guided: "allow" | "ask" | "deny" | "none";
}

export interface Ruling {
  decision: "allow" | "ask" | "deny";
  /** What decided it, in words. */
  label: string;
  /** The one topic behind the question, where allowing all of it is a fair offer. */
  topic: Topic | null;
  /** Another task could have it end otherwise. */
  byTask: boolean;
}

const strictness = (d: Decision) => DECISIONS.indexOf(d);
const setFor = (p: Pick<Policy, "level" | "topics">, kind: Kind): Decision => {
  const pick = p.topics[TOPIC_OF[kind]!] ?? "usual";
  return pick === "usual" ? TABLE[kind]![LEVELS.indexOf(p.level)]! : pick;
};
/** What a topic comes to, in words: "allow", or "allow what the project declares, ask about new ones" where its halves differ. */
export function topicSays(p: Pick<Policy, "level" | "topics">, topic: Topic): string {
  const [one, two] = KINDS.filter((k) => TOPIC_OF[k] === topic).map((k) => setFor(p, k)) as [Decision, Decision?];
  if (!two || one === two) return one;
  return topic === "packages" ? `${one} declared ones, ${two} for new ones` : `${one} for build output, ${two} for the rest`;
}

/** Topics where one yes must not stand for the next command. */
const ONE_BY_ONE: Topic[] = ["delete", "deploy", "system"];

/** `known`: the kinds code itself saw in the command, which no answer of the model takes away. */
export function decide(look: Look, known: Kind[], p: Policy): Ruling {
  const noted = new Set(p.guide.map(guideTopic));
  const kinds = [...new Set([...known, ...look.kinds])];
  const rulings = (kinds.length ? kinds : [null]).map((kind) => {
    const topic = kind ? TOPIC_OF[kind] ?? null : null;
    const never = kind ? NEVER[kind] : undefined;
    const said: Decision = never ? "deny" : kind === "read" ? "allow" : !topic ? "vervet" : noted.has(topic) && look.guided !== "none" ? look.guided : setFor(p, kind!);
    const judged = said === "vervet";
    const decision = judged ? (look.safe ? "allow" : "ask") : said;
    return { decision, judged, topic, label: never ?? (topic ? TOPIC_WORDS[topic].label : kind === "read" ? "Reading" : "Unusual"), certain: known.includes(kind!) };
  });
  const worst = rulings.reduce((a, b) => (strictness(b.decision) < strictness(a.decision) || (b.decision === a.decision && b.certain && !a.certain) ? b : a));
  const byTask = worst.decision === "deny" || rulings.some((r) => r.judged);
  // What it cannot tell is the user's to say, and so is what they themselves asked for.
  const unsure = !look.sure && !(worst.decision === "deny" && worst.certain);
  if (unsure || (worst.decision === "deny" && look.asked)) return { decision: "ask", label: unsure ? `${worst.label}, not sure` : worst.label, topic: null, byTask };
  const topics = new Set(rulings.filter((r) => r.decision === "ask").map((r) => r.topic));
  const [topic] = topics;
  return { decision: worst.decision, label: worst.label, topic: worst.decision === "ask" && topics.size === 1 && topic && !ONE_BY_ONE.includes(topic) ? topic : null, byTask };
}

/** The user's level and topics with a project's, which may only make them stricter. */
export function tightened(mine: Pick<Policy, "level" | "topics">, theirs: Partial<Pick<Policy, "level" | "topics">>): Pick<Policy, "level" | "topics"> {
  const level = LEVELS[Math.min(LEVELS.indexOf(mine.level), LEVELS.indexOf(theirs.level ?? mine.level))]!;
  const topics = { ...mine.topics };
  for (const topic of TOPICS) {
    const pick = theirs.topics?.[topic];
    if (!pick || pick === "usual") continue;
    const now = KINDS.filter((k) => TOPIC_OF[k] === topic).map((k) => strictness(setFor({ level, topics }, k)));
    if (now.every((d) => strictness(pick) <= d)) topics[topic] = pick;
  }
  return { level, topics };
}

const PUBLISH = /^(?:(?:npm|pnpm|yarn|bun|cargo) publish|vercel|(?:netlify|firebase|wrangler|flyctl|fly|serverless|sls) (?:deploy|publish)|kubectl (?:apply|create|delete|replace|patch|scale|rollout)|terraform (?:apply|destroy)|helm (?:install|upgrade|uninstall)|gh (?:release|pr|issue|repo) (?:create|delete|edit|merge|close|reopen|comment|review|upload)|twine upload|docker push|gem push)(?: |$)/;
const SERVICES = /^(?:docker (?:compose|run|start|stop|restart|rm|kill|exec|up|down)|docker-compose|podman|systemctl|service|launchctl|psql|mysql|mongosh?|redis-cli|kubectl)(?: |$)/;
const NEW_PACKAGE = /^(?:(?:npm|pnpm|yarn|bun) (?:install|i|add)|cargo (?:add|install)|go get|gem install|composer require|poetry add|uv add)(?: -\S+)* [^-\s]|^(?:python3? -m )?pip3? install(?!.* (?:-r|-e|--requirement|\.)(?: |$)) .*[^-\s]/;
const LOCAL = /^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\])(?:[:/]|$)/;

/** The kinds that stand plainly in the command. `parts`: its commands word by word; null when only a shell could tell them apart. */
export function plainKinds(line: string, parts: string[][] | null): Kind[] {
  const kinds = new Set<Kind>();
  // Told apart roughly where a shell would be needed: seeing too much costs a question, seeing too little could cost more.
  const all = parts ?? line.split(/[;|&\n()`]+/).map((p) => p.trim().split(/\s+/));
  for (const typed of all) {
    // Without variables set before it, and a tool by its name alone.
    const from = typed.findIndex((w) => !/^\w+=/.test(w) && w !== "env");
    const words = from < 0 ? [] : [typed[from]!.replace(/^.*\//, ""), ...typed.slice(from + 1)];
    const text = words.join(" ").replace(/^npx (?:-y |--yes )?/, "");
    if (PUBLISH.test(text)) kinds.add("deploy");
    if (SERVICES.test(text)) kinds.add("services");
    if (NEW_PACKAGE.test(text)) kinds.add("packages-new");
    if (/^(?:curl|wget)$/.test(words[0] ?? "")) {
      const to = words.filter((w) => /^https?:\/\/|^localhost|^[\w.-]+\.[a-z]{2,}(?:[:/]|$)/i.test(w));
      if (!to.length || !to.every((w) => LOCAL.test(w))) kinds.add("internet");
    }
    if (/^(?:ssh|scp|sftp|nc|ncat|telnet|ftp)$/.test(words[0] ?? "")) kinds.add("internet");
    if (/^mkfs/.test(words[0] ?? "") || (words[0] === "dd" && words.some((w) => w.startsWith("of=/dev/")))) kinds.add("harmful");
    if (words[0] === "rm" && words.some((w) => /^-\w*r/i.test(w) || w === "--recursive") && words.some((w) => /^(?:\/|\/\*|~\/?|~\/\*|\$HOME\/?|"\$HOME"\/?|[A-Za-z]:[\\/]?)$/.test(w))) kinds.add("harmful");
  }
  if (/\b(?:curl|wget)\b[^\n;]*\|\s*(?:sudo\s+)?(?:\S*\/)?(?:ba|z|da|fi)?sh\b|\b(?:curl|wget)\b[^\n;]*\|\s*(?:python3?|node|perl|ruby)\b|\b(?:ba|z)?sh\b[^\n]*(?:<\(|\$\(|`)\s*(?:curl|wget)\b/.test(line)) kinds.add("harmful");
  return [...kinds];
}
