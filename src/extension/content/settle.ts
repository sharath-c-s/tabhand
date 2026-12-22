/** Resolves once `target` has had no child-list mutations for quietMs, or after maxMs regardless. */
export function waitForQuiet(target: Node, quietMs = 300, maxMs = 3000): Promise<void> {
  return new Promise((resolve) => {
    let quiet: ReturnType<typeof setTimeout>;
    const observer = new MutationObserver(() => {
      clearTimeout(quiet);
      quiet = setTimeout(done, quietMs);
    });
    const cap = setTimeout(done, maxMs);
    function done(): void {
      clearTimeout(quiet);
      clearTimeout(cap);
      observer.disconnect();
      resolve();
    }
    observer.observe(target, { subtree: true, childList: true });
    quiet = setTimeout(done, quietMs);
  });
}
