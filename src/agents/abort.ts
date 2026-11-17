/**
 * An AbortController that follows `signal` for the length of one agent run.
 * Call `dispose()` when the run ends so long-lived signals (one per `mandrill index`
 * run, shared by every batch) do not collect a listener per batch.
 */
export function linkedAbortController(signal?: AbortSignal): { controller: AbortController; dispose: () => void } {
  const controller = new AbortController();
  if (!signal) return { controller, dispose: () => {} };
  if (signal.aborted) {
    controller.abort();
    return { controller, dispose: () => {} };
  }
  const onAbort = () => controller.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  return { controller, dispose: () => signal.removeEventListener("abort", onAbort) };
}
