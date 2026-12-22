import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { verbShapes } from "./verbs.js";
import type { Verb, Verbs } from "./verbs.js";

const DESCRIPTIONS: Record<Verb, string> = {
  tabs: "List open tabs as `profile:id  title  url`, or close some. A handle `profile:id` names a tab in every other tool.",
  open: "Open urls in background tabs, or navigate the tab `in`. `read` also returns each page.",
  read: "Read a tab: outline (default, shows refs for act), form fields, or text. Output is capped: `from` pages on, `find` filters lines, `diff` shows changes since the last read.",
  act: "Run steps in order on a tab, stopping at the first failure: `fill e1 text`, `select e1 option`, `check e1 on|off`, `click e1`, `press Enter [e1]`, `wait text` or `wait css:sel`, `upload e1 /abs/path`.",
  shot: "Screenshot a tab to a JPEG file and return its path.",
  admin: "`reload_extension`, `watch` a tab's console and network errors for `ms`, or `doctor`.",
};

export function registerTools(server: McpServer, verbs: Verbs): void {
  for (const name of Object.keys(verbShapes) as Verb[]) {
    server.registerTool(name, { description: DESCRIPTIONS[name], inputSchema: verbShapes[name] }, async (args: Record<string, unknown>) => {
      try {
        const { text, failed } = await verbs.runOutcome(name, args);
        return { ...(failed ? { isError: true } : {}), content: [{ type: "text" as const, text }] };
      } catch (e) {
        return { isError: true, content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }] };
      }
    });
  }
}
