import { useEffect, useRef } from "react";

/**
 * The mandrill. At rest it sits and blinks, while agents work it scratches its head, and when they are done it smiles.
 * mascot-light.png and mascot-dark.png hold the same frames, cut from the mascot's clip at 12 a second; the dark one has
 * a lighter outline and fur, to stand out from the ground.
 */

const FRAME = { width: 50, height: 44 };
const COLS = 11;
const ROWS = 7;
const FRAME_MS = 83;
const REST = 0;
const BLINK = 1;
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
type Clip = [frame: number, ms: number][];
const play = (from: number, to: number): Clip => range(from, to).map((f) => [f, FRAME_MS]);

const rest = (): Clip => [[REST, 3000 + Math.random() * 4000], [BLINK, 130], [REST, 200]];
const THINK: Clip = [...play(2, 26), [REST, 900]];
const SMILE: Clip = [...play(27, 66), [66, 500], [BLINK, 130]];

/** `scale`: whole numbers keep the pixels square. `done` counts what was finished; it smiles at each. */
export function Mascot({ scale, working = false, done = 0 }: { scale: number; working?: boolean; done?: number }) {
  const el = useRef<HTMLDivElement>(null);
  const mood = useRef({ working, done });
  const wake = useRef(() => {});
  mood.current = { working, done };

  useEffect(() => {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let timer = 0;
    let clip: Clip = [];
    let resting = false;
    let smiled = mood.current.done;
    const step = () => {
      if (!clip.length) {
        const { working, done } = mood.current;
        resting = !working && done === smiled;
        clip = working ? [...THINK] : resting ? rest() : [...SMILE];
        smiled = done;
      }
      const [frame, ms] = clip.shift()!;
      el.current!.style.backgroundPosition = `${-(frame % COLS) * FRAME.width * scale}px ${-Math.floor(frame / COLS) * FRAME.height * scale}px`;
      timer = window.setTimeout(step, ms);
    };
    // Only rest is broken off; a clip under way plays to its end, or the arm would vanish from the head.
    wake.current = () => {
      if (!resting) return;
      clearTimeout(timer);
      clip = [];
      step();
    };
    step();
    return () => clearTimeout(timer);
  }, [scale]);
  useEffect(() => wake.current(), [working, done]);

  return <div ref={el} className="mascot" aria-hidden="true" style={{ width: FRAME.width * scale, height: FRAME.height * scale, backgroundSize: `${COLS * FRAME.width * scale}px ${ROWS * FRAME.height * scale}px` }} />;
}
