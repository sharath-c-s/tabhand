// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { firefoxManifest } from "../scripts/manifest.mjs";
import { computeCaps } from "../src/extension/detect-browser.js";
import { groupColumns, namesGranted, tabGroup, tabUngroup } from "../src/extension/groups.js";
import type { GroupsApi } from "../src/extension/groups.js";
import { wireGrant } from "../src/extension/popup/grant.js";
import { GROUPS_DIA, GROUPS_NAMES_HINT, GROUPS_NOT_SUPPORTED, GROUPS_RELOAD, normalizeCaps } from "../src/shared/caps.js";
import { methods } from "../src/shared/protocol.js";
import { parseArgv } from "../src/server/argv.js";
import type { Driver } from "../src/server/bridge.js";
import { createSafari, withSafari } from "../src/server/osa.js";
import { openStore } from "../src/server/store.js";
import type { Store } from "../src/server/store.js";
import { registerTools } from "../src/server/tools.js";
import { UsageError, createVerbs } from "../src/server/verbs.js";

/** A browser-side fake: tabs with group ids, the chrome group calls and the optional names grant. */
function fakeChrome(opts: { names?: boolean; noGroupApi?: boolean } = {}) {
  const tabs = [{ id: 1, windowId: 1, groupId: -1 }, { id: 2, windowId: 1, groupId: -1 }, { id: 3, windowId: 1, groupId: -1 }];
  const groups = new Map<number, { id: number; title?: string; color?: string }>();
  let next = 100;
  const api: GroupsApi = {
    tabs: opts.noGroupApi
      ? {}
      : {
          group: async ({ tabIds, groupId }) => {
            const g = groupId ?? next++;
            if (groupId !== undefined && !groups.has(g) && !tabs.some((t) => t.groupId === g)) throw new Error(`No group with id: ${g}`);
            if (!groups.has(g)) groups.set(g, { id: g });
            for (const t of tabs) if (tabIds.includes(t.id)) t.groupId = g;
            return g;
          },
          ungroup: async (ids) => {
            for (const t of tabs) if (ids.includes(t.id)) t.groupId = -1;
          },
        },
    ...(opts.names
      ? {
          tabGroups: {
            update: async (id: number, props: { title?: string; color?: string }) => void Object.assign(groups.get(id)!, props),
            query: async () => [...groups.values()],
          },
        }
      : {}),
    permissions: { contains: async () => opts.names === true },
  };
  return { api, tabs, groups };
}

