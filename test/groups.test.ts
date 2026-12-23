// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { firefoxManifest } from "../scripts/manifest.mjs";
import { computeCaps } from "../src/extension/detect-browser.js";
import { addTabsToGroup, browserSessionId, groupFieldsFor, removeTabsFromGroup, styleGranted } from "../src/extension/groups.js";
import type { GroupsApi } from "../src/extension/groups.js";
import { wireGrant, wireGrantSafely } from "../src/extension/popup/grant.js";
import { GROUPS_DIA, GROUPS_NOT_SUPPORTED, GROUPS_RELOAD, GROUPS_STYLE_HINT, groupNotFound, normalizeCaps } from "../src/shared/caps.js";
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
    const r = await addTabsToGroup(plain.api, { tabIds: [1, 2], title: "Reading", color: "blue" });
    expect(r).toEqual({ groupId: 100, named: false });
    expect(plain.tabs.map((t) => t.groupId)).toEqual([100, 100, -1]);
    expect(await addTabsToGroup(plain.api, { tabIds: [3], groupId: 100 })).toEqual({ groupId: 100, named: false });
    expect(plain.tabs.every((t) => t.groupId === 100)).toBe(true);

    const named = fakeChrome({ names: true });
    expect(await addTabsToGroup(named.api, { tabIds: [1], title: "Reading", color: "blue" })).toEqual({ groupId: 100, named: true });
    expect(named.groups.get(100)).toEqual({ id: 100, title: "Reading", color: "blue" });
  });

  it("a missing group id surfaces the browser's error", async () => {
    await expect(addTabsToGroup(fakeChrome().api, { tabIds: [1], groupId: 7 })).rejects.toThrow("No group with id: 7");
  });

  it("ungroup takes tabs out of their group", async () => {
    const c = fakeChrome();
    await addTabsToGroup(c.api, { tabIds: [1, 2] });
    expect(await removeTabsFromGroup(c.api, { tabIds: [1] })).toEqual({ ungrouped: 1 });
    expect(c.tabs.map((t) => t.groupId)).toEqual([-1, 100, -1]);
  });

  it("a browser without the API answers NOT_SUPPORTED", async () => {
    const c = fakeChrome({ noGroupApi: true });
    await expect(addTabsToGroup(c.api, { tabIds: [1] })).rejects.toThrow(GROUPS_NOT_SUPPORTED);
    await expect(removeTabsFromGroup(c.api, { tabIds: [1] })).rejects.toThrow(GROUPS_NOT_SUPPORTED);
    expect(GROUPS_NOT_SUPPORTED).toBe("error NOT_SUPPORTED. hint: tab groups need Chrome, Brave or Firefox with tab group support");
  });

  it("list columns carry group titles only with the grant, from one query", async () => {
    const c = fakeChrome({ names: true });
    await addTabsToGroup(c.api, { tabIds: [1], title: "A", color: "red" });
    const query = vi.spyOn(c.api.tabGroups!, "query");
    expect(await groupFieldsFor(c.api, c.tabs)).toEqual([{ groupId: 100, groupTitle: "A", groupColor: "red" }, { groupId: -1 }, { groupId: -1 }]);
    expect(query).toHaveBeenCalledTimes(1);
    const p = fakeChrome();
    await addTabsToGroup(p.api, { tabIds: [1] });
    expect(await groupFieldsFor(p.api, p.tabs)).toEqual([{ groupId: 100 }, { groupId: -1 }, { groupId: -1 }]);
    expect(await styleGranted(p.api)).toBe(false);
  });

  it("a namespace without the permission does not count as names", async () => {
    const c = fakeChrome({ names: true });
    c.api.permissions.contains = async () => false;
    expect(await styleGranted(c.api)).toBe(false);
  });
});

