/** Fast paths for `read <url>`: a URL shape, the API requests that answer it, and a renderer to compact text. Every request still goes through the reader's guard, caps, cooldown and limiter. */
import { WebError } from "./web-error.js";
import { htmlToText } from "./html.js";

export interface FastRequest {
  url: string;
  /** Accept header; JSON by default. */
  accept?: string;
}

export interface FastPlan {
  /** Names the path on the first output line: `via <name>`. */
  name: string;
  requests: FastRequest[];
  /** Bodies arrive in request order. Throw WebError for a clear answer; any other throw falls back to plain HTTP. */
  render(bodies: string[]): string;
  /** Per-code hint text that replaces the fixed one. */
  hints?: Partial<Record<"NOT_FOUND" | "RATE_LIMITED", string>>;
}

const GH_HINTS = { NOT_FOUND: "private repo? tabhand open <url> --read text", RATE_LIMITED: "github rate limit reached; wait, or use tabhand open <url> --read text" };
const GH_RESERVED = new Set(["topics", "orgs", "settings", "marketplace", "features", "sponsors", "collections", "explore", "search", "notifications", "login", "about", "pricing", "apps", "users", "organizations", "enterprise", "pulls", "issues", "new", "trending", "events", "codespaces", "customer-stories", "security", "readme"]);

const json = (s: string): any => JSON.parse(s);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const text = (html: string): string => htmlToText(html).text;
const day = (iso: unknown): string => str(iso).slice(0, 10);
const notFound = (): never => {
  throw new WebError("NOT_FOUND");
};
const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const unxml = (s: string): string => s.replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, e: string) => (e[0] === "#" ? String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : (entities[e] ?? m)));
const clean = (s: string): string => unxml(s).replace(/\s+/g, " ").trim();

function github(u: URL): FastPlan | undefined {
  if (u.hostname !== "github.com") return undefined;
  const [o, r, kind, a, ...rest] = u.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  if (!o || !r || GH_RESERVED.has(o.toLowerCase())) return undefined;
  const base = `https://api.github.com/repos/${encodeURIComponent(o)}/${encodeURIComponent(r)}`;
  if (!kind) return { name: "github-api", hints: GH_HINTS, requests: [{ url: `${base}/readme`, accept: "application/vnd.github.raw" }], render: ([b]) => b! };
  if ((kind === "issues" || kind === "pull") && a && /^\d+$/.test(a)) {
    return {
      name: "github-api",
      hints: GH_HINTS,
      requests: [
        { url: `${base}/issues/${a}`, accept: "application/vnd.github+json" },
        { url: `${base}/issues/${a}/comments?per_page=100`, accept: "application/vnd.github+json" },
      ],
      render([issue, comments]) {
        const i = json(issue!);
        const cs: any[] = json(comments!);
        const head = [`# ${str(i.title)}`, `${i.pull_request ? "pull request" : "issue"} #${i.number} | ${str(i.state)} | ${str(i.user?.login)} | ${day(i.created_at)}`];
        const labels = (i.labels ?? []).map((l: any) => str(l.name)).filter(Boolean);
        if (labels.length) head.push(`labels: ${labels.join(", ")}`);
        const out = [...head, "", str(i.body) || "(no description)", "", `## Comments (${cs.length}${i.comments > cs.length ? ` of ${i.comments}` : ""})`];
        for (const c of cs) out.push("", `### ${str(c.user?.login)}, ${day(c.created_at)}`, str(c.body));
        return out.join("\n");
      },
    };
  }
  if (kind === "blob" && a && rest.length) {
    const raw = `https://raw.githubusercontent.com/${encodeURIComponent(o)}/${encodeURIComponent(r)}/${encodeURIComponent(a)}/${rest.map(encodeURIComponent).join("/")}`;
    return { name: "github-api", hints: GH_HINTS, requests: [{ url: raw, accept: "text/plain, */*;q=0.1" }], render: ([b]) => b! };
  }
  return undefined;
}

function stackexchange(u: URL): FastPlan | undefined {
  const host = u.hostname.replace(/^www\./, "");
  const site = host === "stackoverflow.com" ? "stackoverflow" : /^[a-z0-9-]+(?:\.meta)?\.stackexchange\.com$/.test(host) ? host.replace(/\.stackexchange\.com$/, "") : undefined;
  const id = /^\/(?:questions|q)\/(\d+)/.exec(u.pathname)?.[1];
  if (!site || !id) return undefined;
  const api = `https://api.stackexchange.com/2.3/questions/${id}`;
  return {
    name: "stackexchange-api",
    requests: [{ url: `${api}?site=${site}&filter=withbody` }, { url: `${api}/answers?site=${site}&filter=withbody&order=desc&sort=votes&pagesize=5` }],
    render([q, ans]) {
      const question = json(q!).items?.[0] ?? notFound();
      const out = [`# ${text(`<p>${str(question.title)}</p>`)}`, `score ${question.score} | ${question.answer_count} answers | tags: ${(question.tags ?? []).join(", ")}`, "", text(str(question.body))];
      for (const a of json(ans!).items ?? []) out.push("", `## Answer, score ${a.score}${a.is_accepted ? ", accepted" : ""}`, text(str(a.body)));
      return out.join("\n");
    },
  };
}