describe("extension group methods", () => {
  it("creates a group, joins an existing one, and names it only with the grant", async () => {
    const plain = fakeChrome();
    const r = await tabGroup(plain.api, { tabIds: [1, 2], title: "Reading", color: "blue" });
    expect(r).toEqual({ groupId: 100, named: false });
    expect(plain.tabs.map((t) => t.groupId)).toEqual([100, 100, -1]);
    expect(await tabGroup(plain.api, { tabIds: [3], groupId: 100 })).toEqual({ groupId: 100, named: false });
    expect(plain.tabs.every((t) => t.groupId === 100)).toBe(true);

    const named = fakeChrome({ names: true });
    expect(await tabGroup(named.api, { tabIds: [1], title: "Reading", color: "blue" })).toEqual({ groupId: 100, named: true });
    expect(named.groups.get(100)).toEqual({ id: 100, title: "Reading", color: "blue" });
  });

  it("a missing group id surfaces the browser's error", async () => {
    await expect(tabGroup(fakeChrome().api, { tabIds: [1], groupId: 7 })).rejects.toThrow("No group with id: 7");
  });

  it("ungroup takes tabs out of their group", async () => {
    const c = fakeChrome();
    await tabGroup(c.api, { tabIds: [1, 2] });
    expect(await tabUngroup(c.api, { tabIds: [1] })).toEqual({ ungrouped: 1 });
    expect(c.tabs.map((t) => t.groupId)).toEqual([-1, 100, -1]);
  });

  it("a browser without the API answers NOT_SUPPORTED", async () => {
    const c = fakeChrome({ noGroupApi: true });
    await expect(tabGroup(c.api, { tabIds: [1] })).rejects.toThrow(GROUPS_NOT_SUPPORTED);
    await expect(tabUngroup(c.api, { tabIds: [1] })).rejects.toThrow(GROUPS_NOT_SUPPORTED);
    expect(GROUPS_NOT_SUPPORTED).toBe("error NOT_SUPPORTED. hint: tab groups need Chrome, Brave or Firefox with tab group support");
  });

  it("list columns carry group titles only with the grant, from one query", async () => {
    const c = fakeChrome({ names: true });
    await tabGroup(c.api, { tabIds: [1], title: "A", color: "red" });
    const query = vi.spyOn(c.api.tabGroups!, "query");
    expect(await groupColumns(c.api, c.tabs)).toEqual([{ groupId: 100, groupTitle: "A", groupColor: "red" }, { groupId: -1 }, { groupId: -1 }]);
    expect(query).toHaveBeenCalledTimes(1);
    const p = fakeChrome();
    await tabGroup(p.api, { tabIds: [1] });
    expect(await groupColumns(p.api, p.tabs)).toEqual([{ groupId: 100 }, { groupId: -1 }, { groupId: -1 }]);
    expect(await namesGranted(p.api)).toBe(false);
  });

  it("a namespace without the permission does not count as names", async () => {
    const c = fakeChrome({ names: true });
    c.api.permissions.contains = async () => false;
    expect(await namesGranted(c.api)).toBe(false);
  });
});

describe("caps and protocol", () => {
  it("computeCaps feature-detects groups and takes names from the caller", () => {
    const chrome = { userAgentData: { brands: [{ brand: "Google Chrome" }] } };
    expect(computeCaps(chrome, { tabs: { group: () => 1 } }, undefined, true)).toMatchObject({ groups: true, groupNames: true });
    expect(computeCaps(chrome, { tabs: {} })).toMatchObject({ groups: false, groupNames: false });
    expect(computeCaps({ userAgent: "Safari" }, {}).groups).toBe(false);
  });

  it("normalizeCaps reads the new fields and defaults old extensions to no groups", () => {
    expect(normalizeCaps({ browser: "dia", groups: true, groupNames: true })).toMatchObject({ groups: true, groupNames: true });
    expect(normalizeCaps({ browser: "dia" })).toMatchObject({ groups: false, groupNames: false });
  });

  it("tab_group and tab_ungroup validate their params", () => {
    expect(methods.tab_group.params.safeParse({ tabIds: [1], color: "grey" }).success).toBe(true);
    expect(methods.tab_group.params.safeParse({ tabIds: [], title: "x" }).success).toBe(false);
    expect(methods.tab_group.params.safeParse({ tabIds: [1], color: "pinkish" }).success).toBe(false);
    expect(methods.tab_ungroup.params.safeParse({ tabIds: [1, 2] }).success).toBe(true);
  });
});

describe("manifest", () => {
  const chromium = JSON.parse(readFileSync("src/extension/manifest.json", "utf8"));
  it("tabGroups is an optional permission only, and the required ones are unchanged", () => {
    expect(chromium.optional_permissions).toEqual(["tabGroups"]);
    expect(chromium.permissions).toEqual(["storage", "tabs", "alarms", "scripting", "debugger"]);
    expect(chromium.permissions).not.toContain("tabGroups");
    expect(chromium.optional_host_permissions).toEqual(["<all_urls>"]);
  });
  it("the Firefox manifest leaves it out and keeps feature detection", () => {
    const ff = firefoxManifest(chromium);
    expect(ff).not.toHaveProperty("optional_permissions");
    expect(JSON.stringify(ff)).not.toContain("tabGroups");
  });
});

