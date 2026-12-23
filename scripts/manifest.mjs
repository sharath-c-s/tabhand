/** Firefox manifest derived from the Chromium one: event page instead of service worker, no debugger permission and no optional tabGroups, a gecko id. */
export function firefoxManifest(base) {
  // tabGroups is not declared for Firefox: Firefox support for it as an optional permission is unverified, so groups there rely on feature detection
  const { optional_permissions: _optional, ...rest } = base;
  return {
    ...rest,
    permissions: base.permissions.filter((p) => p !== "debugger"),
    background: { scripts: [base.background.service_worker], type: base.background.type },
    browser_specific_settings: { gecko: { id: "tabhand@local", strict_min_version: "128.0" } },
  };
}
