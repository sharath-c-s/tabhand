# State

Branch at last update: `main`. Last update: 2026-12-22.

## Shipped

- 2026-12-23: tab groups. `open --group <name> [--color c]`, group labels in `tabs`, `tabs --group|--ungroup|--close-group`. Works through the Chromium tab group API (Chrome, Brave) and Firefox when it has `tabs.group`. Titles and colors need the optional `tabGroups` permission (popup button). Group names are remembered per browser session. Dia exposes the API but rejects every call, so Dia answers NOT_SUPPORTED. Not yet run live in Chrome or Brave.
- 2026-12-22: web client. `read <url>` over plain HTTP with an SSRF guard, caps, typed error codes and per-host cooldown; site fast paths (GitHub, Stack Exchange, npm, PyPI, Wikipedia, Hacker News, arXiv); routed hosts read through the real tab; `search` with Exa (default), SearXNG or Brave; `config` verb; optional SearXNG compose, tab search and yt-dlp captions. MCP now has `search` instead of `admin`.
- 2026-10-31: P0 spine, WebSocket bridge with Origin check and mutual HMAC pairing.
- 2026-11-02: P1 read tools and P2 act tools, review fixes.
- 2026-11-11: `select` drives custom dropdowns, comboboxes and typeaheads.
- 2026-11-17: `tab_close` tool.
- 2026-11-23: one shared daemon for every session and profile.
- 2026-12-08: `observe` for console errors and failed requests, then `upload` through a button.
- 2026-12-22: zod-free content bundle, inject once, settle on reads only.
- 2026-12-22: CLI with five verbs and a 6-tool MCP facade over one verb core.
- 2026-12-22: smaller outlines, dialog first, verify after re-render, clear before debugger typing.
- 2026-12-22: smoke script, 6/6 live PASS on two profiles.
- 2026-12-22: any-browser support: caps flags, Firefox build, Safari osa driver, `doctor`, `setup`.
- 2026-12-22: Arc dropped, browser identity from the peer process, default browser rule; `setup` lists dia, chrome, brave, firefox, safari.

## In flight

- Nothing. Public on GitHub since 2026-12-22 (main starts from one fresh commit).

## Open threads

- Live checks still missing: Safari via AppleScript, the Firefox build, the peer-process browser lookup (`lsof`) and the default browser read were never run against a real browser.
- Arc support was removed on 2026-12-22 (see decisions). `dia://extensions` in `tabhand setup dia` is unverified.

- `observe` and the Firefox build are verified only on Chromium profiles. Firefox and Safari have no live run.
- Safari handles are positional. They shift when windows or tabs change.
- A test that drives `background.ts` `exec` does not exist. Only the live smoke covers it.

## Known bugs

- `preOpen` in the select code is a per-document singleton. Concurrent selects on one tab race.
- `shownNow` in select costs O(page) per open.
- Options inside shadow DOM fail closed in `select`.
- `fill` on React number inputs can show the value while app state keeps the old one.
- `fill` on a controlled textarea (a profile summary field) can report verified while the value never persists.
- `check` on Radix button-role checkboxes can report "state did not change" although it changed.
- `select` on a skills typeahead can return `verified:false` although the chip was added.
- `read_text` can exclude open dialog content. Use the outline for modals.
- Job cards that are click handlers on divs get no refs, so they cannot be opened.
- Combobox labels can come from the previous sibling's text.
- `press Backspace` had no effect on a focused masked input.
- `upload` cannot reach a hidden file input behind a button on some sites ("Attach files" on a freelance marketplace).
- Client-side route changes can leave `read` stale until a screenshot is taken.
- Closed listboxes can show up in the outline after several selects on one page.
- `shot` timed out three times on one heavy marketplace tab.

## Next ideas

- Phase 5: remove the MCP SDK, zod and the HTTP MCP facade after two weeks of CLI-only use.
- Pinned extension id plus a unix socket for the CLI, then drop pairing and the bearer token.
- Shared-tabs restriction: limit which tabs an agent session may touch.
- Sign the Firefox build as unlisted so it survives restarts.

## Failed approaches

- CDP remote-debugging port as the driver: Chrome 136 and later block it on the default profile.
- Letting verify read the DOM right after the write: the framework had not re-rendered yet, so it reported false `verified: true`. Fixed by verifying after re-render.
- Debugger typing without clearing first: on masked inputs it appended to the old value. Fixed by select-all and delete first.
- Splicing page data into AppleScript source: rejected, injection risk. The driver uses argv items.
- Running the CLI with sync `exec` in the smoke script: it blocked the fixture server in the same process. The script now runs the CLI async.
