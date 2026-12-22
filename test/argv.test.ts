import { describe, expect, it } from "vitest";
import { exitCodeFor, parseArgv } from "../src/server/argv.js";

describe("cli argv", () => {
  it("tabs: filter, list flag and profile", () => {
    expect(parseArgv(["tabs"])).toEqual({ verb: "tabs", args: {} });
    expect(parseArgv(["tabs", "git", "--profile", "work"])).toEqual({ verb: "tabs", args: { filter: "git", profile: "work" } });
    expect(parseArgv(["tabs", "--close", "work:1", "2", "--profile", "x"]).args).toEqual({ close: ["work:1", "2"], profile: "x" });
  });

  it("open: urls, --in, --read", () => {
    expect(parseArgv(["open", "https://a", "https://b", "--read", "form"]).args).toEqual({ urls: ["https://a", "https://b"], read: "form" });
    expect(parseArgv(["open", "https://a", "--in", "work:3"]).args).toEqual({ urls: ["https://a"], in: "work:3" });
    expect(() => parseArgv(["open"])).toThrow(/at least one url/);
  });

  it("read: numeric and boolean flags", () => {
    expect(parseArgv(["read", "work:4", "--mode", "text", "--find", "x y", "--max", "100", "--from", "5", "--diff"])).toEqual({
      verb: "read",
      args: { handle: "work:4", mode: "text", find: "x y", max: 100, from: 5, diff: true },
    });
    expect(() => parseArgv(["read", "h", "--max", "abc"])).toThrow(/whole number/);
    expect(() => parseArgv(["read", "h", "--max"])).toThrow(/needs a value/);
    expect(() => parseArgv(["read", "h", "--nope"])).toThrow(/unknown flag/);
  });

  it("act: steps are positionals, --timeout is a flag, a step value may contain dashes", () => {
    expect(parseArgv(["act", "work:4", "fill e1 --x", "click e2", "--timeout", "500"])).toEqual({
      verb: "act",
      args: { handle: "work:4", steps: ["fill e1 --x", "click e2"], timeout: 500 },
    });
    expect(() => parseArgv(["act", "work:4"])).toThrow(/at least one step/);
  });

  it("search joins words into one query and takes --limit; config takes get, set, list", () => {
    expect(parseArgv(["search", "rust", "async", "traits", "--limit", "3"])).toEqual({ verb: "search", args: { query: "rust async traits", limit: 3 } });
    expect(() => parseArgv(["search"])).toThrow(/needs a query/);
    expect(parseArgv(["config", "get", "search.backend"])).toEqual({ verb: "config", args: { action: "get", key: "search.backend" } });
    expect(parseArgv(["config", "set", "search.backend", "brave"])).toEqual({ verb: "config", args: { action: "set", key: "search.backend", value: "brave" } });
    expect(parseArgv(["config", "list"])).toEqual({ verb: "config", args: { action: "list" } });
    expect(() => parseArgv(["config", "set", "k"])).toThrow(/takes 2 arguments/);
    expect(() => parseArgv(["config"])).toThrow(/get, set or list/);
  });

  it("shot, reload-extension and watch map to verbs", () => {
    expect(parseArgv(["shot", "h:1"])).toEqual({ verb: "shot", args: { handle: "h:1" } });
    expect(parseArgv(["reload-extension", "--profile", "p"])).toEqual({ verb: "admin", args: { action: "reload_extension", profile: "p" } });
    expect(parseArgv(["watch", "h:1", "--ms", "100", "--reload-page", "--all"])).toEqual({
      verb: "admin",
      args: { action: "watch", handle: "h:1", ms: 100, reloadPage: true, all: true },
    });
  });

  it("unknown command prints usage", () => {
    expect(() => parseArgv(["nope"])).toThrow(/unknown command: nope/);
    expect(() => parseArgv([])).toThrow(/usage: tabhand/);
  });

  it("exit code is 1 only when the daemon sends x-tabhand-failed", () => {
    expect(exitCodeFor(new Response("x", { headers: { "x-tabhand-failed": "1" } }))).toBe(1);
    expect(exitCodeFor(new Response("x"))).toBe(0);
  });

  it("route and history", () => {
    expect(parseArgv(["route", "add", "github.com/acme/", "work"])).toEqual({ verb: "route", args: { action: "add", pattern: "github.com/acme/", profile: "work" } });
    expect(parseArgv(["route", "rm", "example.com"]).args).toEqual({ action: "rm", pattern: "example.com" });
    expect(parseArgv(["route", "list"]).args).toEqual({ action: "list" });
    expect(parseArgv(["route", "default", "work"]).args).toEqual({ action: "default", profile: "work" });
    expect(parseArgv(["route", "default", "--clear"]).args).toEqual({ action: "default", clear: true });
    expect(() => parseArgv(["route", "add", "x"])).toThrow(/takes 2 arguments/);
    expect(() => parseArgv(["route"])).toThrow(/add, rm, list or default/);
    expect(parseArgv(["history", "--limit", "5", "--find", "x"])).toEqual({ verb: "history", args: { limit: 5, find: "x" } });
    expect(parseArgv(["history"]).args).toEqual({});
  });
});
