import { build } from "esbuild";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { firefoxManifest } from "./manifest.mjs";

const define = {
  __BUILD_ID__: JSON.stringify(String(Date.now())),
  __VERSION__: JSON.stringify(JSON.parse(readFileSync("package.json", "utf8")).version),
};

rmSync("dist", { recursive: true, force: true });
mkdirSync("dist/extension", { recursive: true });

await build({
  entryPoints: ["src/server/index.ts"],
  outfile: "dist/server.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  // CJS deps (ws) need require() inside the ESM bundle
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  define,
});

await build({
  entryPoints: ["src/server/cli.ts"],
  outfile: "dist/cli.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  // admin commands import the server bundle at runtime
  external: ["./server.js"],
  define,
});

await build({
  entryPoints: { background: "src/extension/background.ts", popup: "src/extension/popup/popup.ts" },
  outdir: "dist/extension",
  bundle: true,
  platform: "browser",
  format: "esm",
  target: "chrome120",
  define,
});

await build({
  entryPoints: { content: "src/extension/content/index.ts" },
  outdir: "dist/extension",
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "chrome120",
  minify: true,
  define,
});

// synchronous page engine the server sends to Safari through AppleScript `do JavaScript`
await build({
  entryPoints: { "content-sync": "src/extension/content/sync.ts" },
  outdir: "dist",
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "safari16",
  minify: true,
  define,
});

cpSync("src/extension/manifest.json", "dist/extension/manifest.json");
cpSync("src/extension/popup/popup.html", "dist/extension/popup.html");

// Firefox: the same bundles, a generated manifest
mkdirSync("dist/extension-firefox", { recursive: true });
for (const f of ["background.js", "popup.js", "content.js", "popup.html"]) cpSync(`dist/extension/${f}`, `dist/extension-firefox/${f}`);
const chromium = JSON.parse(readFileSync("src/extension/manifest.json", "utf8"));
writeFileSync("dist/extension-firefox/manifest.json", JSON.stringify(firefoxManifest(chromium), null, 2) + "\n");
