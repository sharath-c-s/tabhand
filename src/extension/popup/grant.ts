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

async function show(api: GrantApi, g: GrantSpec): Promise<void> {
  g.state.textContent = `${g.label}: ${(await api.contains(g.request)) ? "granted" : "not granted"}`;
}

/** Shows the current grant and wires the button. request() needs the click's user gesture, so the handler calls it before any await. */
export async function wireGrant(api: GrantApi, g: GrantSpec): Promise<void> {
  await show(api, g);
  g.button.addEventListener("click", () => {
    api.request(g.request).then(
      () => show(api, g),
      (e: unknown) => {
        g.state.textContent = e instanceof Error ? e.message : String(e);
      },
    );
  });
}
