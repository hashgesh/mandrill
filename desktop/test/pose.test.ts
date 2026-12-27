import { describe, expect, it } from "vitest";
import { follow, JOY_MS, poseAt, REST, type Pose } from "../src/window/pose.js";

/** The pose after `ms` of a mood, a frame at a time. */
function after(from: Pose, mood: Parameters<typeof poseAt>[0], ms: number): Pose {
  let pose = from;
  for (let t = 0; t < ms; t += 16) pose = follow(pose, poseAt(mood, t), 16);
  return pose;
}

describe("the mascot's poses", () => {
  it("raise the hand to the head for work, nod when it is done, and come back to rest", () => {
    const work = after(REST, "work", 1500);
    expect(work.arm).toBeGreaterThan(0.99);
    const joy = after(work, "joy", 1500);
    expect(joy.arm).toBeLessThan(0.01);
    expect(joy.grin).toBeGreaterThan(0.99);
    const rest = after(joy, "rest", 2000);
    for (const key of ["arm", "glee", "tilt", "lift", "scratch"] as const) expect(rest[key]).toBeCloseTo(REST[key], 2);
  });

  it("never jump, and stay within what the drawing can show", () => {
    for (const mood of ["rest", "work", "joy"] as const) {
      let pose = after(REST, "work", 700); // caught in the middle of something
      for (let t = 0; t < JOY_MS * 3; t += 16) {
        const next = follow(pose, poseAt(mood, t, { x: 1, y: -1 }), 16);
        expect(Math.abs(next.arm - pose.arm)).toBeLessThan(0.13);
        expect(Math.abs(next.tilt - pose.tilt)).toBeLessThan(2.5);
        for (const key of ["eyes", "glee", "grin", "arm", "breath"] as const) {
          expect(next[key]).toBeGreaterThanOrEqual(0);
          expect(next[key]).toBeLessThanOrEqual(1);
        }
        pose = next;
      }
    }
  });
});