function npm(u: URL): FastPlan | undefined {
  if (u.hostname.replace(/^www\./, "") !== "npmjs.com") return undefined;
  const m = /^\/package\/((?:@[^/]+\/)?[^/]+)/.exec(u.pathname);
  if (!m) return undefined;
  const name = decodeURIComponent(m[1]!);
  return {
    name: "npm-registry",
    requests: [{ url: `https://registry.npmjs.org/${name.replace("/", "%2F")}/latest` }],
    render([b]) {
      const p = json(b!);
      const repo = typeof p.repository === "string" ? p.repository : str(p.repository?.url);
      const readme = str(p.readme);
      const out = [`# ${str(p.name)} ${str(p.version)}`, str(p.description)];
      if (p.homepage) out.push(`homepage: ${str(p.homepage)}`);
      if (repo) out.push(`repository: ${repo}`);
      if (readme) out.push("", /^\s*</.test(readme) ? text(readme) : readme);
      return out.join("\n");
    },
  };
}

function pypi(u: URL): FastPlan | undefined {
  if (u.hostname !== "pypi.org") return undefined;
  const name = /^\/project\/([^/]+)/.exec(u.pathname)?.[1];
  if (!name) return undefined;
  return {
    name: "pypi-api",
    requests: [{ url: `https://pypi.org/pypi/${name}/json` }],
    render([b]) {
      const i = json(b!).info ?? notFound();
      const urls = Object.entries(i.project_urls ?? {}).map(([k, v]) => `${k}: ${str(v)}`);
      const desc = str(i.description);
      return [`# ${str(i.name)} ${str(i.version)}`, str(i.summary), `requires python: ${str(i.requires_python)}`, ...urls, ...(desc ? ["", /^\s*</.test(desc) ? text(desc) : desc] : [])].join("\n");
    },
  };
}

function wikipedia(u: URL): FastPlan | undefined {
  const lang = /^([a-z-]+)(?:\.m)?\.wikipedia\.org$/.exec(u.hostname)?.[1];
  const title = /^\/wiki\/([^?#]+)/.exec(u.pathname)?.[1];
  if (!lang || !title) return undefined;
  const api = `https://${lang}.wikipedia.org/w/api.php?action=query&prop=extracts&explaintext=1&format=json&redirects=1&titles=${encodeURIComponent(decodeURIComponent(title).replace(/_/g, " "))}`;
  return {
    name: "wikipedia-api",
    requests: [{ url: api }],
    render([b]) {
      const page: any = Object.values(json(b!).query?.pages ?? {})[0];
      if (!page || "missing" in page || !str(page.extract)) return notFound();
      return `# ${str(page.title)}\n\n${str(page.extract)}`;
    },
  };
}

interface HnItem {
  author?: string;
  title?: string;
  url?: string;
  text?: string;
  points?: number;
  children?: HnItem[];
}
const HN_DEPTH = 6;

function hackernews(u: URL): FastPlan | undefined {
  const id = u.hostname === "news.ycombinator.com" && u.pathname === "/item" ? u.searchParams.get("id") : null;
  if (!id || !/^\d+$/.test(id)) return undefined;
  return {
    name: "hn-algolia-api",
    requests: [{ url: `https://hn.algolia.com/api/v1/items/${id}` }],
    render([b]) {
      const s: HnItem = json(b!);
      if (!s.author && !s.title) return notFound();
      const out = [`# ${str(s.title)}`, `${s.points ?? 0} points | ${str(s.author)}${s.url ? ` | ${s.url}` : ""}`];
      if (s.text) out.push("", text(s.text));
      const walk = (kids: HnItem[], depth: number): void => {
        for (const c of kids) {
          if (!c.text) continue;
          const pad = "  ".repeat(depth);
          out.push(`${pad}- ${str(c.author)}: ${text(c.text).replace(/\n+/g, `\n${pad}  `)}`);
          if (c.children?.length) {
            if (depth + 1 < HN_DEPTH) walk(c.children, depth + 1);
            else out.push(`${pad}  (${c.children.length} deeper replies not shown)`);
          }
        }
      };
      out.push("", "## Comments");
      walk(s.children ?? [], 0);
      return out.join("\n");
    },
  };
}

function arxiv(u: URL): FastPlan | undefined {
  const id = u.hostname.replace(/^www\./, "") === "arxiv.org" ? /^\/abs\/(.+?)\/?$/.exec(u.pathname)?.[1] : undefined;
  if (!id) return undefined;
  return {
    name: "arxiv-api",
    requests: [{ url: `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(decodeURIComponent(id))}`, accept: "application/atom+xml, application/xml;q=0.9" }],
    render([b]) {
      const entry = /<entry>([\s\S]*?)<\/entry>/.exec(b!)?.[1];
      if (!entry || /arxiv\.org\/api\/errors/.test(entry)) return notFound();
      const tag = (t: string): string => clean(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`).exec(entry)?.[1] ?? "");
      const authors = [...entry.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>/g)].map((m) => clean(m[1]!));
      const links = [...entry.matchAll(/<link\b[^>]*href="([^"]+)"/g)].map((m) => unxml(m[1]!));
      return [`# ${tag("title")}`, `authors: ${authors.join(", ")}`, `published: ${day(tag("published"))}`, ...links, "", tag("summary")].join("\n");
    },
  };
}

const TABLE = [github, stackexchange, npm, pypi, wikipedia, hackernews, arxiv];

/** The plan for a URL, or undefined when no fast path applies. */
export function matchFast(u: URL): FastPlan | undefined {
  for (const f of TABLE) {
    try {
      const p = f(u);
      if (p) return p;
    } catch (e) {
      // a malformed percent escape in the path: this site's fast path does not apply, the plain read still can
      if (!(e instanceof URIError)) throw e;
    }
  }
  return undefined;
}

/** reddit hosts, which the reader answers with a hint and no network call. */
export const isReddit = (host: string): boolean => /(?:^|\.)(?:reddit\.com|redd\.it)$/i.test(host);
