export interface GrantApi {
  contains(p: { origins?: string[]; permissions?: string[] }): Promise<boolean>;
  request(p: { origins?: string[]; permissions?: string[] }): Promise<boolean>;
}

export interface GrantSpec {
  /** Shown as `<label>: granted` or `<label>: not granted`. */
  label: string;
  request: { origins?: string[]; permissions?: string[] };
  button: HTMLElement;
  state: HTMLElement;
}

async function renderGrantState(api: GrantApi, g: GrantSpec): Promise<void> {
  g.state.textContent = `${g.label}: ${(await api.contains(g.request)) ? "granted" : "not granted"}`;
}

/** Shows the current grant and wires the button. request() needs the click's user gesture, so the handler calls it before any await. */
export async function wireGrant(api: GrantApi, g: GrantSpec): Promise<void> {
  await renderGrantState(api, g);
  g.button.addEventListener("click", () => {
    api.request(g.request).then(
      () => renderGrantState(api, g),
      (e: unknown) => {
        g.state.textContent = e instanceof Error ? e.message : String(e);
      },
    );
  });
}

/** wireGrant that never rejects, so the rest of the popup keeps working when a browser refuses the permission call. `declared` false hides the control: the browser build does not declare the permission, so the button could only fail. */
export async function wireGrantSafely(api: GrantApi, g: GrantSpec, declared = true): Promise<void> {
  if (!declared) {
    g.button.hidden = true;
    g.state.hidden = true;
    return;
  }
  try {
    await wireGrant(api, g);
  } catch (e) {
    g.state.textContent = e instanceof Error ? e.message : String(e);
  }
}
