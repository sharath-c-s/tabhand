# State

Branch at last update: `main`. Last update: 2026-12-22.

## Shipped

- 2026-12-24: form widgets. `select` drives dropdowns that open only on keys or ignore option clicks (ng-select, select2 style); new act step `date <ref> <YYYY-MM-DD|YYYY-MM>` for native inputs, calendar pickers (jQuery UI and select-based included), month pickers and a labelled last-resort value write; switches and hidden checkboxes listed with on/off; checkbox labels never taken from a large ancestor. Safety: a submit guard around every key tabhand sends, keys only to the widget's own input, an other-field guard that restores and fails loudly, synthetic keys first so widgets work in background tabs. Verified live on a real form (a date of birth, two month pickers, a country code).
- 2026-12-23: tab groups. `open --group <name> [--color c]`, group labels in `tabs`, `tabs --group|--ungroup|--close-group`. Works through the Chromium tab group API (Chrome, Brave) and Firefox when it has `tabs.group`. Titles and colors need the optional `tabGroups` permission (popup button). Group names are remembered per browser session. Dia exposes the API but rejects every call, so Dia answers NOT_SUPPORTED. Not yet run live in Chrome or Brave.
- 2026-12-22: web client. `read <url>` over plain HTTP with an SSRF guard, caps, typed error codes and per-host cooldown; site fast paths (GitHub, Stack Exchange, npm, PyPI, Wikipedia, Hacker News, arXiv); routed hosts read through the real tab; `search` with Exa (default), SearXNG or Brave; `config` verb; optional SearXNG compose, tab search and yt-dlp captions. MCP now has `search` instead of `admin`.
- 2026-10-31: P0 spine, WebSocket bridge with Origin check and mutual HMAC pairing.
- 2026-11-02: P1 read tools and P2 act tools, review fixes.
- 2026-11-11: `select` drives custom dropdowns, comboboxes and typeaheads.
- 2026-11-17: `tab_close` tool.
- 2026-12-24: `select` opens dropdowns that need a trusted key and picks by keyboard when option clicks are ignored; `click <option>` falls back the same way. Checked live on a real form: a country code select.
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

- Tab groups have never run live: both connected profiles are Dia, which rejects the group API. A live run needs a Chrome or Brave profile (`tabhand setup chrome`).
- Safari via AppleScript and the Firefox build have no live run. `dia://extensions` in `tabhand setup dia` is unverified.
- Search depends on Exa's keyless hosted endpoint, which has no SLA. On a rate limit or outage, switch with `tabhand config set search.backend searxng|brave`.
- YouTube captions need `yt-dlp` on PATH. They have never run live.
- The SearXNG compose file was checked as text only, never started.
- Safari handles are positional. They shift when windows or tabs change.
- The MCP `tools/list` is at 3197 of 3200 bytes. A new tool field needs shorter descriptions or a higher cap.
- The switch fix (a hidden-checkbox switch in a profile edit dialog, `role=switch`) is tested on fixtures only, never on a live page.
- A date picker that reacts to keys only after a delay can end on the labelled value-write fallback in a real browser (seen on the async fixture), even though the field value is right.
- `content.js` is at about 35 KB of its 36 KB budget.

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
- A transient `caps` failure or an extension reload drops stored tab group names (safe: it never closes the wrong tabs), so `tabs` shows `[group <id>]` until the group is made again.
- `search --tab` with Google can glue the result URL text onto the first title.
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
- Tab groups in Dia (2026-12-23): `chrome.tabs.group` exists but fails with `Tab not found for session ID: TabSessionID(value: N)` for background tabs, for foreground tabs, with an explicit `createProperties.windowId`, and with retries over 5 s. Dia is refused instead.
- Matching the peer process by name for browser identity: Dia connects from a helper named `Browser Helper (Aperitif)`. The daemon now maps the outermost `.app` bundle in the process path.
- 2026-12-24: `date <ref> <YYYY-MM-DD|YYYY-MM>` for native, calendar and read-only date pickers (calendar, keyboard, then a direct write that says the app model may not see it); `read` lists an open calendar. `select` also accepts a trigger that shows only part of the option ("+91" for "India (+91)"). content.js is now about 30 KB. Checked live: a date of birth and two month pickers on a real form were set through the real calendar. The switch fix is still unchecked live.
