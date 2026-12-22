import { homedir } from "node:os";
import { join } from "node:path";

/** Where the secret and mcp-token live; shared by the daemon and the zod-free CLI. */
export function defaultConfigDir(): string {
  return join(process.env["XDG_CONFIG_HOME"] || join(homedir(), ".config"), "tabhand");
}