describe("caps and protocol", () => {
  it("computeCaps feature-detects groups and leaves style and session to the async caller", () => {
    const chrome = { userAgentData: { brands: [{ brand: "Google Chrome" }] } };
    expect(computeCaps(chrome, { tabs: { group: () => 1 } })).toMatchObject({ groups: true, groupStyle: false });
    expect(computeCaps(chrome, { tabs: {} })).toMatchObject({ groups: false, groupStyle: false });
    expect(computeCaps({ userAgent: "Safari" }, {}).groups).toBe(false);
  });

  it("normalizeCaps reads the new fields and defaults old extensions to no groups", () => {
    expect(normalizeCaps({ browser: "dia", groups: true, groupStyle: true, browserSession: "s" })).toEqual(expect.objectContaining({ groups: true, groupStyle: true, browserSession: "s" }));
    expect(normalizeCaps({ browser: "dia" })).toMatchObject({ groups: false, groupStyle: false });
    expect(normalizeCaps({ browser: "dia" })).not.toHaveProperty("browserSession");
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
function fakeProfile(opts: { names?: boolean; old?: boolean; noMethod?: boolean; noGroupApi?: boolean; noSession?: boolean; failClose?: number } = {}) {
  const state = { session: "s1" };
  const tabs: Tab[] = [];
  const groups = new Map<number, string>();
  let nextTab = 10;
  let nextGroup = 50;
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const request = async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    switch (method) {
      case "caps":
        if (opts.old) throw new Error("unknown method: caps");
        return { browser: "chrome", debugger: true, documentIds: true, groups: opts.noGroupApi !== true, groupStyle: opts.names === true, ...(opts.noSession ? {} : { browserSession: state.session }) };
      case "tab_open": {
        const t = { id: nextTab++, title: "T", url: String(params["url"]), active: false, groupId: -1 };
        tabs.push(t);
        return t;
      }
      case "tabs_list":
        return tabs.map((t) => ({ ...t, ...(opts.names && t.groupId >= 0 && groups.get(t.groupId) ? { groupTitle: groups.get(t.groupId) } : {}) }));
      case "tab_group": {
        if (opts.old || opts.noMethod) throw new Error(`unknown method: tab_group ${"x".repeat(200)}`);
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
        if (params["tabId"] === opts.failClose) throw new Error("close refused");
        const i = tabs.findIndex((t) => t.id === params["tabId"]);
        if (i >= 0) tabs.splice(i, 1);
        return { closed: true };
      }
    }
    throw new Error(`unexpected ${method}`);
  };
  return { tabs, groups, calls, request, state };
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
    expect(out).toContain(GROUPS_STYLE_HINT);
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
    expect(out).not.toContain(GROUPS_STYLE_HINT);
    expect(store!.getGroup("work", "Reading")).toBe(9);
  });

  it("replaces a stale mapping: the group is gone, or its id now carries another title", async () => {
    const work = fakeProfile({ names: true });
    const { verbs, store } = await setup({ Work: work });
    store!.setGroup("work", "Reading", 7, "s1");
    await verbs.run("open", { urls: ["https://a.test/"], group: "Reading" });
    expect(work.calls.find((c) => c.method === "tab_group")!.params).not.toHaveProperty("groupId");
    expect(store!.getGroup("work", "Reading")).toBe(50);
    // id 77 is reused by an unrelated group titled "Other"
    work.tabs.push({ id: 90, title: "o", url: "https://o.test/", active: false, groupId: 77 });
    work.groups.set(77, "Other");
    store!.setGroup("work", "Mine", 77, "s1");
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
    await expect(verbs.run("open", { urls: ["https://a.test/"], group: "G", color: "mauve" })).rejects.toThrow(/color: Invalid option: expected one of "grey"/);
    await expect(verbs.run("open", { urls: ["https://a.test/"], group: "G", in: "work:1" })).rejects.toThrow(/cannot be used with --in/);
  });

  it("a late unknown method keeps the reload hint and the extension message, clipped, and the opened tabs are still reported", async () => {
    const { verbs } = await setup({ Work: fakeProfile({ noMethod: true }) });
    const res = await verbs.runOutcome("open", { urls: ["https://a.test/"], group: "G" });
    expect(res.failed).toBe(true);
    expect(res.text).toContain("work:10");
    const line = res.text.split("\n").find((l) => l.startsWith(GROUPS_RELOAD))!;
    expect(line).toBe(`${GROUPS_RELOAD} (unknown method: tab_group ${"x".repeat(120 - "unknown method: tab_group ".length - 1)}~)`);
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
    expect(out).toContain(`${GROUPS_DIA} (Tab not found for session ID: TabSessionID(value: 11))`);
  });

  it("doctor prints groups:n style:n for dia whatever the caps say, and chrome still groups", async () => {
    const bridge: Driver = {
      profiles: () => ["D", "C"],
      browserOf: (p) => (p === "D" ? "dia" : "chrome"),
      request: async () => ({ browser: "chrome", debugger: true, documentIds: true, groups: true, groupStyle: true, browserSession: "s" }),
    };
    const out = await createVerbs(bridge, { searchDeps: { fetch: (async () => new Response("", { status: 500 })) as unknown as typeof fetch } }).run("admin", { action: "doctor" });
    expect(out).toContain("d dia debugger:y documentIds:y groups:n style:n ok");
    expect(out).toContain("c chrome debugger:y documentIds:y groups:y style:y ok");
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
    expect(calls).not.toContain("tab_open");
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
    store!.setGroup("work", "Stored", 5, "s1");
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
    await expect(verbs.run("tabs", { closeGroup: "G" })).rejects.toThrow(groupNotFound("G"));
  });

  it("close-group in two profiles needs a profile, and takes one action per call", async () => {
    const work = fakeProfile();
    const side = fakeProfile();
    const { verbs, store } = await setup({ Work: work, Side: side });
    for (const [p, id] of [["work", 1], ["side", 2]] as const) {
      (p === "work" ? work : side).tabs.push({ id, title: "x", url: "https://x.test/", active: false, groupId: 3 });
      store!.setGroup(p, "G", 3, "s1");
    }
    await expect(verbs.run("tabs", { closeGroup: "G" })).rejects.toThrow(/several profiles/);
    expect(await verbs.run("tabs", { closeGroup: "G", profile: "side" })).toBe("closed side:2");
    expect(work.tabs).toHaveLength(1);
    await expect(verbs.run("tabs", { closeGroup: "G", ungroup: ["work:1"] })).rejects.toThrow(UsageError);
  });
});

