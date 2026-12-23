import { GROUPS_NOT_SUPPORTED } from "../shared/caps.js";
import type { GroupColor } from "../shared/constants.js";

interface TabLike {
  groupId?: number | undefined;
}

/** The slice of chrome used for groups, so tests can pass a fake. `tabGroups` exists only while the optional permission is granted. */
export interface GroupsApi {
  tabs: {
    group?: (o: { tabIds: [number, ...number[]]; groupId?: number }) => Promise<number>;
    ungroup?: (tabIds: [number, ...number[]]) => Promise<void>;
  };
  tabGroups?: {
    update(groupId: number, props: { title?: string; color?: GroupColor }): Promise<unknown>;
    query(q: object): Promise<{ id: number; title?: string; color?: string }[]>;
  };
  permissions: { contains(p: { permissions: string[] }): Promise<boolean> };
}

export interface GroupColumns {
  /** -1 when the tab is ungrouped. */
  groupId: number;
  groupTitle?: string;
  groupColor?: string;
}

/** Feature check plus permission check: the namespace can exist before the grant, and a grant can outlive a worker restart. */
export async function namesGranted(api: GroupsApi): Promise<boolean> {
  return typeof api.tabGroups?.update === "function" && (await api.permissions.contains({ permissions: ["tabGroups"] }));
}

/** One tabGroups query per list call, and none when no tab is grouped or names are not granted. Index-aligned with `tabs`. */
export async function groupColumns(api: GroupsApi, tabs: TabLike[]): Promise<GroupColumns[]> {
  const cols = tabs.map((t): GroupColumns => ({ groupId: t.groupId ?? -1 }));
  if (!cols.some((c) => c.groupId >= 0) || !(await namesGranted(api))) return cols;
  const info = new Map((await api.tabGroups!.query({})).map((g) => [g.id, g]));
  for (const c of cols) {
    const g = info.get(c.groupId);
    if (g?.title) c.groupTitle = g.title;
    if (g?.color) c.groupColor = g.color;
  }
  return cols;
}

/** Adds the tabs to `groupId`, or to a new group when it is absent. Title and color are applied only when the optional permission is granted; `named` says whether the title was. */
export async function tabGroup(
  api: GroupsApi,
  p: { tabIds: number[]; groupId?: number | undefined; title?: string | undefined; color?: GroupColor | undefined },
): Promise<{ groupId: number; named: boolean }> {
  if (typeof api.tabs.group !== "function") throw new Error(GROUPS_NOT_SUPPORTED);
  const groupId = await api.tabs.group({ tabIds: p.tabIds as [number, ...number[]], ...(p.groupId !== undefined ? { groupId: p.groupId } : {}) });
  if ((p.title === undefined && p.color === undefined) || !(await namesGranted(api))) return { groupId, named: false };
  await api.tabGroups!.update(groupId, { ...(p.title !== undefined ? { title: p.title } : {}), ...(p.color !== undefined ? { color: p.color } : {}) });
  return { groupId, named: p.title !== undefined };
}

export async function tabUngroup(api: GroupsApi, p: { tabIds: number[] }): Promise<{ ungrouped: number }> {
  if (typeof api.tabs.ungroup !== "function") throw new Error(GROUPS_NOT_SUPPORTED);
  await api.tabs.ungroup(p.tabIds as [number, ...number[]]);
  return { ungrouped: p.tabIds.length };
}
