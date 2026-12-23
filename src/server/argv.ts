/** CLI argument parsing; kept apart from cli.ts so tests can import it without running the CLI. */
export const USAGE = `usage: tabhand <command>
  tabs [filter] [--group name] [--close h...] [--ungroup h...] [--close-group name] [--profile p]
  open <url...> [--in h] [--profile p] [--read outline|form|text] [--group name [--color c]]
  read <h|url> [--mode outline|form|text] [--find s] [--max n] [--from n] [--diff]
  act <h> <step>... [--timeout ms]
  shot <h>
  search <query...> [--limit n] [--tab [--profile p]]
  reload-extension [--profile p]
  watch <h> [--ms n] [--reload-page] [--all]
  route add <pattern> <profile> | rm <pattern> | list | default <profile> | default --clear
  history [--limit n] [--find s]
  config get <key> | set <key> <value> | list
  doctor
  setup <dia|chrome|brave|firefox|safari>
  serve | install | pair-code | mcp-token`;

type FlagKind = "str" | "num" | "bool" | "list";
interface CommandSpec {
  verb: string;
  flags: Record<string, FlagKind>;
  /** Maps positionals to args; throws on the wrong count. */
  pos(p: string[]): Record<string, unknown>;
  /** Merged into every call of this command. */
  fixedArgs?: Record<string, unknown>;
  /** CLI flag name to rpc arg name, where they differ. */
  rename?: Record<string, string>;
}

const exactly = (n: number, name: string, p: string[]) => {
  if (p.length !== n) throw new Error(`${name} takes ${n} argument${n === 1 ? "" : "s"}, got ${p.length}`);
};

const SPECS: Record<string, CommandSpec> = {
  tabs: {
    verb: "tabs",
    flags: { close: "list", ungroup: "list", group: "str", "close-group": "str", profile: "str" },
    rename: { "close-group": "closeGroup" },
    pos: (p) => {
      if (p.length > 1) throw new Error("tabs takes at most one filter");
      return p[0] === undefined ? {} : { filter: p[0] };
    },
  },
  open: {
    verb: "open",
    flags: { in: "str", profile: "str", read: "str", group: "str", color: "str" },
    pos: (p) => {
      if (p.length < 1) throw new Error("open needs at least one url");
      return { urls: p };
    },
  },
  read: {
    verb: "read",
    flags: { mode: "str", find: "str", max: "num", from: "num", diff: "bool" },
    pos: (p) => (exactly(1, "read", p), { handle: p[0] }),
  },
  act: {
    verb: "act",
    flags: { timeout: "num" },
    pos: (p) => {
      if (p.length < 2) throw new Error("act needs a handle and at least one step");
      return { handle: p[0], steps: p.slice(1) };
    },
  },
  shot: { verb: "shot", flags: {}, pos: (p) => (exactly(1, "shot", p), { handle: p[0] }) },
  search: {
    verb: "search",
    flags: { limit: "num", tab: "bool", profile: "str" },
    pos: (p) => {
      if (p.length < 1) throw new Error("search needs a query");
      return { query: p.join(" ") };
    },
  },
  config: {
    verb: "config",
    flags: {},
    pos: (p) => {
      const [action, ...r] = p;
      if (action === "get") return (exactly(1, "config get", r), { action, key: r[0] });
      if (action === "set") return (exactly(2, "config set", r), { action, key: r[0], value: r[1] });
      if (action === "list") return (exactly(0, "config list", r), { action });
      throw new Error("config needs get, set or list");
    },
  },
  "reload-extension": {
    verb: "admin",
    flags: { profile: "str" },
    fixedArgs: { action: "reload_extension" },
    pos: (p) => (exactly(0, "reload-extension", p), {}),
  },
  doctor: { verb: "admin", flags: {}, fixedArgs: { action: "doctor" }, pos: (p) => (exactly(0, "doctor", p), {}) },
  route: {
    verb: "route",
    flags: { clear: "bool" },
    pos: (p) => {
      const [action, ...r] = p;
      if (action === "add") return (exactly(2, "route add", r), { action, pattern: r[0], profile: r[1] });
      if (action === "rm") return (exactly(1, "route rm", r), { action, pattern: r[0] });
      if (action === "list") return (exactly(0, "route list", r), { action });
      if (action === "default") {
        if (r.length > 1) throw new Error("route default takes at most one profile");
        return r.length ? { action, profile: r[0] } : { action };
      }
      throw new Error("route needs add, rm, list or default");
    },
  },
  history: { verb: "history", flags: { limit: "num", find: "str" }, pos: (p) => (exactly(0, "history", p), {}) },
  watch: {
    verb: "admin",
    flags: { ms: "num", "reload-page": "bool", all: "bool" },
    rename: { "reload-page": "reloadPage" },
    fixedArgs: { action: "watch" },
    pos: (p) => (exactly(1, "watch", p), { handle: p[0] }),
  },
};

/** Turns argv (after the program name) into an /rpc body; throws a usage message on bad input. */
export function parseArgv(argv: string[]): { verb: string; args: Record<string, unknown> } {
  const [cmd, ...rest] = argv;
  const spec = cmd ? SPECS[cmd] : undefined;
  if (!spec) throw new Error(cmd ? `unknown command: ${cmd}\n${USAGE}` : USAGE);
  const positionals: string[] = [];
  const flags: Record<string, unknown> = {};
  const isFlag = (t: string | undefined) => t !== undefined && t.startsWith("--") && t.slice(2) in spec.flags;
  for (let i = 0; i < rest.length; i++) {
    const t = rest[i]!;
    if (!t.startsWith("--") || (cmd === "act" && !isFlag(t))) {
      positionals.push(t);
      continue;
    }
    const flag = t.slice(2);
    const name = spec.rename?.[flag] ?? flag;
    const kind = spec.flags[flag];
    if (!kind) throw new Error(`unknown flag ${t} for ${cmd}`);
    if (kind === "bool") flags[name] = true;
    else if (kind === "list") {
      const items: string[] = [];
      while (i + 1 < rest.length && !isFlag(rest[i + 1])) items.push(rest[++i]!);
      if (!items.length) throw new Error(`${t} needs a value`);
      flags[name] = items;
    } else {
      const v = rest[++i];
      if (v === undefined) throw new Error(`${t} needs a value`);
      if (kind === "num") {
        if (!/^\d+$/.test(v)) throw new Error(`${t} needs a whole number, got "${v}"`);
        flags[name] = Number(v);
      } else flags[name] = v;
    }
  }
  return { verb: spec.verb, args: { ...spec.pos(positionals), ...flags, ...spec.fixedArgs } };
}

/** Process exit status for a completed /rpc call: 1 when the daemon marked an act step as failed. */
export function exitCodeFor(res: { headers: { get(name: string): string | null } }): number {
  return res.headers.get("x-tabhand-failed") ? 1 : 0;
}