describe("popup grant wiring", () => {
  function setup(granted: boolean, request: () => Promise<boolean>) {
    document.body.innerHTML = '<button id="b"></button><div id="s"></div>';
    const api = { contains: vi.fn(async () => granted), request: vi.fn(request) };
    const button = document.getElementById("b")!;
    const state = document.getElementById("s")!;
    return { api, button, state, spec: { label: "tab groups", request: { permissions: ["tabGroups"] }, button, state } };
  }
  it("shows the state, requests the permission on click and shows the new state", async () => {
    let granted = false;
    const t = setup(false, async () => (granted = true));
    t.api.contains.mockImplementation(async () => granted);
    await wireGrant(t.api, t.spec);
    expect(t.state.textContent).toBe("tab groups: not granted");
    t.button.click();
    expect(t.api.request).toHaveBeenCalledWith({ permissions: ["tabGroups"] });
    await vi.waitFor(() => expect(t.state.textContent).toBe("tab groups: granted"));
  });
  it("shows the error when the browser refuses the request", async () => {
    const t = setup(false, async () => {
      throw new Error("Unknown permission");
    });
    await wireGrant(t.api, t.spec);
    t.button.click();
    await vi.waitFor(() => expect(t.state.textContent).toBe("Unknown permission"));
  });
  it("the popup has the grant button next to page access", () => {
    const html = readFileSync("src/extension/popup/popup.html", "utf8");
    expect(html).toContain('id="grant-groups">Grant tab groups');
    expect(html.indexOf('id="grant"')).toBeLessThan(html.indexOf('id="grant-groups"'));
  });
});

interface Tab {
  id: number;
  title: string;
  url: string;
  active: boolean;
  groupId: number;
  groupTitle?: string;
}

/** Daemon-side fake of one extension profile. `names` makes it report group titles like a granted extension. */
function fakeProfile(opts: { names?: boolean; old?: boolean } = {}) {
  const tabs: Tab[] = [];
  const groups = new Map<number, string>();
  let nextTab = 10;
  let nextGroup = 50;
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const request = async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    switch (method) {
      case "tab_open": {
        const t = { id: nextTab++, title: "T", url: String(params["url"]), active: false, groupId: -1 };
        tabs.push(t);
        return t;
      }
      case "tabs_list":
        return tabs.map((t) => ({ ...t, ...(opts.names && t.groupId >= 0 && groups.get(t.groupId) ? { groupTitle: groups.get(t.groupId) } : {}) }));
      case "tab_group": {
        if (opts.old) throw new Error("unknown method: tab_group");
        const ids = params["tabIds"] as number[];
        let g = params["groupId"] as number | undefined;
        if (g !== undefined && !tabs.some((t) => t.groupId === g)) throw new Error(`No group with id: ${g}`);
        g ??= nextGroup++;
        for (const t of tabs) if (ids.includes(t.id)) t.groupId = g;
        if (opts.names) groups.set(g, String(params["title"]));
        return { groupId: g, named: opts.names === true };
      }
      case "tab_ungroup":
        for (const t of tabs) if ((params["tabIds"] as number[]).includes(t.id)) t.groupId = -1;
        return { ungrouped: 1 };
      case "tab_close": {
        const i = tabs.findIndex((t) => t.id === params["tabId"]);
        if (i >= 0) tabs.splice(i, 1);
        return { closed: true };
      }
    }
    throw new Error(`unexpected ${method}`);
  };
  return { tabs, groups, calls, request };
}

async function setup(profiles: Record<string, ReturnType<typeof fakeProfile>>, withStore = true, browsers: Record<string, string> = {}) {
  const store: Store | undefined = withStore ? await openStore(":memory:") : undefined;
  const bridge: Driver = {
    profiles: () => Object.keys(profiles),
    browserOf: (p) => browsers[p.toLowerCase()],
    request: async (method, params, _t, profile) => {
      const key = Object.keys(profiles).find((k) => k.toLowerCase() === (profile ?? Object.keys(profiles)[0]!).toLowerCase())!;
      if (!profile && method === "tabs_list") return Object.entries(profiles).flatMap(([k, p]) => p.tabs.map((t) => ({ ...t, profile: k })));
      return profiles[key]!.request(method, params as Record<string, unknown>);
    },
  };
  return { verbs: createVerbs(bridge, store ? { store } : {}), store };
}

