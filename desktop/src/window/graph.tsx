import dagre from "@dagrejs/dagre";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { NodeState, NodeStatus, TaskNode } from "../../../src/graph/schema.js";
import { AGENTS, atWork, sayWorking, stopsOf, workingOn } from "../../../src/tui/agents.js";
import type { Project } from "../shared.js";
import { money, took } from "./format.js";
import { Mascot } from "./mascot.js";

/** A plan, or the steps of one change, as cards joined by lines: what runs at the same time stands side by side. */

const CARD = { width: 256, height: 74 };
const STEP = { width: 216, height: 40 };

export const WORD: Record<NodeStatus, string> = { pending: "Waiting", running: "Running", passed: "Passed", failed: "Failed", blocked: "Blocked", cancelled: "Cancelled" };

/** An agent's own colour, light or deep. */
const colour = (agent: string, deep = false) => `rgb(${stopsOf(agent)[deep ? 0 : 1]!.join(" ")})`;
export const Agent = ({ name }: { name: string }) => (
  <span className="agent" style={{ "--agent": colour(name), "--agent-deep": colour(name, true) } as React.CSSProperties}>
    {name}
  </span>
);

/** Agents at work, each with its portrait. */
export const AtWork = ({ names }: ReturnType<typeof atWork>) => names.map(({ name, count }) => <span key={name} className="worker"><Mascot agent={name} height={34} working /><Agent name={name} />{count > 1 && <small>×{count}</small>}</span>);

const time = (s: NodeState | undefined, now: number) => (s?.startedAt ? took((s.finishedAt ? Date.parse(s.finishedAt) : now) - Date.parse(s.startedAt)) : "");

function layout(nodes: TaskNode[], size: { width: number; height: number }) {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "TB", nodesep: 20, ranksep: 38, marginx: 4, marginy: 4 });
  const ids = new Set(nodes.map((n) => n.id));
  for (const n of nodes) g.setNode(n.id, { ...size });
  const edges = nodes.flatMap((n) => n.dependsOn.filter((d) => ids.has(d)).map((d) => [d, n.id] as const));
  for (const [a, b] of edges) g.setEdge(a, b, {});
  dagre.layout(g);
  const { width = 0, height = 0 } = g.graph();
  return {
    width,
    height,
    at: new Map(nodes.map((n) => [n.id, { x: g.node(n.id).x - size.width / 2, y: g.node(n.id).y - size.height / 2 }])),
    lines: edges.map(([a, b]) => ({ a, b, points: (g.edge(a, b).points ?? []) as { x: number; y: number }[] })),
  };
}

/** A smooth line through dagre's points, leaving and arriving straight up and down. */
function curve(points: { x: number; y: number }[]): string {
  const [first, ...rest] = points;
  if (!first) return "";
  let from = first;
  let d = `M${first.x},${first.y}`;
  for (const p of rest) {
    const mid = (from.y + p.y) / 2;
    d += ` C${from.x},${mid} ${p.x},${mid} ${p.x},${p.y}`;
    from = p;
  }
  return d;
}

