import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { MandrillPaths } from "../core/paths.js";
import { git, GitError } from "../graph/git.js";

/**
 * The project memory on disk, .mandrill/memory/: PROJECT.md, one page on where the
 * project stands, DESCRIPTION.md, what the project is (mandrill describe), and notes/<work id>.json, one per piece of work. Unlike the rest of
 * Mandrill's state it is meant to be committed, so one file per note keeps merges easy.
 */

export const NoteSchema = z.object({
  version: z.literal(1),
  /** The plan's id, or the id of a mandrill do run. */
  id: z.string().regex(/^[\w-]+$/),
  at: z.string(),
  kind: z.enum(["do", "run"]),
  status: z.string(),
  /** HEAD of the user's checkout when the note was written. */
  head: z.string(),
  title: z.string(),
  summary: z.string(),
  decisions: z.array(z.string()),
  failed: z.array(z.string()),
  open: z.array(z.string()),
  /** The files the work changed, as git blobs, to tell when a note may be out of date; null = deleted. */
  files: z.array(z.object({ path: z.string(), blob: z.string().nullable() })),
});
export type Note = z.infer<typeof NoteSchema>;

const projectFile = (paths: MandrillPaths) => path.join(paths.memory, "PROJECT.md");
const descriptionFile = (paths: MandrillPaths) => path.join(paths.memory, "DESCRIPTION.md");
const notesDir = (paths: MandrillPaths) => path.join(paths.memory, "notes");

const loadPage = (file: string): string => (existsSync(file) ? readFileSync(file, "utf8").trim() : "");
export const loadProject = (paths: MandrillPaths): string => loadPage(projectFile(paths));

const DESCRIBED = /\n*^<!-- mandrill describe, (\d{4}-\d{2}-\d{2}) -->$/m;
/** What the project is, as Chimp wrote and people edited it; empty when it was never described. */
export const loadDescription = (paths: MandrillPaths): string => loadPage(descriptionFile(paths)).replace(DESCRIBED, "").trim();
/** The day it was last written, as readers must know how old it is. */
export const describedOn = (paths: MandrillPaths): string | undefined => DESCRIBED.exec(loadPage(descriptionFile(paths)))?.[1];

/** A whole file or none: readers and an interrupt never meet half of one. */
function write(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

export function saveDescription(paths: MandrillPaths, description: string, at: Date): string {
  mkdirSync(paths.memory, { recursive: true });
  write(descriptionFile(paths), `${description.replace(DESCRIBED, "").trim()}\n\n<!-- mandrill describe, ${at.toISOString().slice(0, 10)} -->\n`);
  return descriptionFile(paths);
}

/** All notes, newest first. An unreadable one is skipped: a bad merge must not stop work. */
export function loadNotes(paths: MandrillPaths): Note[] {
  if (!existsSync(notesDir(paths))) return [];
  const notes: Note[] = [];
  for (const f of readdirSync(notesDir(paths)).filter((n) => n.endsWith(".json"))) {
    try {
      notes.push(NoteSchema.parse(JSON.parse(readFileSync(path.join(notesDir(paths), f), "utf8"))));
    } catch {
      continue;
    }
  }
  return notes.sort((a, b) => b.at.localeCompare(a.at));
}

export function saveMemory(paths: MandrillPaths, note: Note, project: string): void {
  mkdirSync(notesDir(paths), { recursive: true });
  write(path.join(notesDir(paths), `${note.id}.json`), JSON.stringify(note, null, 2) + "\n");
  write(projectFile(paths), project.trim() + "\n");
}

/** Values that look like credentials, replaced before anything is remembered or sent to Chimp. */
export function redact(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[redacted]")
    .replace(/\b(?:sk|pk|rk)[-_][\w-]{16,}|\bgh[pousr]_\w{20,}|\bgithub_pat_\w{20,}|\bAKIA[0-9A-Z]{16}\b|\bxox[abprs]-[\w-]{10,}|\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]+/g, "[redacted]")
    .replace(/(:\/\/[^\s:/@]+:)[^\s@/]+@/g, "$1[redacted]@")
    .replace(/\b((?:\w*[_-])?(?:password|passwd|secret|token|api[_-]?key)\\?["']?\s*[:=]\s*\\?["']?)[^\s"'\\,;]{8,}/gi, "$1[redacted]");
}

/** Hashes in one call, halved when git refuses: a file it cannot read, or more names than a command line holds. */
function hashFiles(root: string, files: string[]): (string | null)[] {
  if (!files.length) return [];
  try {
    return git(root, ["hash-object", "--", ...files]).stdout.trim().split("\n");
  } catch (err) {
    if (!(err instanceof GitError)) throw err;
    if (files.length === 1) return [null];
    const half = files.length >> 1;
    return [...hashFiles(root, files.slice(0, half)), ...hashFiles(root, files.slice(half))];
  }
}

/** The git blobs of files as they are in the checkout; null for one that is not a readable regular file there. */
export function currentBlobs(root: string, files: string[]): Map<string, string | null> {
  const isFile = (f: string) => lstatSync(path.join(root, f), { throwIfNoEntry: false })?.isFile() ?? false;
  const present = files.filter(isFile);
  const hashes = hashFiles(root, present);
  const blobs = new Map<string, string | null>(files.map((f) => [f, null]));
  present.forEach((f, i) => blobs.set(f, hashes[i] ?? null));
  return blobs;
}
