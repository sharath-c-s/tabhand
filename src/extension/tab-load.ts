const LOAD_TIMEOUT_MS = 15_000;

/** The slice of chrome.tabs used to wait for a load, so tests can pass a fake. */
export interface LoadTabsApi<T extends { status?: string } = { status?: string }> {
  get(tabId: number): Promise<T>;
  onUpdated: {
    addListener(fn: (id: number, info: { status?: string }) => void): void;
    removeListener(fn: (id: number, info: { status?: string }) => void): void;
  };
}

export class LoadTimeoutError extends Error {}

/** Waits for status "complete"; start() runs after the listener is armed so a reload cannot be missed. */
export function waitComplete(
  tabs: LoadTabsApi<{ status?: string }>,
  tabId: number,
  start?: () => Promise<unknown>,
  timeoutMs = LOAD_TIMEOUT_MS,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = (err?: Error) => {
      clearTimeout(timer);
      tabs.onUpdated.removeListener(listener);
      if (err) reject(err);
      else resolve();
    };
    const listener = (id: number, info: { status?: string }) => {
      if (id === tabId && info.status === "complete") done();
    };
    const timer = setTimeout(() => done(new LoadTimeoutError(`tab ${tabId} did not finish loading in ${timeoutMs / 1000} s`)), timeoutMs);
    tabs.onUpdated.addListener(listener);
    (start ? start() : tabs.get(tabId).then((t) => t.status === "complete" && done())).catch((e: unknown) =>
      done(e instanceof Error ? e : new Error(String(e))),
    );
  });
}

/** Waits for the load like waitComplete, but a slow page is not an error: the caller gets the tab as it is after the cap. */
export async function waitForOpenedTab<T extends { status?: string }>(
  tabs: LoadTabsApi<T>,
  tabId: number,
  start?: () => Promise<unknown>,
  timeoutMs = LOAD_TIMEOUT_MS,
): Promise<T> {
  await waitComplete(tabs, tabId, start, timeoutMs).catch((e: unknown) => {
    if (!(e instanceof LoadTimeoutError)) throw e;
  });
  return tabs.get(tabId);
}
