export const DEBUGGER_TIMEOUT_MS = 10_000;
export const DEBUGGER_BUSY = "tab is being debugged (DevTools open?): close DevTools or activate the tab";

/** The slice of chrome.debugger used here, so tests can pass a mock. */
export interface DebuggerApi {
  attach(target: { tabId: number }, version: string): Promise<void>;
  sendCommand(target: { tabId: number }, method: string, params?: object): Promise<unknown>;
  detach(target: { tabId: number }): Promise<void>;
  onEvent: {
    addListener(cb: (source: { tabId?: number }, method: string, params?: unknown) => void): void;
    removeListener(cb: (source: { tabId?: number }, method: string, params?: unknown) => void): void;
  };
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`debugger ${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

function explain(e: unknown): Error {
  const msg = e instanceof Error ? e.message : String(e);
  return new Error(/Another debugger is already attached/i.test(msg) ? DEBUGGER_BUSY : msg);
}

/** Resolves with the params of the next `method` event from this tab. Call it before the action that fires the event. */
export type WaitFor = (method: string) => Promise<unknown>;

/** Attaches, runs fn with a timed `send` and `waitFor`, and detaches if attach succeeded, even when a command hangs. */
export async function withDebugger<T>(
  api: DebuggerApi,
  tabId: number,
  fn: (send: (method: string, params?: object) => Promise<unknown>, waitFor: WaitFor) => Promise<T>,
  timeoutMs = DEBUGGER_TIMEOUT_MS,
): Promise<T> {
  const target = { tabId };
  let attached = false;
  const waitFor: WaitFor = (method) => {
    let cb: Parameters<DebuggerApi["onEvent"]["addListener"]>[0] = () => undefined;
    const event = new Promise<unknown>((resolve) => {
      cb = (source, m, params) => {
        if (source.tabId === tabId && m === method) resolve(params);
      };
      api.onEvent.addListener(cb);
    });
    return withTimeout(event, timeoutMs, method).finally(() => api.onEvent.removeListener(cb));
  };
  try {
    await withTimeout(api.attach(target, "1.3"), timeoutMs, "attach");
    attached = true;
    return await fn((method, params) => withTimeout(api.sendCommand(target, method, params), timeoutMs, method), waitFor);
  } catch (e) {
    throw explain(e);
  } finally {
    // Detaching after a failed attach would kill another caller's session (DEBUGGER_BUSY case).
    if (attached) await withTimeout(api.detach(target), timeoutMs, "detach").catch(() => undefined);
  }
}
