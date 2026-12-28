import type { Project } from "../shared.js";
import { pieces } from "./ansi.js";

/** The status line under the composer; what a command prints keeps its colours. */
export function Status({ status }: { status: Project["status"] }) {
  if (!status.lines.length) return null;
  return (
    <div className="status" data-own={status.own || undefined} aria-label="Status line">
      {status.lines.map((l, i) => (
        <div key={i}>
          {pieces(l).map((p, j) => (
            <span key={j} style={{ color: p.color, background: p.background, fontWeight: p.bold ? 600 : undefined, opacity: p.dim ? 0.65 : undefined, fontStyle: p.italic ? "italic" : undefined, textDecoration: p.underline ? "underline" : undefined }}>{p.text}</span>
          ))}
        </div>
      ))}
    </div>
  );
}
