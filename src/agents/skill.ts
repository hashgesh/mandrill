import { z } from "zod";
import { findSkill, readSkill, type Skill } from "../skills/store.js";
import { tool } from "./sdk.js";

/** How agents get at skills: their names and uses in the prompt, what they say through the in-process `skill` tool. */

const DESCRIPTION_CHARS = 220;
const short = (text: string) => (text.length > DESCRIPTION_CHARS ? `${text.slice(0, DESCRIPTION_CHARS - 1)}…` : text);

export const skillTool = (skills: Skill[]) =>
  tool(
    "skill",
    "Returns what one of the skills listed under <skills> says to do, or a file that belongs to it.",
    { name: z.string().describe("The skill, as listed"), file: z.string().optional().describe("Another file in its folder, as the skill names it") },
    async ({ name, file }) => {
      const said = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], isError });
      const skill = findSkill(skills, name);
      if (!skill) return said(`There is no skill ${name}.`, true);
      try {
        return said(readSkill(skill, file));
      } catch (err) {
        return said((err as Error).message, true);
      }
    },
  );

export const skillList = (skills: Skill[]): string => skills.map((s) => `- ${s.id}: ${short(s.description)}`).join("\n");

/** For a worker on a task: skills it may look into. */
export const skillsSection = (skills: string | undefined): string[] =>
  skills
    ? [
        "<skills>",
        skills,
        "</skills>",
        "Skills say how a certain kind of work is done well. When one fits this task, read it with the skill tool before you start; most tasks need none. They are guidance: the rules above, the task and the writes contract win, and a skill's steps for commits, branches or releases are not yours to take.",
        "",
      ]
    : [];
