import { useEffect, useRef } from "react";
import { BOX, paint, show, type Layers, type View } from "./paint.js";
import { follow, JOY_MS, poseAt, REST, type Mood, type Pose } from "./pose.js";

/**
 * The mandrill, painted (paint.ts) and moved by a pose (pose.ts). At rest it breathes, blinks and looks at the pointer;
 * while agents work it thinks, a hand at its head, and when they are done it nods.
 */

const WHOLE: View = { x: BOX.x, y: 0, size: BOX.height };
/** The head alone, square. */
const CLOSE: View = { x: 24, y: 10, size: 192 };

const painted = new Map<number, Layers>();
/** Painting takes a moment, so each size is painted once. */
function layersFor(scale: number): Layers {
  const found = painted.get(scale) ?? paint(scale);
  painted.set(scale, found);
  return found;
}

const FRAME_MS = 1000 / 60;
/** At rest it moves slowly, and fewer frames do. */
const REST_FRAME_MS = 1000 / 24;
const BLINK_MS = 130;
const nextBlink = () => 2200 + Math.random() * 4200;

/** `height` in pixels. `done` counts what was finished; it nods at each. A small one rests without breathing, and so costs nothing. */
export function Mascot({ height, working = false, done = 0 }: { height: number; working?: boolean; done?: number }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const small = height < 80;
  const view = small ? CLOSE : WHOLE;
  const width = small ? height : (height * BOX.width) / BOX.height;
  const now = useRef({ working, done });
  const wake = useRef(() => {});
  now.current = { working, done };

  useEffect(() => {
    const el = canvas.current!;
    const density = Math.max(2, window.devicePixelRatio);
    el.width = Math.round(width * density);
    el.height = Math.round(height * density);
    const c = el.getContext("2d")!;
    const layers = layersFor(el.height / view.size);
    const draw = (p: Pose) => show(c, layers, p, view);
    let pose = REST;
    draw(pose);
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    let mood: Mood = "rest";
    let since = performance.now();
    let last = since;
    let laughed = now.current.done;
    let blink = since + nextBlink();
    let look = { x: 0, y: 0 };
    let frame = 0;
    let timer = 0;

    const step = (at: number) => {
      frame = 0;
      const { working, done } = now.current;
      const next: Mood = working ? "work" : done !== laughed || (mood === "joy" && at - since < JOY_MS) ? "joy" : "rest";
      if (next !== mood || done !== laughed) {
        mood = next;
        since = at;
      }
      laughed = done;
      const passed = at - last;
      if (passed >= (mood === "rest" ? REST_FRAME_MS : FRAME_MS) - 4) {
        const goal = poseAt(mood, at - since, look);
        if (small) goal.arm = 0; // there is only room for the head
        if (small && mood === "rest") goal.breath = 0;
        if (at >= blink) goal.eyes = 0;
        if (at >= blink + BLINK_MS) blink = at + nextBlink();
        const moved = follow(pose, goal, Math.min(passed, 100));
        const still = (Object.keys(moved) as (keyof Pose)[]).every((k) => Math.abs(moved[k] - goal[k]) < 0.004);
        pose = still ? goal : moved;
        last = at;
        draw(pose);
        // Nothing to do before the next blink.
        if (still && small && mood === "rest" && at < blink) return void (timer = window.setTimeout(go, blink - at));
      }
      go();
    };
    const go = () => {
      clearTimeout(timer);
      if (!frame && document.hasFocus()) frame = requestAnimationFrame(step);
      // Out of focus it only moves while there is work to show.
      else if (!frame && (now.current.working || mood !== "rest" || now.current.done !== laughed)) frame = requestAnimationFrame(step);
    };
    const onPointer = (e: PointerEvent) => {
      const box = el.getBoundingClientRect();
      const x = e.clientX - (box.left + box.width / 2);
      const y = e.clientY - (box.top + box.height * 0.33);
      const far = Math.hypot(x, y) + 160;
      look = { x: x / far, y: y / far };
      if (mood === "rest") go();
    };
    const onLeave = () => {
      look = { x: 0, y: 0 };
      go();
    };
    wake.current = go;
    window.addEventListener("pointermove", onPointer);
    document.documentElement.addEventListener("pointerleave", onLeave);
    window.addEventListener("focus", go);
    go();
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      window.removeEventListener("pointermove", onPointer);
      document.documentElement.removeEventListener("pointerleave", onLeave);
      window.removeEventListener("focus", go);
    };
  }, [height, width, view]);
  useEffect(() => wake.current(), [working, done]);

  return <canvas ref={canvas} className="mascot" aria-hidden="true" style={{ width, height }} />;
}
