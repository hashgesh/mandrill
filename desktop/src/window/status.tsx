import type { Project } from "../shared.js";

/** Along the bottom: the branch, how full the context is, how fast the model writes, what the conversation cost and changed. The model stands beside it, under the list. */
export function StatusBar({ bar }: { bar: Project["bar"] }) {
  if (!bar) return null;
  const { effort, branch, context, used, speed, cost, added, removed } = bar;
  return (
    <div className="statusbar" role="group" aria-label="Status bar">
      {effort && <span title="How much the agents think; /effort changes it">{effort} effort</span>}
      {branch && <span title="Branch checked out">⎇ {branch}</span>}
      {context && (
        <span title={used === null ? "Tokens the model has before it" : "How full the model's context is; /compact makes room"}>
          Context {used !== null && <meter min={0} max={100} high={80} optimum={0} value={used} />} {context}
        </span>
      )}
      {speed && <span title="How fast the model wrote in the last turn, waiting for it included">{speed}</span>}
      {cost && <span title="What this conversation cost, the crew's work included">{cost}</span>}
      {added + removed > 0 && <span title="Lines Mandrill's own edits put in and took out"><ins>+{added}</ins> <del>-{removed}</del></span>}
    </div>
  );
}
