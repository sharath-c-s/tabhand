# tabhand

tabhand lets coding agents drive browser tabs in Dia, Chrome, Brave, Firefox and Safari. A long-lived local daemon talks to an MV3 browser extension (or to osascript for Safari). Agents call it through the `tabhand` CLI (`tabs`, `open`, `read`, `act`, `shot`, `search`, plus admin) or through a 6-tool MCP facade with the same fields. `admin` is CLI and `/rpc` only. User-facing usage lives in [README.md](README.md). Do not repeat it here. The terms profile, handle and verb core are defined once, in the Terms list of the README.

## Stack

TypeScript, Node 22.13+, esbuild bundles, vitest with jsdom, `ws` for the extension socket, the MCP SDK and zod for the HTTP MCP facade only. No runtime framework.

## Components and data flow

- Daemon (`src/server/index.ts`, `http.ts`, `bridge.ts`): one `tabhand serve` process under launchd. It serves HTTP MCP on `/mcp`, the CLI on `POST /rpc`, `GET /health`, and holds one WebSocket per browser profile (default ports 18765 and 18766).
- Verb core (`src/server/verbs.ts`, `render.ts`): the verbs `tabs`, `open`, `read`, `act`, `shot`, `search` plus `admin`. The CLI and the MCP tools both call it. Output is compact text.
- CLI (`src/server/cli.ts`, `argv.ts`): thin client with no MCP SDK and no zod. Agent verbs go to `/rpc`. Admin commands load `dist/server.js` at run time.
- Extension background (`src/extension/background.ts`, `act.ts`, `frames.ts`, `debugger.ts`, `observe.ts`): MV3 service worker. It answers daemon requests, injects the content script once per document, and uses the debugger only for trusted typing, `upload` fallback, `shot` and `observe`.
- Content engine (`src/extension/content/`): `dom.ts` builds outlines and stable refs. `act.ts` runs fill, select, check, click, press and wait: DOM first, debugger second. `settle.ts` waits for the page to go quiet on reads.
- osa driver (`src/server/osa.ts`): macOS only. Safari (virtual profile `safari`) through argv-based `osascript`. `src/server/browser.ts` finds the browser that owns an extension socket and the macOS default browser.
- Store (`src/server/store.ts`): `node:sqlite` db at `<configDir>/tabhand.db` with routes, the default profile and a capped verb history. Only the daemon opens it, so `dist/cli.js` stays free of sqlite. `route`, `history` and `config` are CLI-only verbs.
- Web reader (`src/server/web/`): `read <url>` over plain HTTP. `guard.ts` is the SSRF guard, `transport.ts` the pinned socket, `html.ts` the htmlparser2 text emitter, `classify.ts` the block detection, `index.ts` the limiter, cooldowns and error lines, `fast.ts` the per-site API fast paths. A URL that matches a store route is read through that profile's tab by `verbs.ts` instead, and the tab is closed after. The daemon loads it with a dynamic import on the first URL read, so `dist/cli.js` and idle memory stay free of it.
- Search (`src/server/web/search.ts`, `config-keys.ts`): `search <query>` with the backends `exa` (default, keyless hosted MCP), `searxng` (configured local url, the only fetch outside the SSRF rule) and `brave`, picked by `tabhand config set search.backend`. `config-keys.ts` reads the backend names and the default from the `BACKENDS` table in `search.ts`, so adding a backend is one table entry. `search.ts` is therefore loaded with the config keys, not lazily. History never stores the query. A rate limit stops with a hint and never switches backend. `search --tab` reads results from a real tab through `snapshot` with `hrefs`. `captions.ts` runs `yt-dlp` for YouTube watch urls when it is installed, through the shared web limiter (`limiter.ts`). `docker/searxng/` holds the optional compose file.
- Tab groups (`src/extension/groups.ts`, `popup/grant.ts`, `verbs.ts`): `open --group` and `tabs --group|--ungroup|--close-group` call the extension methods `tab_group` and `tab_ungroup`. The names live in the store table `tab_groups`; titles and colors need the optional `tabGroups` permission, granted in the popup. The table also stores the extension's `browserSession`, and a mapping from another session is dropped. `groupSupport` in `verbs.ts` is the one check for Safari, Dia, Firefox without `tabs.group` and old extensions, and it answers NOT_SUPPORTED before any tab opens.
- Shared (`src/shared/`): protocol, handshake, caps, constants. `constants.ts` stays zod-free so the content bundle stays small.
- Request path: CLI or MCP call, verb core, bridge picks the profile from the handle, WebSocket to the extension, content script, result back as text. See [docs/architecture.md](docs/architecture.md).

## Commands

- `npm run typecheck`: `tsc --noEmit`.
- `npm test`: `vitest run` (about 800 tests).
- `npm run build`: bundles into `dist/` (server.js, cli.js, extension, extension-firefox). This overwrites the live unpacked extension.
- `node scripts/smoke.mjs --profile <name>`: live check against a connected profile with a local fixture server.
- Restart the daemon: `launchctl kickstart -k gui/$(id -u)/com.tabhand.daemon`. Extensions reconnect within 20 s.
- Reload the extension remotely: `tabhand reload-extension [--profile p]`.
- Diagnose: `tabhand doctor`. Browser setup steps: `tabhand setup <browser>`.

## Conventions

- Every behavior change gets a test. A bug fix gets a failing-first test.
- Do not ask the user to act in the browser. Use `tabhand reload-extension` and the smoke script.
- Keep the handshake, the request envelope and the `extension_reload` method frozen. A new daemon must be able to reload an old extension.
- Do not change manifest permissions or the key without a written reason. It disables the extension or changes its id.
- Page text returned to agents stays inside `<untrusted-page-content>` tags.
- Values never go into AppleScript source. Pass them as argv items.
- Keep `content.js` under the size budget (minified, 36 KB: the submit guard and the calendar bounds need the room) and `tools/list` under 3200 bytes.
- Plain short sentences in docs. No em dashes. One paragraph is one line.
- Commit docs and code by explicit path when several workers share the tree.

## Gotchas that affect every task

- `npm run build` replaces `dist/extension`, which the browser loads. The service worker picks up the new `background.js` on its next restart.
- A change in `background.ts` has no seam in the unit tests. Check it live with `node scripts/smoke.mjs`.
- Run the CLI async inside scripts that also host a fixture server in the same process.
- vitest also finds tests under `.claude/worktrees/`. Remove stale worktrees before running tests.
- Dia and Chrome share Chromium brands: browser identity comes from the peer process, not from the extension.
- Firefox and Safari have no debugger. Debugger-backed steps report `not supported`.
- Refs go stale after navigation. Read again before acting.
- Full list: [docs/gotchas.md](docs/gotchas.md).

## Docs index

| File | Read when |
|---|---|
| [README.md](README.md) | You need usage, verbs, browser table, setup or security notes. |
| [docs/architecture.md](docs/architecture.md) | You change the daemon, the bridge, the extension or the request path. |
| [docs/decisions.md](docs/decisions.md) | You want to know why something is built this way before you change it. |
| [docs/gotchas.md](docs/gotchas.md) | A build, reload, live check or test behaves strangely. |
| [docs/STATE.md](docs/STATE.md) | You start a session and need what shipped, what is open and what is next. |
| [E2E_TEST_PLAN.md](E2E_TEST_PLAN.md) | You run or extend manual end-to-end checks. |
