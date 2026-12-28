/** Who is at work, from the progress lines a run prints, and each agent's colours. No Node or terminal code: the desktop app's window uses it too. */

/**
 * A run's progress line, short enough for a box: "Capuchin is working" → "Capuchin working",
 * "Macaque is repairing (attempt 1 of 2)" → "Macaque repairing 1/2", "gate: Howler review" → "Howler reviewing".
 */
export function shortPhase(text: string): string {
  if (text === "gate: Howler review") return "Howler reviewing";
  const gateRun = /^([\w-]+) runs gate: (.+)$/.exec(text);
  if (gateRun) return `${gateRun[1]} → ${gateRun[2]}`;
  const gate = /^gate: (.+)$/.exec(text);
  if (gate) return `gate ${gate[1]}`;
  const agent = /^([\w-]+) is (\S+)(?: (?:its \w+|the whole plan))?(?: \(attempt (\d+) of (\d+)\))?$/.exec(text);
  if (agent) return `${agent[1]} ${agent[2]}${agent[3] ? ` ${agent[3]}/${agent[4]}` : ""}`;
  return text;
}

export const AGENTS = ["Bonobo", "Mandrill", "Silverback", "Orangutan", "Baboon", "Gibbon", "Capuchin", "Macaque", "Howler", "Tarsier", "Chimp"];

/** Each agent's own gradient, from its animal's colours (RGB stops), wherever it is shown at work. */
export const AGENT_STOPS: Record<string, [number, number, number][]> = {
  Bonobo: [[120, 80, 200], [190, 170, 250]], // dusk in the forest it shares
  Mandrill: [[45, 95, 215], [235, 75, 75]], // the blue ridges to the red nose
  Silverback: [[150, 150, 165], [235, 237, 245]], // charcoal to the silver back
  Orangutan: [[200, 70, 20], [250, 165, 60]], // deep russet to orange fur
  Baboon: [[190, 150, 40], [245, 215, 110]], // olive gold to tan
  Gibbon: [[40, 160, 90], [160, 225, 120]], // the canopy it swings through
  Capuchin: [[150, 95, 50], [245, 220, 175]], // brown body to cream face
  Macaque: [[225, 60, 85], [250, 160, 170]], // the red face to pink
  Howler: [[170, 50, 190], [240, 140, 230]], // its call, purple to magenta
  Tarsier: [[20, 140, 150], [120, 225, 215]], // deep teal to its glowing eyes
  Vervet: [[90, 130, 120], [200, 220, 170]], // grey-green fur of the one that calls the alarm
  Chimp: [[95, 85, 80], [215, 180, 155]], // black fur to a bare face
};

/** An agent's gradient; a crew agent, which has no animal here, gets a hue from its name. */
export function stopsOf(name: string): [number, number, number][] {
  const own = AGENT_STOPS[name];
  if (own) return own;
  // From teal through blue to pink: green and red already say passed and failed.
  const hue = 175 + ([...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 0) % 160);
  // HSL to RGB, one channel at a time.
  const rgb = (l: number) => [0, 8, 4].map((n) => {
    const k = (n + hue / 30) % 12;
    return Math.round(255 * (l - 0.7 * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1))));
  }) as [number, number, number];
  return [rgb(0.45), rgb(0.75)];
}

/** The agents named in what the running nodes are doing, crew agents last, e.g. ["Howler", "colobus-migrations"]. */
export function activeAgents(phases: Record<string, string>): string[] {
  const shorts = Object.values(phases).map(shortPhase);
  const crew = shorts.flatMap((p) => /^([a-z]+(?:-[a-z0-9]+)+) (?:working|repairing|→)/.exec(p)?.[1] ?? []);
  return [...AGENTS.filter((n) => shorts.some((p) => p.startsWith(n))), ...new Set(crew)];
}

/**
 * The agents a progress line says are at work: "Orangutan and Baboon are reviewing…",
 * "  [docs] Capuchin is working…", "Howler › Read src/a.ts". null for any other line.
 */
export function agentsIn(line: string): string[] | null {
  const m = /^\s*(?:\[[^\]]+\]\s*)?(\w+(?:(?:, | and )\w+)*) (?:is|are|runs|›) /.exec(line);
  const names = m?.[1]!.split(/, | and /);
  return names?.every((n) => AGENTS.includes(n)) ? names : null;
}
