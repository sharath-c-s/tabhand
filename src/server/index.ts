#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultConfigDir } from "../shared/config-dir.js";
import { DEFAULT_MCP_PORT, DEFAULT_PORT, parsePort } from "../shared/constants.js";
import { loadOrCreateSecret, startBridge } from "./bridge.js";
import { browserOfPeerPort } from "./browser.js";
import { loadOrCreateToken, startHttp } from "./http.js";
import { openStore } from "./store.js";
import type { Store } from "./store.js";
import { LAUNCHD_LABEL, buildPlist, mergeEnv, resolveNode } from "./launchd.js";

const USAGE = "usage: tabhand <serve | pair-code | mcp-token | install>";

function portFromEnv(name: string, fallback: number): number {
  const raw = process.env[name] ?? String(fallback);
  const port = parsePort(raw);
  if (port === null) {
    console.error(`tabhand: invalid ${name} "${raw}": use a whole number from 1 to 65535`);
    process.exit(1);
  }
  return port;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const BOOTSTRAP_TRIES = 5;

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

async function install(): Promise<void> {
  // validate before touching any file or launchd
  const mcpPort = portFromEnv("TABHAND_MCP_PORT", DEFAULT_MCP_PORT);
  portFromEnv("TABHAND_PORT", DEFAULT_PORT);
  const configDir = defaultConfigDir();
  const token = loadOrCreateToken(configDir);

  const dir = join(homedir(), "Library", "LaunchAgents");
  const plist = join(dir, `${LAUNCHD_LABEL}.plist`);
  let oldPlist: Record<string, string> = {};
  if (existsSync(plist)) {
    try {
      const json = JSON.parse(execFileSync("plutil", ["-convert", "json", "-o", "-", plist], { encoding: "utf8" }));
      oldPlist = json.EnvironmentVariables ?? {};
    } catch {
      console.error(`could not read the existing ${plist}; its env values are not kept`);
    }
  }
  const { env, keptFromPlist } = mergeEnv(process.env, oldPlist);
  for (const k of keptFromPlist) console.log(`${k} kept from the existing plist`);

  let node = resolveNode(process.env["PATH"] ?? "", isExecutable);
  if (!node) {
    node = process.execPath;
    console.error(`warning: no node found on PATH, using ${node}; the plist breaks if that versioned path goes away`);
  }
  console.log(`node: ${node}`);

  mkdirSync(dir, { recursive: true });
  writeFileSync(plist, buildPlist({ node, script: fileURLToPath(import.meta.url), log: join(configDir, "daemon.log"), env }), { mode: 0o600 });
  chmodSync(plist, 0o600);
  const domain = `gui/${process.getuid!()}`;
  try {
    execFileSync("launchctl", ["bootout", `${domain}/${LAUNCHD_LABEL}`], { stdio: ["ignore", "ignore", "pipe"] });
  } catch (e) {
    const err = e as { status?: number | null; stderr?: Buffer };
    if (typeof err.status !== "number") throw e; // launchctl missing or killed: not a "not loaded" exit
    const msg = err.stderr?.toString().trim();
    if (msg) console.error(`launchctl bootout: ${msg}`);
  }
  // bootout returns before the old job is fully gone, so bootstrap can race it
  for (let attempt = 1; ; attempt++) {
    try {
      execFileSync("launchctl", ["bootstrap", domain, plist], { stdio: ["ignore", "inherit", "pipe"] });
      break;
    } catch (e) {
      if (attempt === BOOTSTRAP_TRIES) {
        const stderr = (e as { stderr?: Buffer }).stderr?.toString().trim();
        throw new Error(`launchctl bootstrap failed after ${BOOTSTRAP_TRIES} tries${stderr ? `: ${stderr}` : ""}`);
      }
      await sleep(500);
    }
  }
  console.log(
    `installed ${plist}\nRegister it once for every session:\nclaude mcp add --scope user --transport http tabhand http://127.0.0.1:${mcpPort}/mcp --header "Authorization: Bearer ${token}"`,
  );
}

async function main(): Promise<void> {
  switch (process.argv[2]) {
    case "pair-code":
      process.stdout.write(loadOrCreateSecret() + "\n");
      return;
    case "mcp-token":
      process.stdout.write(loadOrCreateToken() + "\n");
      return;
    case "install":
      return install();
    case "serve": {
      const log = (msg: string) => console.error(`${new Date().toISOString()} tabhand: ${msg}`);
      const bridge = await startBridge({ secret: loadOrCreateSecret(), port: portFromEnv("TABHAND_PORT", DEFAULT_PORT), log, ...(process.platform === "darwin" ? { identify: (p: number) => browserOfPeerPort(p) } : {}) });
      let store: Store | undefined;
      try {
        store = await openStore(join(defaultConfigDir(), "tabhand.db"));
      } catch (e) {
        log(`local store unavailable: ${e instanceof Error ? e.message : String(e)}`);
      }
      let http;
      try {
        http = await startHttp({ ...(store ? { store } : {}), bridge, token: loadOrCreateToken(), port: portFromEnv("TABHAND_MCP_PORT", DEFAULT_MCP_PORT), log, osa: process.platform === "darwin" });
      } catch (e) {
        await bridge.close();
        throw e;
      }
      log(`extension bridge on 127.0.0.1:${bridge.port}, MCP on http://127.0.0.1:${http.port}/mcp`);
      const stop = () => void Promise.all([http.close(), bridge.close()]).then(() => (store?.close(), process.exit(0)));
      process.on("SIGTERM", stop);
      process.on("SIGINT", stop);
      return;
    }
    default:
      console.error(USAGE);
      process.exit(1);
  }
}

main().catch((e) => {
  console.error(`tabhand: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
