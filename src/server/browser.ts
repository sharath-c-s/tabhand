/** Browser identity on macOS: which browser owns an extension's socket, and which browser is the system default. */
import { homedir } from "node:os";
import { join } from "node:path";
import { runProcess } from "./osa.js";
import type { RunProcess } from "./osa.js";

const LOOKUP_TIMEOUT_MS = 2000;

const BROWSERS = [
  { name: "dia", app: "dia", bundleId: "company.thebrowser.dia" },
  { name: "chrome", app: "google chrome", bundleId: "com.google.chrome" },
  { name: "brave", app: "brave browser", bundleId: "com.brave.browser" },
  { name: "firefox", app: "firefox", bundleId: "org.mozilla.firefox" },
  { name: "safari", app: "safari", bundleId: "com.apple.safari" },
];
const byApp = (app: string) => BROWSERS.find((b) => b.app === app)?.name;
const byBundleId = (id: string) => BROWSERS.find((b) => b.bundleId === id)?.name;

/** Browser for an executable path, by the OUTERMOST `/<Name>.app/` segment. Dia's helper lives in ArcCore.framework and Chrome's helpers are nested apps, so neither the process name nor an inner segment identifies the browser. */
export function browserFromPath(path: string): string | undefined {
  const m = /\/([^/]+)\.app\//.exec(path.trim());
  return m ? byApp(m[1]!.toLowerCase()) : undefined;
}

/** Browser that owns the other end of a loopback TCP port, or undefined when unknown or the lookup fails. lsof lists both ends of the connection, so the daemon's own pid is skipped. */
export async function browserOfPeerPort(peerPort: number, run: RunProcess = runProcess): Promise<string | undefined> {
  try {
    const out = await run("lsof", ["-nP", `-iTCP:${peerPort}`, "-sTCP:ESTABLISHED", "-Fpc"], undefined, LOOKUP_TIMEOUT_MS);
    for (const line of out.split("\n")) {
      if (!line.startsWith("p")) continue;
      const pid = line.slice(1).trim();
      if (!/^\d+$/.test(pid) || Number(pid) === process.pid) continue;
      const b = browserFromPath(await run("ps", ["-o", "comm=", "-p", pid], undefined, LOOKUP_TIMEOUT_MS));
      if (b) return b;
    }
  } catch {
    // lookup is best effort: on failure the profile has no known browser, so it is never picked as the default (doctor shows caps.browser with a ?)
  }
  return undefined;
}

/** Browser name for the https handler in `plutil -convert json` output of the LaunchServices plist; undefined for an unknown handler. */
export function defaultBrowserFromPlutilJson(json: string): string | undefined {
  try {
    const handlers = (JSON.parse(json) as { LSHandlers?: { LSHandlerURLScheme?: string; LSHandlerRoleAll?: string }[] }).LSHandlers ?? [];
    const id = handlers.find((h) => h.LSHandlerURLScheme === "https")?.LSHandlerRoleAll;
    return id ? byBundleId(id.toLowerCase()) : undefined;
  } catch {
    return undefined;
  }
}

const LAUNCHSERVICES_PLIST = join(homedir(), "Library", "Preferences", "com.apple.LaunchServices", "com.apple.launchservices.secure.plist");

export async function readDefaultBrowser(run: RunProcess = runProcess): Promise<string | undefined> {
  try {
    return defaultBrowserFromPlutilJson(await run("plutil", ["-convert", "json", "-o", "-", LAUNCHSERVICES_PLIST], undefined, LOOKUP_TIMEOUT_MS));
  } catch {
    return undefined;
  }
}
