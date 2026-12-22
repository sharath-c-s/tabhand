/** YouTube captions through `yt-dlp`, only when it is installed. Loaded lazily by the daemon on the first YouTube read. */
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const YT_TIMEOUT_MS = 60_000;
const YT_HOST = /^(www\.|m\.)?youtube\.com$/i;

export type Run = (file: string, argv: string[], timeoutMs: number) => Promise<void>;

const defaultRun: Run = (file, argv, timeoutMs) =>
  new Promise((resolve, reject) => execFile(file, argv, { timeout: timeoutMs, maxBuffer: 1_000_000 }, (e) => (e ? reject(e) : resolve())));

/** A `youtube.com/watch?v=` address; short links and playlists take the normal path. */
export function isYoutubeWatch(url: string): boolean {
  try {
    const u = new URL(url);
    return (u.protocol === "https:" || u.protocol === "http:") && YT_HOST.test(u.hostname) && u.pathname === "/watch" && /^[\w-]{6,20}$/.test(u.searchParams.get("v") ?? "");
  } catch {
    return false;
  }
}

/** Plain text from WebVTT: header, cue ids, timing lines and inline tags dropped, repeated lines (rolling auto captions) kept once. */
export function vttToText(vtt: string): string {
  const out: string[] = [];
  let last = "";
  for (const raw of vtt.replace(/\r/g, "").split("\n")) {
    const l = raw.trim();
    if (!l || /^(WEBVTT|NOTE|STYLE|Kind:|Language:)/.test(l) || l.includes("-->") || /^\d+$/.test(l)) continue;
    const text = l.replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();
    if (!text || text === last) continue;
    last = text;
    if (!out.includes(text)) out.push(text);
  }
  return out.join("\n");
}

/** yt-dlp skips auto subtitles for a language that has manual ones, so a plain `<id>.en.vtt` is manual or the only one; `-orig` files are the auto originals and come last. */
export function pickSubtitle(files: string[]): string | undefined {
  const vtt = files.filter((f) => f.endsWith(".vtt")).sort();
  return vtt.find((f) => !/-orig\.vtt$/.test(f)) ?? vtt[0];
}

/** Captions text, or undefined when yt-dlp is missing, fails or finds none (the caller then reads the page the normal way). The temp dir is always removed. */
export async function youtubeCaptions(url: string, run: Run = defaultRun): Promise<string | undefined> {
  const dir = await mkdtemp(join(tmpdir(), "tabhand-yt-"));
  try {
    await run("yt-dlp", ["--skip-download", "--write-subs", "--write-auto-subs", "--sub-langs", "en.*", "--sub-format", "vtt", "-o", join(dir, "%(id)s"), url], YT_TIMEOUT_MS);
    const file = pickSubtitle(await readdir(dir));
    if (!file) return undefined;
    return vttToText(await readFile(join(dir, file), "utf8")) || undefined;
  } catch {
    return undefined;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** `youtubeCaptions` for a watch url, undefined for any other url so the caller can skip the check with one call. */
export const readCaptions = (url: string, run?: Run): Promise<string | undefined> => (isYoutubeWatch(url) ? youtubeCaptions(url, run) : Promise.resolve(undefined));
