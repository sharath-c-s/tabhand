/** Local SQLite store (daemon only): URL routes, the default profile, remembered tab group ids and a capped verb history. The CLI never imports this, so dist/cli.js stays free of node:sqlite. */
import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";

export const HISTORY_CAP = 10_000;
const ERROR_CLIP = 200;

export interface Route {
  pattern: string;
  profile: string;
  created: string;
}

export interface HistoryRow {
  at: string;
  verb: string;
  profile: string;
  tabId: number | null;
  url: string;
  ok: boolean;
  error: string;
}

export interface HistoryInput {
  verb: string;
  profile?: string | undefined;
  tabId?: number | undefined;
  url?: string | undefined;
  ok: boolean;
  error?: string | undefined;
}

export interface Store {
  readonly path: string;
  addRoute(pattern: string, profile: string): void;
  /** True when a route was removed. */
  removeRoute(pattern: string): boolean;
  routes(): Route[];
  /** Most specific route for a URL: longest host match, then longest path prefix. */
  matchRoute(url: string): Route | undefined;
  defaultProfile(): string | undefined;
  setDefaultProfile(profile: string | undefined): void;
  /** A raw settings row. Callers own the key names; `default_profile` is also stored here. */
  getSetting(key: string): string | undefined;
  /** Undefined deletes the row. */
  setSetting(key: string, value: string | undefined): void;
  /** Browser group id remembered for a named group of a profile. Callers first run `dropStaleGroups`, so a row seen here belongs to the current browser session. */
  getGroup(profile: string, name: string): number | undefined;
  /** `session` is the browser session id the group id was issued in. */
  setGroup(profile: string, name: string, groupId: number, session: string): void;
  /** Deletes the profile's rows whose session is not `session` (including rows with none). An absent `session` deletes them all. */
  dropStaleGroups(profile: string, session: string | undefined): void;
  removeGroup(profile: string, name: string): void;
  /** Name remembered for a browser group id of a profile. */
  groupName(profile: string, groupId: number): string | undefined;
  addHistory(row: HistoryInput): void;
  history(opts?: { limit?: number; find?: string }): HistoryRow[];
  counts(): { routes: number; history: number };
  close(): void;
}

interface ParsedPattern {
  host: string;
  wildcard: boolean;
  /** Path prefix with a leading slash, or "" for any path. */
  path: string;
}

/** Normalizes `host`, `*.host` or `host/path-prefix`; the host is lowercased, the path is kept as typed. Throws on anything else. */
export function parsePattern(raw: string): ParsedPattern & { pattern: string } {
  const m = /^(\*\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*)(\/.*)?$/i.exec(raw.trim());
  if (!m || (m[1] && m[3])) {
    throw new Error(`bad route pattern "${raw}": use a host (example.com), a wildcard host (*.example.com) or a host and path prefix (example.com/team/)`);
  }
  const host = m[2]!.toLowerCase();
  const path = m[3] ?? "";
  return { host, wildcard: !!m[1], path, pattern: `${m[1] ?? ""}${host}${path}` };
}

/** Host score: exact host beats a wildcard of the same suffix because the wildcard counts only its suffix. Undefined when the host does not match. */
function hostScore(p: ParsedPattern, host: string): number | undefined {
  if (!p.wildcard) return host === p.host ? p.host.length + 1 : undefined;
  return host.endsWith(`.${p.host}`) ? p.host.length : undefined;
}

/** True when the URL path is the pattern's path or below it, on whole segments: `/team` matches `/team` and `/team/x`, not `/teammates`. */
function pathCovers(prefix: string, pathname: string): boolean {
  if (prefix === "") return true;
  const base = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  return pathname === base || pathname.startsWith(`${base}/`);
}

function matchRoute(routes: Route[], url: string): Route | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  let best: { route: Route; host: number; path: number } | undefined;
  for (const route of routes) {
    const p = parsePattern(route.pattern);
    const host = hostScore(p, u.hostname.toLowerCase());
    if (host === undefined || !pathCovers(p.path, u.pathname)) continue;
    if (!best || host > best.host || (host === best.host && p.path.length > best.path)) best = { route, host, path: p.path.length };
  }
  return best?.route;
}

