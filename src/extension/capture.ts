/** The slice of chrome.tabs used for capture, so tests can pass a fake. */
export interface CaptureTabsApi {
  query(info: { active: true; windowId: number }): Promise<Array<{ id?: number }>>;
  update(tabId: number, props: { active: true }): Promise<unknown>;
  get(tabId: number): Promise<unknown>;
  captureVisibleTab(windowId: number, opts: { format: "jpeg"; quality: number }): Promise<string>;
}

export const PAINT_DELAY_MS = 150;

/**
 * Captures a tab via captureVisibleTab, which only sees the active tab: a background tab is
 * activated first and the previously active tab is restored afterwards, even when capture fails.
 */
export async function captureTab(
  tabs: CaptureTabsApi,
  tab: { id: number; windowId: number; active: boolean },
  ready: () => Promise<void>,
  paintMs = PAINT_DELAY_MS,
): Promise<string> {
  const opts = { format: "jpeg", quality: 60 } as const;
  if (tab.active) return tabs.captureVisibleTab(tab.windowId, opts);
  const previous = (await tabs.query({ active: true, windowId: tab.windowId }))[0]?.id;
  await tabs.update(tab.id, { active: true });
  try {
    await ready();
    await new Promise((r) => setTimeout(r, paintMs));
    return await tabs.captureVisibleTab(tab.windowId, opts);
  } finally {
    // the user may have closed the previous tab meanwhile
    if (previous !== undefined && (await tabs.get(previous).then(() => true, () => false))) {
      await tabs.update(previous, { active: true }).catch(() => undefined);
    }
  }
}