describe("browser sessions", () => {
  async function grouped() {
    const work = fakeProfile();
    const { verbs, store } = await setup({ Work: work });
    await verbs.run("open", { urls: ["https://a.test/", "https://b.test/"], group: "G" });
    return { work, verbs, store: store! };
  }

  it("a browser restart drops the mapping: the list shows the id, close-group closes nothing, open makes a new group", async () => {
    const { work, verbs, store } = await grouped();
    expect(await verbs.run("tabs", {})).toContain("work:10 [G]");
    // restart: new session id, and group id 50 now belongs to something else
    work.state.session = "s2";
    const out = await verbs.run("tabs", {});
    expect(out).toContain("work:10 [group 50]");
    expect(out).not.toContain("[G]");
    expect(store.getGroup("work", "G")).toBeUndefined();
    await expect(verbs.run("tabs", { closeGroup: "G" })).rejects.toThrow(groupNotFound("G"));
    expect(work.calls.some((c) => c.method === "tab_close")).toBe(false);
    expect(work.tabs).toHaveLength(2);
    await verbs.run("open", { urls: ["https://c.test/"], group: "G" });
    expect(work.calls.filter((c) => c.method === "tab_group").at(-1)!.params).not.toHaveProperty("groupId");
    expect(store.getGroup("work", "G")).toBe(51);
  });

  it("the same session keeps working: labels, reuse and close-group", async () => {
    const { work, verbs, store } = await grouped();
    expect(await verbs.run("tabs", { group: "G" })).toContain("work:11 [G]");
    await verbs.run("open", { urls: ["https://c.test/"], group: "G" });
    expect(work.tabs.map((t) => t.groupId)).toEqual([50, 50, 50]);
    expect(await verbs.run("tabs", { closeGroup: "G" })).toBe("closed work:10\nclosed work:11\nclosed work:12");
    expect(store.getGroup("work", "G")).toBeUndefined();
  });

  it("a mapping without a session (a row from before the column) is dropped, not trusted", async () => {
    const work = fakeProfile();
    const { verbs, store } = await setup({ Work: work });
    work.tabs.push({ id: 5, title: "x", url: "https://x.test/", active: false, groupId: 9 });
    store!.setGroup("work", "Old", 9, "s1");
    store!.dropStaleGroups("work", undefined);
    expect(store!.getGroup("work", "Old")).toBeUndefined();
    expect(await verbs.run("tabs", {})).toContain("work:5 [group 9]");
  });

  it("close-group keeps the mapping and names the failed handles when a close fails", async () => {
    const work = fakeProfile({ failClose: 11 });
    const { verbs, store } = await setup({ Work: work });
    await verbs.run("open", { urls: ["https://a.test/", "https://b.test/"], group: "G" });
    const out = await verbs.run("tabs", { closeGroup: "G" });
    expect(out).toContain("closed work:10");
    expect(out).toContain("error work:11: close refused");
    expect(out).toContain("group G kept: not closed work:11");
    expect(store!.getGroup("work", "G")).toBe(50);
  });

  it("the extension session id is created once and kept", async () => {
    const mem: Record<string, unknown> = {};
    const store = { get: async (k: string) => (k in mem ? { [k]: mem[k] } : {}), set: async (o: Record<string, unknown>) => void Object.assign(mem, o) };
    const first = await browserSessionId(store);
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(await browserSessionId(store)).toBe(first);
    delete mem["browserSession"];
    expect(await browserSessionId(store)).not.toBe(first);
  });
});

