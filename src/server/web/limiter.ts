/** The shared cap on concurrent web work: page reads and yt-dlp runs wait in one queue per process. */
const MAX_ACTIVE = 4;
const MAX_PER_HOST = 2;

/** Counts running fetches overall and per host; a call over a limit waits in order instead of failing. */
export function createLimiter(maxActive: number, maxPerHost: number) {
  let active = 0;
  const perHost = new Map<string, number>();
  const waiting: { host: string; go: () => void }[] = [];
  const free = (host: string): boolean => active < maxActive && (perHost.get(host) ?? 0) < maxPerHost;
  const take = (host: string): void => {
    active++;
    perHost.set(host, (perHost.get(host) ?? 0) + 1);
  };
  function pump(): void {
    for (let i = 0; i < waiting.length; ) {
      const w = waiting[i]!;
      if (free(w.host)) {
        waiting.splice(i, 1);
        take(w.host);
        w.go();
      } else i++;
    }
  }
  return async function run<T>(host: string, fn: () => Promise<T>): Promise<T> {
    if (free(host) && waiting.length === 0) take(host);
    else await new Promise<void>((go) => (waiting.push({ host, go }), pump()));
    try {
      return await fn();
    } finally {
      active--;
      const n = (perHost.get(host) ?? 1) - 1;
      if (n <= 0) perHost.delete(host);
      else perHost.set(host, n);
      pump();
    }
  };
}

export const webLimit = createLimiter(MAX_ACTIVE, MAX_PER_HOST);