describe("open --group", () => {
  it("creates a group, reports the count, remembers the id, and prints the color hint without names", async () => {
    const work = fakeProfile();
    const { verbs, store } = await setup({ Work: work });
    const out = await verbs.run("open", { urls: ["https://a.test/", "https://b.test/"], group: "Reading", color: "blue" });
    expect(out).toContain("work:10");
    expect(out).toContain("\ngroup Reading (2 tabs)\n");
    expect(out).toContain(GROUPS_NAMES_HINT);
    expect(work.tabs.map((t) => t.groupId)).toEqual([50, 50]);
    expect(store!.getGroup("work", "Reading")).toBe(50);
    expect(work.calls.find((c) => c.method === "tab_group")!.params).toMatchObject({ tabIds: [10, 11], title: "Reading", color: "blue" });
    expect(store!.history({ find: "group" })[0]).toMatchObject({ verb: "group", profile: "work", ok: true });
  });

  it("reuses the group through the store mapping when the browser shows no titles", async () => {
    const work = fakeProfile();
    const { verbs } = await setup({ Work: work });
    await verbs.run("open", { urls: ["https://a.test/"], group: "Reading" });
    const out = await verbs.run("open", { urls: ["https://b.test/"], group: "Reading" });
    expect(work.tabs.map((t) => t.groupId)).toEqual([50, 50]);
    expect(out).toContain("group Reading (2 tabs)");
    expect(work.calls.filter((c) => c.method === "tab_group").at(-1)!.params["groupId"]).toBe(50);
  });

  it("reuses a browser group found by title when names are granted, even without a stored mapping", async () => {
    const work = fakeProfile({ names: true });
    const { verbs, store } = await setup({ Work: work });
    work.tabs.push({ id: 5, title: "x", url: "https://x.test/", active: false, groupId: 9 });
    work.groups.set(9, "Reading");
    const out = await verbs.run("open", { urls: ["https://a.test/"], group: "Reading", color: "red" });
    expect(work.tabs.find((t) => t.id === 10)!.groupId).toBe(9);
    expect(out).toContain("group Reading (2 tabs) named in browser");
    expect(out).not.toContain(GROUPS_NAMES_HINT);
    expect(store!.getGroup("work", "Reading")).toBe(9);
  });

  it("replaces a stale mapping: the group is gone, or its id now carries another title", async () => {
    const work = fakeProfile({ names: true });
    const { verbs, store } = await setup({ Work: work });
    store!.setGroup("work", "Reading", 7);
    await verbs.run("open", { urls: ["https://a.test/"], group: "Reading" });
    expect(work.calls.find((c) => c.method === "tab_group")!.params).not.toHaveProperty("groupId");
    expect(store!.getGroup("work", "Reading")).toBe(50);
    // id 77 is reused by an unrelated group titled "Other"
    work.tabs.push({ id: 90, title: "o", url: "https://o.test/", active: false, groupId: 77 });
    work.groups.set(77, "Other");
    store!.setGroup("work", "Mine", 77);
    await verbs.run("open", { urls: ["https://b.test/"], group: "Mine" });
    expect(store!.getGroup("work", "Mine")).toBe(51);
    expect(work.tabs.find((t) => t.id === 90)!.groupId).toBe(77);
  });

  it("fails with a usage error before opening anything when urls route to different profiles", async () => {
    const work = fakeProfile();
    const side = fakeProfile();
    const { verbs, store } = await setup({ Work: work, Side: side });
    store!.addRoute("a.test", "work");
    store!.addRoute("b.test", "side");
    await expect(verbs.run("open", { urls: ["https://a.test/", "https://b.test/"], group: "G" })).rejects.toThrow(UsageError);
    expect(work.calls).toEqual([]);
    expect(side.calls).toEqual([]);
    const ok = await verbs.run("open", { urls: ["https://a.test/", "https://a.test/2"], group: "G" });
    expect(ok).toContain("group G (2 tabs)");
    expect(work.tabs).toHaveLength(2);
  });

  it("rejects color without group, an unknown color and group with --in", async () => {
    const { verbs } = await setup({ Work: fakeProfile() });
    await expect(verbs.run("open", { urls: ["https://a.test/"], color: "red" })).rejects.toThrow(/needs --group/);
    await expect(verbs.run("open", { urls: ["https://a.test/"], group: "G", color: "mauve" })).rejects.toThrow(/must be one of grey/);
    await expect(verbs.run("open", { urls: ["https://a.test/"], group: "G", in: "work:1" })).rejects.toThrow(/cannot be used with --in/);
  });

  it("an old extension gives the reload hint and the opened tabs are still reported", async () => {
    const { verbs } = await setup({ Work: fakeProfile({ old: true }) });
    const res = await verbs.runOutcome("open", { urls: ["https://a.test/"], group: "G" });
    expect(res.failed).toBe(true);
    expect(res.text).toContain("work:10");
    expect(res.text).toContain(GROUPS_RELOAD);
    expect(GROUPS_RELOAD).toBe("error NOT_SUPPORTED. hint: run tabhand reload-extension");
  });

  it("works without a store: a new group each time unless titles are visible", async () => {
    const work = fakeProfile();
    const { verbs } = await setup({ Work: work }, false);
    await verbs.run("open", { urls: ["https://a.test/"], group: "G" });
    await verbs.run("open", { urls: ["https://b.test/"], group: "G" });
    expect(work.tabs.map((t) => t.groupId)).toEqual([50, 51]);
  });
});