describe("one owner for group support", () => {
  const noTabsOpened = (p: ReturnType<typeof fakeProfile>) => expect(p.calls.some((c) => c.method === "tab_open")).toBe(false);

  it("an old extension (no caps method, or no session id) answers the reload hint before any tab opens", async () => {
    for (const opts of [{ old: true }, { noSession: true }]) {
      const p = fakeProfile(opts);
      const { verbs } = await setup({ Work: p });
      await expect(verbs.run("open", { urls: ["https://a.test/"], group: "G" })).rejects.toThrow(GROUPS_RELOAD);
      noTabsOpened(p);
      expect(await verbs.run("tabs", { ungroup: ["work:1"] })).toContain(GROUPS_RELOAD);
      expect(p.calls.some((c) => c.method === "tab_ungroup")).toBe(false);
    }
  });

  it("a Firefox without tabs.group answers NOT_SUPPORTED before any tab opens", async () => {
    const p = fakeProfile({ noGroupApi: true });
    const { verbs } = await setup({ Work: p });
    await expect(verbs.run("open", { urls: ["https://a.test/"], group: "G" })).rejects.toThrow(GROUPS_NOT_SUPPORTED);
    noTabsOpened(p);
    expect(await verbs.run("tabs", { ungroup: ["work:1"] })).toContain(GROUPS_NOT_SUPPORTED);
  });

  it("close-group refuses on a profile that cannot group, and closes nothing", async () => {
    const p = fakeProfile({ noGroupApi: true });
    const { verbs } = await setup({ Work: p });
    p.tabs.push({ id: 5, url: "https://x.test/", title: "x", active: false, groupId: 9, groupTitle: "G" });
    await expect(verbs.run("tabs", { closeGroup: "G" })).rejects.toThrow(GROUPS_NOT_SUPPORTED);
    expect(p.calls.some((c) => c.method === "tab_close")).toBe(false);
  });

  it("doctor reads the same answer: groups and style per profile, n when the profile cannot group", async () => {
    const old = fakeProfile({ noSession: true });
    const ok = fakeProfile({ names: true });
    const { verbs } = await setup({ Old: old, Ok: ok });
    const out = await verbs.run("admin", { action: "doctor" });
    expect(out).toContain("old chrome? debugger:y documentIds:y groups:n style:n ok");
    expect(out).toContain("ok chrome? debugger:y documentIds:y groups:y style:y ok");
  });
});

