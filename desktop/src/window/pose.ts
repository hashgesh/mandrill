/** How the mascot holds itself: numbers the drawing follows, each reached smoothly from wherever it was. */

export interface Pose {
  /** Degrees; to the left below 0. */
  tilt: number;
  /** The head's place: above its rest below 0. */
  lift: number;
  /** 1 open, 0 shut. */
  eyes: number;
  /** 1: narrowed from below, as in a smile. */
  glee: number;
  /** Where the eyes look, -1 to 1 each way. */
  lookX: number;
  lookY: number;
  /** 0 to 1: the mouth from closed to a smile. */
  grin: number;
  /** -1 to 1: the brows from down to up. */
  brows: number;
  /** 0: the arm rests, 1: its hand is at the head. */
  arm: number;
  /** The hand's way along the head while it scratches, -1 to 1. */
  scratch: number;
  /** 0 to 1: breathed in. */
  breath: number;
}

export const REST: Pose = { tilt: 0, lift: 0, eyes: 1, glee: 0, lookX: 0, lookY: 0, grin: 0.15, brows: 0, arm: 0, scratch: 0, breath: 0 };
export type Mood = "rest" | "work" | "joy";

export const JOY_MS = 3200;
const SCRATCH_MS = 2600;
const THINK_MS = 2400;

const breath = (ms: number, every: number) => (1 - Math.cos((ms / every) * 2 * Math.PI)) / 2;

/** The pose to go to, `ms` into a mood. `look` is where something worth looking at is. */
export function poseAt(mood: Mood, ms: number, look: { x: number; y: number } = { x: 0, y: 0 }): Pose {
  switch (mood) {
    case "rest":
      return { ...REST, lookX: look.x, lookY: look.y, tilt: look.x * 2.5, breath: breath(ms, 4200) };
    case "work": {
      // It scratches, holds still with an idea half there, and scratches again.
      const at = ms % (SCRATCH_MS + THINK_MS);
      const scratching = at < SCRATCH_MS;
      const other = Math.floor(ms / (SCRATCH_MS + THINK_MS)) % 2 ? -1 : 1;
      return {
        ...REST,
        arm: 1,
        tilt: scratching ? -6 : -3.5,
        lift: 1,
        scratch: scratching ? Math.sin((at / 1000) * 2 * Math.PI * 2) : 0,
        lookX: scratching ? 0.55 : -0.7 * other,
        lookY: scratching ? -0.75 : -0.45,
        eyes: scratching ? 0.82 : 1,
        brows: scratching ? -0.5 : 0.8,
        grin: 0,
        breath: breath(ms, 3400),
      };
    }
    case "joy": {
      const fade = Math.max(0, 1 - ms / JOY_MS);
      return { ...REST, grin: 1, glee: 1, brows: 0.4, lift: 3.5 * Math.sin((ms / 1000) * Math.PI * 1.7) ** 2 * fade, tilt: 0, breath: 0.6 };
    }
  }
}

/** `from` on its way to `to` after `ms`; quick parts take less time than heavy ones. */
export function follow(from: Pose, to: Pose, ms: number): Pose {
  const share = (time: number) => 1 - Math.exp(-ms / time);
  const PACE: Partial<Record<keyof Pose, number>> = { scratch: 25, eyes: 28, lookX: 70, lookY: 70, arm: 130, lift: 70, breath: 60 };
  const next = { ...to };
  for (const key of Object.keys(to) as (keyof Pose)[]) next[key] = from[key] + (to[key] - from[key]) * share(PACE[key] ?? 110);
  return next;
}