describe("Dia cannot group", () => {
  it("open --group refuses before any tab opens, and --ungroup and --close-group answer the same", async () => {
    const dia = fakeProfile();
    const { verbs } = await setup({ Work: dia }, true, { work: "dia" });
    await expect(verbs.run("open", { urls: ["https://a.test/"], group: "G" })).rejects.toThrow(GROUPS_DIA);
    expect(dia.calls.some((c) => c.method === "tab_open")).toBe(false);
    expect(await verbs.run("tabs", { ungroup: ["work:1"] })).toContain(GROUPS_DIA);
    expect(dia.calls.some((c) => c.method === "tab_ungroup")).toBe(false);
    dia.tabs.push({ id: 5, url: "https://x.test/", title: "x", groupId: 9, groupTitle: "G" } as never);
    await expect(verbs.run("tabs", { closeGroup: "G" })).rejects.toThrow(GROUPS_DIA);
    expect(dia.calls.some((c) => c.method === "tab_close")).toBe(false);
    expect(await verbs.run("tabs", { group: "G" })).toContain("work:5");
  });

  it("the Dia session error from an unidentified Dia becomes NOT_SUPPORTED and the opened tabs are still listed", async () => {
    const p = fakeProfile();
    const inner = p.request;
    p.request = async (method, params) => {
      if (method === "tab_group") throw new Error("Tab not found for session ID: TabSessionID(value: 11)");
      return inner(method, params);
    };
    const { verbs } = await setup({ Work: p });
    const out = await verbs.run("open", { urls: ["https://a.test/"], group: "G" });
    expect(out).toContain("work:10");
    expect(out).toContain(GROUPS_DIA);
  });

  it("doctor prints groups:n names:n for dia whatever the caps say, and chrome still groups", async () => {
    const bridge: Driver = {
      profiles: () => ["D", "C"],
      browserOf: (p) => (p === "D" ? "dia" : "chrome"),
      request: async () => ({ browser: "chrome", debugger: true, documentIds: true, groups: true, groupNames: true }),
    };
    const out = await createVerbs(bridge, { searchDeps: { fetch: (async () => new Response("", { status: 500 })) as unknown as typeof fetch } }).run("admin", { action: "doctor" });
    expect(out).toContain("d dia debugger:y documentIds:y groups:n names:n ok");
    expect(out).toContain("c chrome debugger:y documentIds:y groups:y names:y ok");
    const chrome = fakeProfile();
    const { verbs } = await setup({ Work: chrome }, true, { work: "chrome" });
    expect(await verbs.run("open", { urls: ["https://a.test/"], group: "G" })).toContain("group G (1 tabs)");
  });
});

