export const LAUNCHD_LABEL = "com.tabhand.daemon";

const xml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** launchd job that keeps `tabhand serve` running and logs to the config dir. */
export function buildPlist(opts: { node: string; script: string; log: string; env?: Record<string, string> }): string {
  const args = [opts.node, opts.script, "serve"].map((a) => `    <string>${xml(a)}</string>`).join("\n");
  const env = Object.entries(opts.env ?? {})
    .map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
${env ? `  <key>EnvironmentVariables</key>\n  <dict>\n${env}\n  </dict>\n` : ""}  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xml(opts.log)}</string>
  <key>StandardErrorPath</key><string>${xml(opts.log)}</string>
</dict>
</plist>
`;
}

export const ENV_KEYS = ["TABHAND_PORT", "TABHAND_MCP_PORT", "TABHAND_EXTENSION_IDS", "XDG_CONFIG_HOME"] as const;

/**
 * Finds `node` by walking PATH without resolving symlinks, so the plist gets a stable path such as
 * /opt/homebrew/bin/node instead of a versioned Cellar path that breaks on upgrade.
 */
export function resolveNode(pathVar: string, isExecutable: (file: string) => boolean): string | null {
  for (const dir of pathVar.split(":")) {
    if (dir && isExecutable(`${dir.replace(/\/$/, "")}/node`)) return `${dir.replace(/\/$/, "")}/node`;
  }
  return null;
}

/** Env for the plist: shell value wins, then the existing plist value. */
export function mergeEnv(
  shell: Record<string, string | undefined>,
  oldPlist: Record<string, string>,
): { env: Record<string, string>; keptFromPlist: string[] } {
  const env: Record<string, string> = {};
  const keptFromPlist: string[] = [];
  for (const k of ENV_KEYS) {
    if (shell[k]) env[k] = shell[k]!;
    else if (oldPlist[k]) {
      env[k] = oldPlist[k]!;
      keptFromPlist.push(k);
    }
  }
  return { env, keptFromPlist };
}
