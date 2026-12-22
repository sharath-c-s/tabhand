/** Text for `tabhand setup <browser>` and the PATH line of `tabhand doctor`. Pure: nothing here changes the machine. */
import { join } from "node:path";
import { SEARXNG_SIDECAR_URL } from "./web/search.js";

interface ChromiumSetup {
  name: string;
  extensionsUrl: string;
}

// ponytail: dia://extensions is unverified; Dia is Chromium, so chrome://extensions may be the working address
const CHROMIUM: Record<string, ChromiumSetup> = {
  dia: { name: "Dia", extensionsUrl: "dia://extensions" },
  chrome: { name: "Chrome", extensionsUrl: "chrome://extensions" },
  brave: { name: "Brave", extensionsUrl: "brave://extensions" },
};

export const SETUP_BROWSERS = [...Object.keys(CHROMIUM), "firefox", "safari"];

const numbered = (steps: string[]): string => steps.map((s, i) => `${i + 1}. ${s}`).join("\n");

/** The steps for one browser; `distDir` is the folder that holds extension/ and extension-firefox/. */
export function setupSteps(browser: string | undefined, distDir: string): string {
  const key = browser?.toLowerCase() ?? "";
  const c = CHROMIUM[key];
  if (key === "search") {
    return [
      "Optional local SearXNG for `tabhand search`. This prints commands only and changes nothing. Needs Docker.",
      numbered([
        "export SEARXNG_SECRET=$(openssl rand -hex 32)",
        `docker compose -f ${join(distDir, "..", "docker", "searxng", "compose.yml")} up -d`,
        "tabhand config set search.backend searxng",
        `tabhand config set search.searxng_url ${SEARXNG_SIDECAR_URL}`,
      ]),
    ].join("\n");
  }
  if (c) {
    return [
      `${c.name}: load the extension once per profile.`,
      numbered([
        `Open ${c.extensionsUrl} and turn on Developer mode.`,
        `Click Load unpacked and pick ${join(distDir, "extension")}.`,
        "Run `tabhand pair-code`, open the tabhand popup, paste the code, set a Profile name, click Save.",
        "In the popup click Grant page access (the browser asks once for all sites).",
        "Run `tabhand doctor`: the profile should show up with ok.",
      ]),
    ].join("\n");
  }
  if (key === "firefox") {
    return [
      "Firefox 128 or newer. The Firefox build has no debugger API: trusted typing, press, the upload fallback and watch are not available there (fill reports verified: false instead).",
      numbered([
        "Open about:debugging#/runtime/this-firefox and click Load Temporary Add-on.",
        `Pick ${join(distDir, "extension-firefox", "manifest.json")}. A temporary add-on is gone after Firefox restarts.`,
        "To keep it: sign it as unlisted on addons.mozilla.org (web-ext sign --channel unlisted) and install the signed file.",
        "Run `tabhand pair-code`, open the tabhand popup, paste the code, set a Profile name, click Save.",
        "In the popup click Grant page access.",
        "Run `tabhand doctor`: the profile should show up as firefox with ok.",
      ]),
    ].join("\n");
  }
  if (key === "safari") {
    return [
      "Safari is driven through macOS Automation, with no extension. Handles look like safari:1002 (window*1000+tab) and are positional: they can shift when tabs or windows open, close or move, so list again before acting. press, upload, shot and watch are not available.",
      numbered([
        "Safari > Settings > Advanced: turn on Show features for web developers.",
        "In the Develop menu turn on Allow JavaScript from Apple Events.",
        "Run `tabhand tabs`: macOS asks once to let your terminal control Safari. Allow it (System Settings > Privacy & Security > Automation).",
        "Run `tabhand doctor`: safari should show up with ok.",
      ]),
    ].join("\n");
  }
  throw new Error(`usage: tabhand setup <${[...SETUP_BROWSERS, "search"].join("|")}>`);
}

/** The `tabhand on PATH` line: first executable named tabhand in a PATH-style string. */
export function pathLine(pathEnv: string, isExecutable: (file: string) => boolean): string {
  for (const dir of pathEnv.split(":").filter(Boolean)) {
    const file = join(dir, "tabhand");
    if (isExecutable(file)) return `tabhand on PATH: yes (${file})`;
  }
  return "tabhand on PATH: no (add dist/cli.js to PATH as tabhand, for example npm link)";
}
