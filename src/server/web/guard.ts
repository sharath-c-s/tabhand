/** SSRF guard for `read <url>`: shape checks, public-address checks and the typed error every web failure uses. */
import { isIP } from "node:net";

export type WebCode = "BLOCKED" | "NEED_LOGIN" | "RATE_LIMITED" | "COOLDOWN" | "EMPTY" | "NOT_TEXT" | "TOO_LARGE" | "TIMEOUT" | "NOT_FOUND" | "UNSAFE_URL";

export class WebError extends Error {
  constructor(
    readonly code: WebCode,
    /** Cooldown to start on the host that caused this error. */
    readonly cooldownMs?: number,
    /** Seconds left, for COOLDOWN. */
    readonly retryInS?: number,
    /** Replaces the fixed hint for this code, for a fast path that knows a better next step. */
    readonly hint?: string,
  ) {
    super(code);
  }
}

export interface Resolved {
  address: string;
  family: 4 | 6;
}

export type Lookup = (host: string) => Promise<{ address: string; family: number }[]>;

function ipv4Parts(ip: string): number[] | undefined {
  const p = ip.split(".");
  if (p.length !== 4) return undefined;
  const n = p.map((x) => (/^\d{1,3}$/.test(x) ? Number(x) : NaN));
  return n.some((x) => !(x >= 0 && x <= 255)) ? undefined : n;
}

/** Special-purpose IPv4 ranges that are not the public internet. */
function publicV4(ip: string): boolean {
  const p = ipv4Parts(ip);
  if (!p) return false;
  const [a, b, c] = p as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return a < 224;
}

/** Expands an IPv6 address to eight 16-bit groups; undefined when it does not parse. */
function v6Groups(ip: string): number[] | undefined {
  let s = ip.split("%")[0]!;
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    const v4 = ipv4Parts(dotted[1]!);
    if (!v4) return undefined;
    s = s.slice(0, -dotted[1]!.length) + ((v4[0]! << 8) | v4[1]!).toString(16) + ":" + ((v4[2]! << 8) | v4[3]!).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = 8 - head.length - tail.length;
  if (halves.length === 1 ? fill !== 0 : fill < 1) return undefined;
  const all = [...head, ...(halves.length === 2 ? Array<string>(fill).fill("0") : []), ...tail];
  const g = all.map((x) => (/^[0-9a-f]{1,4}$/i.test(x) ? parseInt(x, 16) : NaN));
  return g.length === 8 && !g.some(Number.isNaN) ? g : undefined;
}

/** Allow-list: only global unicast (2000::/3) minus documentation, Teredo, 6to4 and NAT64. Mapped, compatible, loopback, ULA, link-local and multicast all fall outside it. */
function publicV6(ip: string): boolean {
  const g = v6Groups(ip);
  if (!g) return false;
  const g0 = g[0]!;
  if ((g0 & 0xe000) !== 0x2000) return false;
  if (g0 === 0x2001 && (g[1] === 0 || g[1] === 0xdb8)) return false;
  if (g0 === 0x2002) return false;
  return true;
}

/** True when the address is a routable public one. Unparseable text is not public. */
export function isPublicIp(ip: string): boolean {
  const v = isIP(ip);
  return v === 4 ? publicV4(ip) : v === 6 ? publicV6(ip) : false;
}

/** Scheme, port and userinfo rules; throws UNSAFE_URL. Returns the host without IPv6 brackets. */
export function checkShape(u: URL): string {
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new WebError("UNSAFE_URL");
  if (u.username || u.password) throw new WebError("UNSAFE_URL");
  if (u.port !== "" && u.port !== "80" && u.port !== "443") throw new WebError("UNSAFE_URL");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!host) throw new WebError("UNSAFE_URL");
  return host;
}

/** Full guard for one hop: shape, then every resolved address must be public. Returns the address the connection must be pinned to. */
export async function guardUrl(u: URL, lookup: Lookup): Promise<Resolved> {
  const host = checkShape(u);
  let addrs: { address: string; family: number }[];
  if (isIP(host)) addrs = [{ address: host, family: isIP(host) }];
  else {
    try {
      addrs = await lookup(host);
    } catch {
      throw new WebError("NOT_FOUND");
    }
  }
  if (addrs.length === 0) throw new WebError("NOT_FOUND");
  if (!addrs.every((a) => isPublicIp(a.address))) throw new WebError("UNSAFE_URL");
  const first = addrs[0]!;
  return { address: first.address, family: first.family === 6 ? 6 : 4 };
}
