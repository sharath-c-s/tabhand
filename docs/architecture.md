# Architecture

## Components

- Daemon: `src/server/index.ts` starts `http.ts` and `bridge.ts`. HTTP serves MCP on `/mcp`, the CLI on `POST /rpc`, and `GET /health`. The bridge is a `ws` server (default port 18765) with one connection per browser profile. A launchd job (`launchd.ts`) keeps it running.
- Verb core: `src/server/verbs.ts` holds `tabs`, `open`, `read`, `act`, `shot`, `search` and `admin`. `render.ts` turns results into compact text and handles step grammar, `--find`, `--diff` and paging. `tools.ts` exposes the same verbs as 6 MCP tools, without `admin`. `upload.ts` stages upload paths.
- CLI: `src/server/cli.ts` with parsing in `argv.ts`. It reads the bearer token from the config dir and posts to `/rpc`. Daemon commands (`serve`, `install`, `pair-code`, `mcp-token`) load `dist/server.js`. `doctor` goes through `/rpc` as an admin call. `setup` runs locally: `setup.ts` prints browser setup text and writes nothing.
- Extension background: `src/extension/background.ts` is the MV3 service worker. `connection.ts` keeps the WebSocket with backoff. `act.ts` runs steps and picks DOM or debugger. `frames.ts` injects the content script and pins documents. `debugger.ts`, `capture.ts`, `observe.ts` and `tab-load.ts` cover trusted typing, screenshots, console and network capture and load waits. `detect-browser.ts` and `src/shared/caps.ts` report browser capabilities.
- Content engine: `src/extension/content/` is injected into each frame. `dom.ts` builds outlines, forms and refs. `act.ts` performs and verifies fill, select, check, click, press and wait. `settle.ts` waits for the page on reads. `sync.ts` and `index.ts` handle messages.
- osa driver: `src/server/osa.ts` drives Safari (virtual profile `safari`) with `osascript`. Values go in as argv items. `src/server/browser.ts` names the browser behind each extension connection (`lsof` on the peer port, once per connection) and reads the macOS default browser; `doctor` shows both, and `open` without a profile prefers the default browser's only profile.
- Store: `src/server/store.ts` owns the SQLite file `tabhand.db` (tables `routes`, `settings`, `history`; `user_version` for migrations). `verbs.ts` reads routes for `open` and appends one history row per verb call, without query strings, page text or act values. A failed history write is logged once and never fails the verb.
- Shared: `src/shared/protocol.ts` (zod schemas, daemon and extension only), `handshake.ts` (pairing), `constants.ts` (zod-free), `build-id.ts`, `base32.ts`, `config-dir.ts`.
- Build: `scripts/build.mjs` bundles server, CLI, extension and the Firefox variant (`scripts/manifest.mjs`). `scripts/smoke.mjs` is the live check.

## Request path: one read

1. `tabhand read work:412 --mode form` posts `{verb, args}` to `/rpc` with the bearer token.
2. `verbs.ts` resolves the handle to a profile and queues the call behind other calls on the same tab.
3. The bridge sends the request over that profile's WebSocket.
4. The extension makes sure the tab is awake and loaded, injects `content.js` once per document, and asks the content engine to settle and build the outline or form.
5. The result returns with refs. `render.ts` formats compact text and wraps page text in `<untrusted-page-content>` tags.

## Request path: one act

1. `tabhand act work:412 "fill e3 hello" "click e7"` posts to `/rpc`. `render.ts` parses the steps.
2. The extension sends each step to the content engine in order. Frame 0 refs `e3` map back to `f0e3`.
3. The engine rejects a ref from a replaced document as stale. Otherwise it acts through the DOM, waits for re-render, and verifies the value.
4. If verification fails and the browser has a debugger, the background clears the field and types through the debugger, then detaches.
5. Output is one `ok ...` or `FAIL ...` line per step, then `skipped <n>`. The run stops at the first failure.

## Request path: read a URL

1. `read` sees a handle that starts with a scheme and `//` and takes the web path. The daemon loads `src/server/web/` with a dynamic import on the first call.
2. `guard.ts` checks scheme, port and userinfo, resolves the host, and requires every address to be public. `transport.ts` then connects to that checked address only (a `lookup` pin), so DNS cannot change it mid-request.
3. Redirects are followed by hand, up to 5, and each hop runs the whole guard again. The body is streamed and cut at 2 MB. The whole fetch has a 15 s deadline. A limiter runs 4 fetches at once and 2 per host.
4. `classify.ts` labels blocks (status, challenge pages, sign-in redirects, empty shells). A block or 429 starts a per-host cooldown in memory.
5. HTML goes through `html.ts` (htmlparser2 tokenizer and a small emitter). Markdown, plain text and JSON pass through. The text is wrapped as untrusted and paged by the same cache as tab reads. A failure is the one line `error <CODE>. hint: <text>` and the outcome is marked failed.

## Trust boundaries

- Network: the daemon listens on 127.0.0.1 only. `/mcp` and `/rpc` need the bearer token and reject any `Origin` header and any non-loopback `Host`. `/health` needs no token and lists profile names.
- Extension link: the WebSocket checks `Origin` (chrome-extension and moz-extension) and runs a mutual HMAC pairing with the secret from `pair-code`. The optional `TABHAND_EXTENSION_IDS` list narrows allowed ids.
- Secrets: the secret and mcp-token live in the config dir with mode 0600. Do not log or commit them.
- Page content: it is untrusted data. It is wrapped in `<untrusted-page-content>` tags and never echoed into error text. Password fields are refused.
- Page access: `<all_urls>` is optional and granted in the popup. `debugger` is a required permission and is attached only per use.
- Web reads: the daemon fetches only public addresses on ports 80 and 443, never sends cookies, and never retries as another browser. Local and logged-in pages go through a real tab.
- AppleScript: no data is spliced into script source.
