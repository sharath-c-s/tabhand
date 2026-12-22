/** Firefox manifest derived from the Chromium one: event page instead of service worker, no debugger permission, a gecko id. */
export function firefoxManifest(base) {
  return {
    ...base,
    permissions: base.permissions.filter((p) => p !== "debugger"),
    background: { scripts: [base.background.service_worker], type: base.background.type },
    browser_specific_settings: { gecko: { id: "tabhand@local", strict_min_version: "128.0" } },
  };
}
