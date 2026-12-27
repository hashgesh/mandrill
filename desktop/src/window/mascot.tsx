import { useEffect, useRef } from "react";
import { BOX, paint, show, type View } from "./paint.js";
import { follow, JOY_MS, poseAt, REST, type Mood, type Pose } from "./pose.js";
import { paintPortrait, showPortrait, speciesOf } from "./troop.js";

/**
 * The mandrill, painted (paint.ts), and the other agents (troop.ts), moved by a pose (pose.ts). At rest it breathes, blinks and looks at the pointer;
 * while agents work it thinks, a hand at its head, and when they are done it nods. The others do the same without the hand.
 */

const WHOLE: View = { x: BOX.x, y: 0, size: BOX.height };
/** The head alone, square. */
const CLOSE: View = { x: 24, y: 10, size: 192 };

const painted = new Map<string, (c: CanvasRenderingContext2D, p: Pose) => void>();
/** What draws an agent at a size. Painting takes a moment, so each is painted once. */
function drawerOf(agent: string, scale: number, view: View): (c: CanvasRenderingContext2D, p: Pose) => void {
  const species = speciesOf(agent);
  const key = `${species} ${scale} ${view.size}`;
  let draw = painted.get(key);
  if (!draw) {
    if (species) {
      const portrait = paintPortrait(species, scale);
      draw = (c, p) => showPortrait(c, portrait, p, view);
    } else {
      const layers = paint(scale);
      draw = (c, p) => show(c, layers, p, view);
    }
    painted.set(key, draw);
  }
  return draw;
}

const FRAME_MS = 1000 / 30;
/** At rest it moves slowly and a small one moves by less than a pixel, so fewer frames do. */
const SLOW_FRAME_MS = 1000 / 20;
const BLINK_MS = 130;
const nextBlink = () => 2200 + Math.random() * 4200;

/** An agent, the mandrill unless another is named, `height` pixels high. `still`: a picture that never moves. `done` counts what was finished; it nods at each. A small one rests without breathing, and so costs nothing. */
export function Mascot({ agent = "Mandrill", height, still = false, working = false, done = 0 }: { agent?: string; height: number; still?: boolean; working?: boolean; done?: number }) {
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
    const drawIn = drawerOf(agent, el.height / view.size, view);
    const draw = (p: Pose) => drawIn(c, p);
    let pose = REST;
    draw(pose);
    if (still || matchMedia("(prefers-reduced-motion: reduce)").matches) return;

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
      const pace = small || mood === "rest" ? SLOW_FRAME_MS : FRAME_MS;
      // On beats all of them share: each picture on a beat of its own would have the window drawn anew for each.
      if (Math.floor(at / pace) !== Math.floor(last / pace)) {
        const goal = poseAt(mood, at - since, look);
        if (small) goal.arm = 0; // there is only room for the head
        if (small && mood === "rest") goal.breath = 0;
        if (at >= blink) goal.eyes = 0;
        if (at >= blink + BLINK_MS) blink = at + nextBlink();
        const moved = follow(pose, goal, Math.min(at - last, 100));
        const settled = (Object.keys(moved) as (keyof Pose)[]).every((k) => Math.abs(moved[k] - goal[k]) < 0.004);
        pose = settled ? goal : moved;
        last = at;
        draw(pose);
        // Nothing to do before the next blink.
        if (settled && small && mood === "rest" && at < blink) return void (timer = window.setTimeout(go, blink - at));
      }
      // Asking for a frame has one drawn even when nothing changed, so it is asked for when the next beat is due.
      timer = window.setTimeout(go, pace - (performance.now() % pace) + 1);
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
      wake.current = () => {}; // else what comes next would wake this one, and be drawn over
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      window.removeEventListener("pointermove", onPointer);
      document.documentElement.removeEventListener("pointerleave", onLeave);
      window.removeEventListener("focus", go);
    };
  }, [agent, still, height, width, view, small]);
  useEffect(() => wake.current(), [working, done]);

  return <canvas ref={canvas} className="mascot" data-agent={agent} aria-hidden="true" style={{ width, height }} />;
}
