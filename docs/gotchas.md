# Gotchas

Each entry is symptom, cause, fix.

## Build overwrites the live extension

Symptom: the extension changes behavior right after `npm run build`, or breaks mid-session.
Cause: the browser loads the unpacked extension from `dist/extension`, and the build wipes `dist/` first.
Fix: build when ready to go live, then run `tabhand reload-extension`. Check with `node scripts/smoke.mjs --profile <name>`.

## MV3 service worker restarts

Symptom: a `background.ts` bug appears only after some idle time.
Cause: the service worker restarts and loads the new `background.js` from disk. Unit tests do not drive `background.ts`.
Fix: after any `background.ts` change, build, reload the extension and run the smoke script. The dropped `exec` return value of 2026-12-22 was this class.

## Manifest changes disable the extension

Symptom: the extension turns off or gets a new id after an update.
Cause: new required permissions need re-approval, and a changed key changes the id.
Fix: do not touch manifest permissions or the key. Optional permissions are the safe route.

## Dia and Chrome look alike

Symptom: `doctor` shows `chrome` for a Dia profile, or the wrong profile gets `default`.
Cause: Dia and Chrome share Chromium brands, so the extension's own `caps.browser` cannot tell them apart.
Fix: the daemon names the browser from the process that owns the extension socket (`lsof` on the peer port, then `ps` for its path). Map by the outermost `.app` bundle in that path, not the process name: Dia connects from `Dia.app/.../Browser Helper (Aperitif)`. If the lookup fails, `doctor` falls back to `caps.browser` shown with `?`.

## Background screenshot activates the tab

Symptom: `shot` of a background tab flips the visible tab for a moment.
Cause: `captureVisibleTab` sees only the active tab.
Fix: this is by design. tabhand activates, captures and restores the previous tab.

## Debugger banner

Symptom: the browser shows "tabhand is debugging this browser".
Cause: trusted typing, `press`, the `upload` fallback and `observe` attach the debugger.
Fix: the banner goes away on detach. Reads and DOM-path acts never attach it.

## Sync exec blocks the fixture server

Symptom: the smoke script hangs while the CLI waits for a page served by the same process.
Cause: `execSync` blocks the event loop that serves the fixture.
Fix: run the CLI async. The smoke script does.

## Number inputs reject letters

Symptom: a smoke `fill` of text into a number input fails.
Cause: the browser sanitizes the value of `type=number`.
Fix: fill digits only in number fields.

## example.com has no h1

Symptom: a smoke check that expects an `h1` on example.com fails.
Cause: the page has none.
Fix: use a local fixture for structure checks, not example.com.

## Stale tests from nested worktrees

Symptom: vitest runs tests twice or fails on code that is not in the tree.
Cause: vitest also finds tests under `.claude/worktrees/` from builder worktrees.
Fix: remove finished worktrees (`git worktree remove`) before running `npm test`.

## content.js size budget

Symptom: content.js grows past 36 KB minified (raised from 32 KB for the submit guard and the calendar bounds) and every call injects more code.
Cause: a content-side file imports a module that pulls in zod or other large code, for example `shared/protocol.ts`.
Fix: content and popup import only `shared/constants.ts`. Check the bundle size after `npm run build`.

## Debugger keys do not reach background tabs

Symptom: in Dia, `act press Enter` on a background tab answers `ok` but a widget with a `keydown` listener never reacts, and `select` on an ng-select or select2 style box times out or ends `unverified`. The same steps work when the tab is in the foreground.
Cause: trusted keys sent through the debugger (`Input.dispatchKeyEvent`) are not delivered to a page whose tab is not the active tab of its window. jsdom tests dispatch DOM key events, so they never showed it.
Fix: widget keys (select open keys, option picking, date keys, Escape) go out as synthetic DOM key events first (`key` content command: keydown, keypress, keyup on the focused element), and as debugger keys only when the page showed no reaction. `press` tries the synthetic key first only when the tab is not active, and says `via dom` or `via debugger`. A widget that checks `isTrusted` still gets the debugger key, which works only in a foreground tab. A widget that changes state with no DOM change, no `preventDefault` and no value change cannot be told from one that ignored the key, so it can see the key twice.

## Cleanup filters close the user's tabs

Symptom: a cleanup step closed a tab the user had opened.
Cause: the filter matched every `127.0.0.1` tab, not only the ones the run opened.
Fix: record handles from `open` and close exactly those.

## Dia rejects tab groups

Symptom: `open --group` in Dia fails, or in older builds the tab opens and the group step reports `Tab not found for session ID: TabSessionID(value: <id>)`.
Cause: Dia exposes `chrome.tabs.group` but rejects every extension call, for background and foreground tabs, with or without a window id, and after retries (checked 2026-12-23).
Fix: none on our side. The daemon refuses Dia profiles for `open --group`, `tabs --ungroup` and `tabs --close-group` with `error NOT_SUPPORTED`, and maps the Dia error from an unidentified Dia to the same line. Use Chrome or Brave for groups.

## npm install reformats package.json

Symptom: a diff shows `repository`, `bugs` and `engines` expanded from one line to several.
Cause: `npm install <pkg>` rewrites package.json in its own format.
Fix: after adding a dependency, restore the one-line objects so the diff holds only the dependency line.

## htmlparser2 slows down on deep nesting

Symptom: a page with tens of thousands of nested tags makes `read <url>` take seconds and blocks the daemon.
Cause: htmlparser2's own open-element stack is quadratic in depth, on top of any work in the emitter.
Fix: keep the hard parse stop at depth 4096, the 512 render depth and the 200k element budget in `src/server/web/html.ts`. Do not raise them without a timing test.

## MCP tools/list is at its size cap

Symptom: the `tools/list` size test fails after a new tool field.
Cause: the cap is 3200 bytes and the list is at 3197.
Fix: shorten descriptions, or raise the cap on purpose and say why.

## Long-lived test tabs keep old state

Symptom: a live check on a tab that was used across several builds behaves inconsistently (a step falls back where it worked before, a read times out after 30 s).
Cause: older builds left values, readonly toggles or a stuck dialog in that page.
Fix: after a behaviour change, retest on a freshly opened tab, and close the old one by its handle.
