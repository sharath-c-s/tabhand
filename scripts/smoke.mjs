// Live smoke: node scripts/smoke.mjs --profile <name>. Needs the daemon and a paired profile; not part of `npm test`.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = join(root, "e2e", "fixtures");
const profile = process.argv[process.argv.indexOf("--profile") + 1];
if (!profile || profile.startsWith("--")) {
  console.error("usage: node scripts/smoke.mjs --profile <name>");
  process.exit(2);
}

// Async on purpose: a sync exec would block this process's fixture server, so no fixture tab could ever load.
const run = promisify(execFile);
const cli = async (...args) => (await run("node", [join(root, "dist", "cli.js"), ...args], { encoding: "utf8", timeout: 120_000 })).stdout;
const server = createServer((req, res) => {
  try {
    const body = readFileSync(join(fixtures, req.url.slice(1)));
    res.writeHead(200, { "content-type": "text/html" }).end(body);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

const opened = [];
let failed = false;
const report = (ok, name, detail) => {
  failed ||= !ok;
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${detail}`);
};

for (const file of readdirSync(fixtures).filter((f) => f.endsWith(".html"))) {
  try {
    const handle = (await cli("open", `${base}/${file}`, "--profile", profile)).match(/^(\S+:\d+)\s/m)?.[1];
    if (!handle) throw new Error("open returned no handle");
    opened.push(handle);
    const form = await cli("read", handle, "--mode", "form");
    if (file !== "plain-form.html") {
      report(form.length > 0, file, `form read ${form.split("\n").length} lines`);
      continue;
    }
    const matches = [...form.matchAll(/^(\S+) (text|email|tel|number|textarea) "[^"]*"/gm)];
    const fields = matches.map((m) => m[1]);
    // number inputs reject letters, so they get digits
    const names = matches.map((m, i) => (m[2] === "number" ? String(40 + i) : `smoke-${i}-${m[1]}`));
    const out = await cli("act", handle, ...fields.map((ref, i) => `fill ${ref} ${names[i]}`));
    const after = await cli("read", handle, "--mode", "form");
    const missing = names.filter((n) => !after.includes(`"${n}"`));
    report(fields.length > 0 && missing.length === 0 && !out.includes("FAIL"), file, `${fields.length} fields filled, missing: ${missing.join(",") || "none"}`);
  } catch (e) {
    report(false, file, String(e.message).split("\n")[0]);
  }
}

if (opened.length) {
  try {
    await cli("tabs", "--close", ...opened);
  } catch (e) {
    report(false, "cleanup", String(e.message).split("\n")[0]);
  }
}
server.close();
process.exit(failed ? 1 : 0);