describe("Safari has no tab groups", () => {
  const run = async (file: string) => {
    if (file === "pgrep") return "1";
    return "";
  };
  it("the osa driver answers NOT_SUPPORTED for both methods", async () => {
    const s = createSafari({ runProcess: run as never, bundle: () => "" });
    await expect(s.request("tab_group", { tabIds: [1001] })).rejects.toThrow(GROUPS_NOT_SUPPORTED);
    await expect(s.request("tab_ungroup", { tabIds: [1001] })).rejects.toThrow(GROUPS_NOT_SUPPORTED);
  });
  it("open --group on the safari profile fails before opening a tab", async () => {
    const calls: string[] = [];
    const s = createSafari({ runProcess: run as never, bundle: () => "" });
    await s.refresh();
    const verbs = createVerbs(withSafari({ profiles: () => [], request: async (m) => (calls.push(m), []) }, s));
    await expect(verbs.run("open", { urls: ["https://a.test/"], group: "G" })).rejects.toThrow(GROUPS_NOT_SUPPORTED);
  });
});

describe("tabs with groups", () => {
  it("labels grouped rows by browser title, stored name or id, and filters by group", async () => {
    const work = fakeProfile({ names: true });
    const { verbs, store } = await setup({ Work: work });
    work.tabs.push(
      { id: 1, title: "A", url: "https://a.test/", active: false, groupId: 4, groupTitle: "Titled" },
      { id: 2, title: "B", url: "https://b.test/", active: false, groupId: 5 },
      { id: 3, title: "C", url: "https://c.test/", active: false, groupId: 6 },
      { id: 4, title: "D", url: "https://d.test/", active: false, groupId: -1 },
    );
    store!.setGroup("work", "Stored", 5);
    const out = await verbs.run("tabs", {});
    expect(out).toContain("work:1 [Titled]  A");
    expect(out).toContain("work:2 [Stored]  B");
    expect(out).toContain("work:3 [group 6]  C");
    expect(out).toContain("work:4  D");
    const only = await verbs.run("tabs", { group: "Stored" });
    expect(only).toContain("work:2");
    expect(only).not.toContain("work:1");
    expect(only).not.toContain("work:4");
  });

  it("ungroup takes the named tabs out of their group", async () => {
    const work = fakeProfile();
    const { verbs } = await setup({ Work: work });
    await verbs.run("open", { urls: ["https://a.test/", "https://b.test/"], group: "G" });
    expect(await verbs.run("tabs", { ungroup: ["work:10"] })).toBe("ungrouped work:10");
    expect(work.tabs.map((t) => t.groupId)).toEqual([-1, 50]);
  });

  it("close-group closes only the tabs of that group and forgets the mapping", async () => {
    const work = fakeProfile();
    const { verbs, store } = await setup({ Work: work });
    await verbs.run("open", { urls: ["https://a.test/", "https://b.test/"], group: "G" });
    await verbs.run("open", { urls: ["https://c.test/"] });
    const out = await verbs.run("tabs", { closeGroup: "G" });
    expect(out).toBe("closed work:10\nclosed work:11");
    expect(work.tabs.map((t) => t.id)).toEqual([12]);
    expect(store!.getGroup("work", "G")).toBeUndefined();
    expect(store!.history({ find: "close" }).length).toBeGreaterThanOrEqual(3);
    expect(await verbs.run("tabs", { closeGroup: "G" })).toBe("no tabs in group G");
  });

  it("close-group in two profiles needs a profile, and takes one action per call", async () => {
    const work = fakeProfile();
    const side = fakeProfile();
    const { verbs, store } = await setup({ Work: work, Side: side });
    for (const [p, id] of [["work", 1], ["side", 2]] as const) {
      (p === "work" ? work : side).tabs.push({ id, title: "x", url: "https://x.test/", active: false, groupId: 3 });
      store!.setGroup(p, "G", 3);
    }
    await expect(verbs.run("tabs", { closeGroup: "G" })).rejects.toThrow(/several profiles/);
    expect(await verbs.run("tabs", { closeGroup: "G", profile: "side" })).toBe("closed side:2");
    expect(work.tabs).toHaveLength(1);
    await expect(verbs.run("tabs", { closeGroup: "G", ungroup: ["work:1"] })).rejects.toThrow(UsageError);
  });
});