export const PLAN = ["graph", "busy", "working", "branch"] as const;
export const PlanView = memo(function PlanView({ project, waiting, now, onRun, onChanges, onMerge, onClose }: { project: Pick<Project, (typeof PLAN)[number]>; waiting: boolean; now: number; onRun: (id: string) => void; onChanges: (id: string) => void; onMerge: (id: string) => void; onClose: () => void }) {
  const { graph, state, steps, workers, open } = project.graph!;
  const [picked, setPicked] = useState<string | null>(null);
  const room = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const watch = new ResizeObserver(([e]) => setWidth(e!.contentRect.width));
    watch.observe(room.current!);
    return () => watch.disconnect();
  }, []);
  useEffect(() => setPicked(null), [graph.id]);
  const size = steps ? STEP : CARD;
  const shape = JSON.stringify(graph.nodes.map((n) => [n.id, n.dependsOn]));
  const l = useMemo(() => layout(graph.nodes, size), [shape, size]);
  // Shrinks to the room there is, as far as the cards can still be read; past that it scrolls.
  const scale = width ? Math.min(1, Math.max(0.62, width / l.width)) : 1;
  const status = (id: string): NodeStatus => state?.nodes[id]?.status ?? "pending";
  const count = (s: NodeStatus) => graph.nodes.filter((n) => status(n.id) === s).length;
  const passed = count("passed");
  const cost = graph.costUsd + Object.values(state?.nodes ?? {}).reduce((sum, n) => sum + n.costUsd, 0) + (state?.finalReview?.costUsd ?? 0);
  const review = state?.finalReview;
  const finished = passed === graph.nodes.length && review?.passed !== false;
  const node = graph.nodes.find((n) => n.id === picked);
  // Who works on the plan as a whole, as in the final review.
  const running = project.busy?.label === "run" ? project.working : null;
  const overall = steps ? undefined : workingOn(running);
  return (
    <section className="plan" aria-label={steps ? "The change under way" : "Plan"}>
      <header>
        <div>
          <h2>{graph.goal.split("\n")[0]}</h2>
          <p className="facts">
            {steps ? (
              <span>One change, step {graph.nodes.length}</span>
            ) : (
              <>
                <span>{state ? `${passed} of ${graph.nodes.length} passed` : `${graph.nodes.length} ${graph.nodes.length === 1 ? "node" : "nodes"}, not run yet`}</span>
                {(["running", "failed", "blocked"] as const).map((s) => count(s) > 0 && <span key={s} data-status={s}>{count(s)} {WORD[s].toLowerCase()}</span>)}
                {review && <span data-status={review.passed ? "passed" : "failed"}>Final review {review.passed ? "passed" : "failed"}</span>}
                {cost > 0 && <span>{money(cost)}</span>}
              </>
            )}
          </p>
        </div>
        {!steps && !project.busy && !finished && <button className="primary" disabled={waiting} onClick={() => onRun(graph.id)}>{state ? "Continue run" : "Run plan"}</button>}
        {!steps && project.branch && <button onClick={() => onChanges(graph.id)}>Changes</button>}
        {!steps && project.branch?.into && <button className="primary" onClick={() => onMerge(graph.id)}>Merge into {project.branch.into}</button>}
        <button className="icon" onClick={onClose} aria-label="Hide the plan" title="Hide the plan (ctrl+g)">
          <svg viewBox="0 0 16 16" width="14" height="14"><path d="M3.5 3.5l9 9m0-9l-9 9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
        </button>
      </header>
      {!steps && (
        <div className="progress" role="img" aria-label={`${passed} of ${graph.nodes.length} passed`}>
          {(["passed", "running", "failed", "blocked", "cancelled"] as const).map((s) => <i key={s} data-status={s} style={{ flexGrow: count(s) }} />)}
          <i style={{ flexGrow: count("pending") }} />
        </div>
      )}
      <div className="canvas" ref={room}>
        <div style={{ width: l.width * scale, height: l.height * scale, margin: "0 auto" }}>
          <div className="graph" style={{ width: l.width, height: l.height, transform: `scale(${scale})` }}>
            <svg width={l.width} height={l.height} aria-hidden="true">
              {l.lines.map((e) => <path key={`${e.a} ${e.b}`} d={curve(e.points)} data-status={status(e.b)} />)}
            </svg>
            {graph.nodes.map((n) => {
              const st = status(n.id);
              const on = st === "running" ? workingOn(running, n.id) : undefined;
              const worker = workers[n.id] || (n.kind === "explore" ? "Gibbon" : "Capuchin");
              const named = steps ? AGENTS.find((a) => n.id.startsWith(a)) : on?.name;
              const who = named || worker;
              const ns = state?.nodes[n.id];
              return (
                <button
                  key={n.id}
                  className="node"
                  data-status={st}
                  aria-pressed={picked === n.id}
                  disabled={steps}
                  style={{ ...size, translate: `${l.at.get(n.id)!.x}px ${l.at.get(n.id)!.y}px`, "--agent": colour(who) } as React.CSSProperties}
                  onClick={() => setPicked(picked === n.id ? null : n.id)}
                >
                  {/* A step that only runs a command has no agent. */}
                  {(!steps || named) && <Mascot agent={who} height={steps ? 32 : 48} still={st !== "running"} working={st === "running"} />}
                  <span className="words">
                    <span className="top">
                      <b>{n.id}</b>
                      <time>{time(ns, now)}</time>
                    </span>
                    {!steps && (
                      <span className="under">
                        <span>{(on && sayWorking(on)) ?? (st === "pending" || st === "passed" ? worker : WORD[st])}</span>
                        {ns && ns.costUsd > 0 && <span>{money(ns.costUsd)}</span>}
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
        {overall && <p className="phase">{overall.name ? <Mascot agent={overall.name} height={48} working /> : <i className="pulse" />}{sayWorking(overall)}</p>}
        {!node && !!open?.length && (
          <div className="open">
            <h3>Not blocking, worth a look</h3>
            <ul>{open.map((o, i) => <li key={i}><b>{o.from}</b> {o.text}</li>)}</ul>
          </div>
        )}
      </div>
      {node && <NodeDetails node={node} state={state?.nodes[node.id]} worker={workers[node.id] || (node.kind === "explore" ? "Gibbon" : "Capuchin")} now={now} onClose={() => setPicked(null)} />}
    </section>
  );
});

function NodeDetails({ node, state, worker, now, onClose }: { node: TaskNode; state?: NodeState; worker: string; now: number; onClose: () => void }) {
  const st = state?.status ?? "pending";
  return (
    <aside className="details">
      <header>
        <h3>{node.id}</h3>
        <span className="tag" data-status={st}>{WORD[st]}</span>
        <button className="quiet" onClick={onClose}>Close</button>
      </header>
      {state?.reason && <p className="reason">{state.reason}</p>}
      <p>{node.goal}</p>
      <dl>
        <dt>Agent</dt>
        <dd className="worker"><Mascot agent={worker} height={34} still={st !== "running"} working={st === "running"} /><Agent name={worker} /></dd>
        {node.dependsOn.length > 0 && <><dt>After</dt><dd>{node.dependsOn.join(", ")}</dd></>}
        {node.writes.length > 0 && <><dt>May change</dt><dd className="mono">{node.writes.join("\n")}</dd></>}
        {!!node.acceptance?.length && <><dt>Done when</dt><dd><ul>{node.acceptance.map((a, i) => <li key={i}>{a}</li>)}</ul></dd></>}
        {state?.startedAt && <><dt>Took</dt><dd>{time(state, now)}{state.costUsd > 0 && `, ${money(state.costUsd)}`}</dd></>}
      </dl>
    </aside>
  );
}
