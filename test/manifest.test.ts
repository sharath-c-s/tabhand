import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { firefoxManifest } from "../scripts/manifest.mjs";

const chromium = JSON.parse(readFileSync("src/extension/manifest.json", "utf8"));

describe("firefoxManifest", () => {
  it("is the Chromium manifest with an event page, no debugger and a gecko id", () => {
    const before = JSON.stringify(chromium);
    expect(firefoxManifest(chromium)).toMatchInlineSnapshot(`
      {
        "action": {
          "default_popup": "popup.html",
        },
        "background": {
          "scripts": [
            "background.js",
          ],
          "type": "module",
        },
        "browser_specific_settings": {
          "gecko": {
            "id": "tabhand@local",
            "strict_min_version": "128.0",
          },
        },
        "description": "Lets coding agents drive browser tabs through a local tabhand server.",
        "manifest_version": 3,
        "name": "tabhand",
        "optional_host_permissions": [
          "<all_urls>",
        ],
        "permissions": [
          "storage",
          "tabs",
          "alarms",
          "scripting",
        ],
        "version": "0.0.1",
      }
    `);
    expect(JSON.stringify(chromium)).toBe(before);
  });

  it("keeps the Chromium manifest on the service worker with the debugger", () => {
    expect(chromium.background.service_worker).toBe("background.js");
    expect(chromium.permissions).toContain("debugger");
    expect(firefoxManifest(chromium)["background"]).not.toHaveProperty("service_worker");
  });
});