describe("open validates before it opens", () => {
  it("rejects a group name over 200 chars, more than 500 urls with a group, and a bad color, with no call made", async () => {
    const p = fakeProfile();
    const { verbs } = await setup({ Work: p });
    await expect(verbs.run("open", { urls: ["https://a.test/"], group: "x".repeat(201) })).rejects.toThrow(UsageError);
    await expect(verbs.run("open", { urls: Array.from({ length: 501 }, (_, i) => `https://a.test/${i}`), group: "G" })).rejects.toThrow(/at most 500/);
    await expect(verbs.run("open", { urls: ["https://a.test/"], group: "G", color: "mauve" })).rejects.toThrow(UsageError);
    expect(p.calls).toEqual([]);
    await verbs.run("open", { urls: ["https://a.test/"], group: "x".repeat(200) });
  });
});

describe("popup grant for a browser without the permission", () => {
  it("hides the control when the manifest does not declare it, and a rejecting contains never escapes", async () => {
    document.body.innerHTML = '<button id="b"></button><div id="s"></div>';
    const button = document.getElementById("b")!;
    const state = document.getElementById("s")!;
    const spec = { label: "tab groups", request: { permissions: ["tabGroups"] }, button, state };
    const api = { contains: vi.fn(async () => true), request: vi.fn(async () => true) };
    await wireGrantSafely(api, spec, false);
    expect(button.hidden).toBe(true);
    expect(state.hidden).toBe(true);
    expect(api.contains).not.toHaveBeenCalled();
    const bad = { contains: async () => Promise.reject(new Error("Invalid permission")), request: api.request };
    await expect(wireGrantSafely(bad, spec)).resolves.toBeUndefined();
    expect(state.textContent).toBe("Invalid permission");
  });
});

describe("doctor, argv and MCP", () => {
  it("doctor prints groups and names per profile", async () => {
    const bridge: Driver = { profiles: () => ["A", "B"], request: async (_m, _p, _t, profile) => ({ browser: "chrome", debugger: true, documentIds: true, groups: true, groupStyle: profile === "A", browserSession: "s" }) };
    const out = await createVerbs(bridge, { searchDeps: { fetch: (async () => new Response("", { status: 500 })) as unknown as typeof fetch } }).run("admin", { action: "doctor" });
    expect(out).toContain("a chrome? debugger:y documentIds:y groups:y style:y ok");
    expect(out).toContain("b chrome? debugger:y documentIds:y groups:y style:n ok");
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
    expect(tools.find((t) => t.name === "tabs")!.description).toMatch(/closeGroup.*closes/);
    expect(tools.find((t) => t.name === "open")!.description).toContain("`group`");
    expect(JSON.stringify(tools).length).toBeLessThan(3200);
  });
});

describe("store migration", () => {
  it("adds browser_session to a version 2 db: old rows keep their id and have no session", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "tabhand-mig-"));
    try {
      const file = join(dir, "t.db");
      const old = new DatabaseSync(file);
      old.exec("CREATE TABLE tab_groups (profile TEXT NOT NULL, name TEXT NOT NULL, group_id INTEGER NOT NULL, created TEXT NOT NULL, PRIMARY KEY (profile, name)); INSERT INTO tab_groups VALUES ('work','G',3,'x'); PRAGMA user_version = 2;");
      old.close();
      const s = await openStore(file);
      expect(s.getGroup("work", "G")).toBe(3);
      s.dropStaleGroups("work", "s1");
      expect(s.getGroup("work", "G")).toBeUndefined();
      s.setGroup("work", "H", 4, "s1");
      s.dropStaleGroups("work", "s1");
      expect(s.getGroup("work", "H")).toBe(4);
      s.dropStaleGroups("work", "s2");
      expect(s.getGroup("work", "H")).toBeUndefined();
      s.close();
      const again = await openStore(file);
      again.close();
      const check = new DatabaseSync(file);
      expect((check.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(3);
      check.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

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
      s.setGroup("Work", "G", 3, "s1");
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