/** Drops the query string and fragment so secrets in URLs never reach the history. */
export function stripQueryAndFragment(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin === "null" ? `${u.protocol}${u.pathname}` : u.origin + u.pathname}`;
  } catch {
    return url.split(/[?#]/)[0]!;
  }
}

/** Loads node:sqlite. Dynamic on purpose: the module throws on Node older than 22.13 unless a flag is set, and a static import would take the whole daemon down with it. */
const loadSqlite = (): Promise<{ DatabaseSync: typeof DatabaseSync }> => import("node:sqlite");

/** Opens or creates the db (0600 in a 0700 dir). Use ":memory:" for tests. Rejects when node:sqlite cannot be loaded; `load` is injectable for that test. */
export async function openStore(path: string, load: typeof loadSqlite = loadSqlite): Promise<Store> {
  const { DatabaseSync } = await load();
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    closeSync(openSync(path, "a", 0o600));
    chmodSync(path, 0o600);
  }
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = WAL`);
  const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (version < 1) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS routes (pattern TEXT PRIMARY KEY, profile TEXT NOT NULL, created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS history (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, verb TEXT NOT NULL, profile TEXT NOT NULL, tab_id INTEGER, url TEXT NOT NULL, ok INTEGER NOT NULL, error TEXT NOT NULL);
      PRAGMA user_version = 1;
    `);
  }
  if (version < 2) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS tab_groups (profile TEXT NOT NULL, name TEXT NOT NULL, group_id INTEGER NOT NULL, created TEXT NOT NULL, PRIMARY KEY (profile, name));
      PRAGMA user_version = 2;
    `);
  }
  if (version < 3) {
    const cols = db.prepare("PRAGMA table_info(tab_groups)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "browser_session")) db.exec("ALTER TABLE tab_groups ADD COLUMN browser_session TEXT");
    db.exec("PRAGMA user_version = 3");
  }
  const listRoutes = (): Route[] => db.prepare("SELECT pattern, profile, created FROM routes ORDER BY pattern").all() as unknown as Route[];
  return {
    path,
    addRoute(pattern, profile) {
      const p = parsePattern(pattern);
      db.prepare("INSERT INTO routes (pattern, profile, created) VALUES (?, ?, ?) ON CONFLICT(pattern) DO UPDATE SET profile = excluded.profile").run(p.pattern, profile.toLowerCase(), new Date().toISOString());
    },
    removeRoute: (pattern) => Number(db.prepare("DELETE FROM routes WHERE pattern = ?").run(parsePattern(pattern).pattern).changes) > 0,
    routes: listRoutes,
    matchRoute: (url) => matchRoute(listRoutes(), url),
    defaultProfile: () => (db.prepare("SELECT value FROM settings WHERE key = 'default_profile'").get() as { value: string } | undefined)?.value,
    setDefaultProfile(profile) {
      if (profile === undefined) db.prepare("DELETE FROM settings WHERE key = 'default_profile'").run();
      else db.prepare("INSERT INTO settings (key, value) VALUES ('default_profile', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(profile.toLowerCase());
    },
    getSetting: (key) => (db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined)?.value,
    setSetting(key, value) {
      if (value === undefined) db.prepare("DELETE FROM settings WHERE key = ?").run(key);
      else db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
    },
    getGroup: (profile, name) => (db.prepare("SELECT group_id FROM tab_groups WHERE profile = ? AND name = ?").get(profile.toLowerCase(), name) as { group_id: number } | undefined)?.group_id,
    setGroup(profile, name, groupId, session) {
      db.prepare("INSERT INTO tab_groups (profile, name, group_id, created, browser_session) VALUES (?, ?, ?, ?, ?) ON CONFLICT(profile, name) DO UPDATE SET group_id = excluded.group_id, browser_session = excluded.browser_session").run(profile.toLowerCase(), name, groupId, new Date().toISOString(), session);
    },
    dropStaleGroups(profile, session) {
      db.prepare("DELETE FROM tab_groups WHERE profile = ? AND (browser_session IS NULL OR browser_session IS NOT ?)").run(profile.toLowerCase(), session ?? null);
    },
    removeGroup(profile, name) {
      db.prepare("DELETE FROM tab_groups WHERE profile = ? AND name = ?").run(profile.toLowerCase(), name);
    },
    groupName: (profile, groupId) => (db.prepare("SELECT name FROM tab_groups WHERE profile = ? AND group_id = ? ORDER BY created DESC").get(profile.toLowerCase(), groupId) as { name: string } | undefined)?.name,
    addHistory(r) {
      db.exec("BEGIN");
      try {
        db.prepare("INSERT INTO history (at, verb, profile, tab_id, url, ok, error) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
          new Date().toISOString(),
          r.verb,
          r.profile ?? "",
          r.tabId ?? null,
          r.url ? stripQueryAndFragment(r.url) : "",
          r.ok ? 1 : 0,
          (r.error ?? "").slice(0, ERROR_CLIP),
        );
        db.prepare("DELETE FROM history WHERE id <= (SELECT MAX(id) FROM history) - ?").run(HISTORY_CAP);
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
    history({ limit = 20, find } = {}) {
      const like = find ? `%${find.replace(/[\\%_]/g, "\\$&")}%` : "%";
      const rows = db
        .prepare("SELECT at, verb, profile, tab_id, url, ok, error FROM history WHERE (url LIKE ?1 ESCAPE '\\' OR verb LIKE ?1 ESCAPE '\\' OR profile LIKE ?1 ESCAPE '\\') ORDER BY id DESC LIMIT ?2")
        .all(like, limit) as { at: string; verb: string; profile: string; tab_id: number | null; url: string; ok: number; error: string }[];
      return rows.map((r) => ({ at: r.at, verb: r.verb, profile: r.profile, tabId: r.tab_id, url: r.url, ok: r.ok === 1, error: r.error }));
    },
    counts: () => ({
      routes: (db.prepare("SELECT COUNT(*) AS n FROM routes").get() as { n: number }).n,
      history: (db.prepare("SELECT COUNT(*) AS n FROM history").get() as { n: number }).n,
    }),
    close: () => db.close(),
  };
}
