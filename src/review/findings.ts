import { z } from "zod";

/** Ordered from most to least severe. */
export const SEVERITIES = ["critical", "major", "minor", "nit"] as const;
export type Severity = (typeof SEVERITIES)[number];

export const FindingSchema = z.object({
  severity: z.enum(SEVERITIES),
  category: z
    .string()
    .describe("Short kebab-case label, e.g. correctness, security, performance, tests, maintainability"),
  file: z.string().describe("Repository-relative path of the file the finding is in"),
  line: z.number().int().nullable().describe("1-indexed line in the new version of the file, or null"),
  title: z.string().describe("One-line statement of the problem"),
  detail: z.string().describe("Why it is a problem and the concrete scenario where it goes wrong"),
  suggestion: z.string().nullable().describe("How to fix it, or null"),
});

export const ReviewOutputSchema = z.object({
  summary: z.string().describe("Two or three sentences on what the change does and its overall quality"),
  findings: z.array(FindingSchema).describe("Findings ordered most severe first; empty if none"),
});

export type Finding = z.infer<typeof FindingSchema>;
export type ReviewOutput = z.infer<typeof ReviewOutputSchema>;

/** JSON Schema handed to the agent as its structured output format. */
export function reviewOutputJsonSchema(): Record<string, unknown> {
  const { $schema: _ignored, ...schema } = z.toJSONSchema(ReviewOutputSchema) as Record<string, unknown>;
  return schema;
}

export function severityRank(s: Severity): number {
  return SEVERITIES.indexOf(s);
}

export function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
}

export interface GateResult {
  passed: boolean;
  failOn: Severity;
  blocking: Finding[];
}

/** The review gate fails when any finding is at or above `failOn`. */
export function evaluateGate(findings: Finding[], failOn: Severity): GateResult {
  const blocking = findings.filter((f) => severityRank(f.severity) <= severityRank(failOn));
  return { passed: blocking.length === 0, failOn, blocking };
}
