import { z } from "zod";
import { DATE_VALUE, GROUP_COLORS, GROUP_NAME_MAX, GROUP_TABS_MAX, LABEL_MAX, OBSERVE_DEFAULT_MS, OBSERVE_MAX_MS, WAIT_MAX_MS } from "./constants.js";

export const hello = z.object({
  type: z.literal("hello"),
  clientNonce: z.string().min(16).max(128),
  /** Stable per browser profile; absent from old extensions, then the server picks a random one. */
  instanceId: z.string().min(8).max(64).optional(),
  label: z.string().max(LABEL_MAX).optional(),
});
export const challenge = z.object({
  type: z.literal("challenge"),
  serverNonce: z.string(),
  serverProof: z.string(),
});
export const auth = z.object({ type: z.literal("auth"), clientProof: z.string() });
export const ready = z.object({ type: z.literal("ready") });

const tabsListParams = z.object({});
const tabOpenParams = z.object({ url: z.string(), active: z.boolean().optional() });
const navigateParams = z.object({ tabId: z.number().int(), url: z.string() });
const tabIdParams = z.object({ tabId: z.number().int() });
const snapshotParams = z.object({ tabId: z.number().int(), hrefs: z.boolean().optional() });
const readTextParams = z.object({
  tabId: z.number().int(),
  maxChars: z.number().int().positive().max(200_000).optional(),
});

/** Frame-prefixed ref from a snapshot, e.g. f0e12. */
const ref = z.string().regex(/^f\d+e\d+$/, "ref must look like f0e12 (take one from snapshot)");
const fillParams = z.object({ tabId: z.number().int(), ref, value: z.string().max(100_000) });
const selectParams = z.object({ tabId: z.number().int(), ref, option: z.string().max(1000) });
const dateParams = z.object({ tabId: z.number().int(), ref, value: z.string().regex(DATE_VALUE, "date takes YYYY-MM-DD, or YYYY-MM for a month picker") });
const checkParams = z.object({ tabId: z.number().int(), ref, on: z.boolean() });
const clickParams = z.object({ tabId: z.number().int(), ref });
const pressParams = z.object({ tabId: z.number().int(), key: z.string().min(1).max(32), ref: ref.optional() });
const waitForParams = z
  .object({
    tabId: z.number().int(),
    text: z.string().min(1).max(1000).optional(),
    selector: z.string().min(1).max(1000).optional(),
    timeoutMs: z.number().int().positive().max(WAIT_MAX_MS).optional(),
  })
  .refine((p) => (p.text === undefined) !== (p.selector === undefined), "give exactly one of text or selector");
const observeParams = z.object({
  tabId: z.number().int(),
  durationMs: z.number().int().positive().max(OBSERVE_MAX_MS).optional().describe(`Recording window in ms (default ${OBSERVE_DEFAULT_MS}, max ${OBSERVE_MAX_MS}).`),
  reload: z.boolean().optional().describe("Reload the tab first so page-load errors are captured (default false)."),
  all: z.boolean().optional().describe("Keep every console line and request, not only errors, warnings and failed or 4xx/5xx requests (default false)."),
});
const tabGroupParams = z.object({
  tabIds: z.array(z.number().int()).min(1).max(GROUP_TABS_MAX),
  groupId: z.number().int().nonnegative().optional(),
  title: z.string().max(GROUP_NAME_MAX).optional(),
  color: z.enum(GROUP_COLORS).optional(),
});
const tabUngroupParams = z.object({ tabIds: z.array(z.number().int()).min(1).max(GROUP_TABS_MAX) });
const uploadParams = z.object({
  tabId: z.number().int(),
  ref,
  /** Absolute path on the shared machine, only for the DOM.setFileInputFiles fallback. */
  path: z.string(),
  name: z.string(),
  mime: z.string(),
  /** base64 of the file bytes. */
  data: z.string(),
});

export const methods = {
  tabs_list: { params: tabsListParams },
  tab_open: { params: tabOpenParams },
  tab_close: { params: tabIdParams },
  tab_group: { params: tabGroupParams },
  tab_ungroup: { params: tabUngroupParams },
  navigate: { params: navigateParams },
  snapshot: { params: snapshotParams },
  form_fields: { params: tabIdParams },
  read_text: { params: readTextParams },
  screenshot: { params: tabIdParams },
  observe: { params: observeParams },
  fill: { params: fillParams },
  select: { params: selectParams },
  check: { params: checkParams },
  date: { params: dateParams },
  click: { params: clickParams },
  press: { params: pressParams },
  wait_for: { params: waitForParams },
  upload: { params: uploadParams },
  extension_reload: { params: z.object({}) },
  caps: { params: z.object({}) },
} as const;
export type Method = keyof typeof methods;

export const request = z.object({ id: z.number().int(), method: z.string(), params: z.unknown() });

export const response = z.union([
  z.object({ id: z.number().int(), result: z.unknown() }),
  z.object({ id: z.number().int(), error: z.object({ message: z.string() }) }),
]);
