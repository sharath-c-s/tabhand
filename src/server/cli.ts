#!/usr/bin/env node
// Thin client: no MCP SDK, no zod. Agent verbs go to the daemon's POST /rpc; admin commands load the server bundle.
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultConfigDir } from "../shared/config-dir.js";
import { DEFAULT_MCP_PORT } from "../shared/constants.js";
import { exitCodeFor, parseArgv } from "./argv.js";
import { quietOnEpipe } from "./epipe.js";
import { pathLine, setupSteps } from "./setup.js";

const DAEMON_COMMANDS = new Set(["serve", "install", "pair-code", "mcp-token"]);

async function rpc(verb: string, args: Record<string, unknown>): Promise<{ body: string; res: Response }> {
  let token: string;
  try {
    token = readFileSync(join(defaultConfigDir(), "mcp-token"), "utf8").trim();
  } catch {
    throw new Error("no mcp-token: run `tabhand install` or `tabhand serve` once");
  }
  const port = process.env["TABHAND_MCP_PORT"] || DEFAULT_MCP_PORT;
  let res: Response;
  try {
    res = await fetch(`http://127.0.0.1:${port}/rpc`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ verb, args }),
    });
  } catch {
    throw new Error(`cannot reach the tabhand daemon on 127.0.0.1:${port}: run \`tabhand install\` or \`tabhand serve\``);
  }
  const body = await res.text();
  if (!res.ok) throw new Error(body || `daemon answered ${res.status}`);
  return { body, res };
}

const line = (text: string): string => (text.endsWith("\n") ? text : text + "\n");

async function callDaemon(verb: string, args: Record<string, unknown>): Promise<void> {
  const { body, res } = await rpc(verb, args);
  process.stdout.write(line(body));
  process.exitCode = exitCodeFor(res);
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The daemon's lines, then the PATH check that only this process can answer. An unreachable daemon is a finding, not a crash. */
async function doctor(): Promise<void> {
  try {
    process.stdout.write(line((await rpc("admin", { action: "doctor" })).body));
  } catch (e) {
    process.stdout.write(line(`daemon: ${e instanceof Error ? e.message : String(e)}`));
    process.exitCode = 1;
  }
  process.stdout.write(line(pathLine(process.env["PATH"] ?? "", isExecutable)));
}

async function main(): Promise<void> {
  quietOnEpipe(process.stdout, (code) => process.exit(code));
  const cmd = process.argv[2];
  if (cmd && DAEMON_COMMANDS.has(cmd)) {
    // the server bundle reads process.argv[2] itself; a variable specifier keeps the bundler from inlining it
    const target = "./server.js";
    await import(target);
    return;
  }
  if (cmd === "setup") {
    process.stdout.write(line(setupSteps(process.argv[3], dirname(fileURLToPath(import.meta.url)))));
    return;
  }
  if (cmd === "doctor") return doctor();
  const { verb, args } = parseArgv(process.argv.slice(2));
  await callDaemon(verb, args);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