describe("doctor, argv and MCP", () => {
  it("doctor prints groups and names per profile", async () => {
    const bridge: Driver = { profiles: () => ["A", "B"], request: async (_m, _p, _t, profile) => ({ browser: "chrome", debugger: true, documentIds: true, groups: true, groupNames: profile === "A" }) };
    const out = await createVerbs(bridge, { searchDeps: { fetch: (async () => new Response("", { status: 500 })) as unknown as typeof fetch } }).run("admin", { action: "doctor" });
    expect(out).toContain("a chrome? debugger:y documentIds:y groups:y names:y ok");
    expect(out).toContain("b chrome? debugger:y documentIds:y groups:y names:n ok");
  });

  it("the CLI parses the group flags", () => {
    expect(parseArgv(["open", "https://a", "--group", "Reading", "--color", "blue"]).args).toEqual({ urls: ["https://a"], group: "Reading", color: "blue" });
    expect(parseArgv(["tabs", "--group", "Reading"]).args).toEqual({ group: "Reading" });
    expect(parseArgv(["tabs", "--ungroup", "work:1", "2", "--profile", "x"]).args).toEqual({ ungroup: ["work:1", "2"], profile: "x" });
    expect(parseArgv(["tabs", "--close-group", "Reading", "--profile", "x"]).args).toEqual({ closeGroup: "Reading", profile: "x" });
  });

  it("the MCP tools carry the group fields and tools/list stays under the cap", async () => {
    const server = new McpServer({ name: "t", version: "0" });
    registerTools(server, createVerbs({ profiles: () => ["Work"], request: async () => ({}) } as never));
    const client = new Client({ name: "c", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(a), client.connect(b)]);
    const { tools } = await client.listTools();
    await client.close();
    const props = (n: string) => Object.keys((tools.find((t) => t.name === n)!.inputSchema as { properties: object }).properties);
    expect(props("open")).toEqual(expect.arrayContaining(["group", "color"]));
    expect(props("tabs")).toEqual(expect.arrayContaining(["group", "ungroup", "closeGroup"]));
    expect(JSON.stringify(tools).length).toBeLessThan(3200);
  });
});

describe("store migration", () => {
  it("adds tab_groups to a version 1 db without touching its rows", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "tabhand-mig-"));
    try {
      const file = join(dir, "t.db");
      const old = new DatabaseSync(file);
      old.exec("CREATE TABLE routes (pattern TEXT PRIMARY KEY, profile TEXT NOT NULL, created TEXT NOT NULL); CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE history (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, verb TEXT NOT NULL, profile TEXT NOT NULL, tab_id INTEGER, url TEXT NOT NULL, ok INTEGER NOT NULL, error TEXT NOT NULL); INSERT INTO routes VALUES ('a.test','work','x'); PRAGMA user_version = 1;");
      old.close();
      const s = await openStore(file);
      expect(s.routes().map((r) => r.pattern)).toEqual(["a.test"]);
      s.setGroup("Work", "G", 3);
      expect(s.getGroup("work", "G")).toBe(3);
      expect(s.groupName("work", 3)).toBe("G");
      s.removeGroup("work", "G");
      expect(s.getGroup("work", "G")).toBeUndefined();
      s.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
