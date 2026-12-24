# Decisions

## Single shared daemon (2026-11-23)

Decision: one long-lived `tabhand serve` process serves every agent session and holds one WebSocket per browser profile.
Why: several sessions and profiles ran at the same time and fought over one port. One owner removes the race and the per-session stdio servers.
Rejected: one stdio MCP server per session (port clashes, duplicate pairing). One daemon per profile (more ports, no merged `tabs`).

## DOM first, then debugger (P1, P2, 2026-11-02)

Decision: acts try the DOM path (native setter plus events) and escalate to trusted typing through the debugger only when verification fails.
Why: the DOM path is fast and shows no debugging banner. The debugger is needed only for masked and controlled inputs.
Rejected: debugger for every act (banner, slower). DOM only (fails on controlled inputs).

## CLI first, seven names plus a 6-tool MCP facade (2026-12-22)

Decision: agents use `tabs`, `open`, `read`, `act`, `shot`, `search` and `admin`, as a CLI over `POST /rpc` or as 6 MCP tools with the same fields (`admin` is CLI and `/rpc` only, so `search` fits in six tools).
Why: 17 tools and pretty JSON cost many tokens per session. A CLI with compact text output is the lightest interface.
Rejected: keeping 17 tools. CLI only with no MCP (some clients need MCP, so the facade stays until phase 5).

## Handles carry the profile (2026-12-22)

Decision: a tab handle is `<profile>:<tabId>`. A bare tab id works only when it is unambiguous.
Why: bare tab ids clash across profiles. The handle routes the call without a separate profile argument.
Rejected: a global tab id space (needs daemon-side renumbering). A mandatory `--profile` on every call.

## Keep pairing and the bearer token (2026-12-22)

Decision: keep HMAC pairing and the bearer token, and freeze the handshake, the request envelope and `extension_reload`.
Why: the user must not need to act in the browser. A new daemon has to reload the old extension remotely, and the extension id and permissions stay unchanged.
Rejected: pinned extension id plus unix socket now (needs a browser-side reinstall). Deferred to the next ideas list.

## Firefox without debugger, Safari through AppleScript (2026-12-22)

Decision: Firefox gets a second manifest and no debugger. Safari (and Arc spaces, until Arc support was dropped later the same day) use an osa driver that runs `osascript` with argv items. Unsupported steps fail with a clear `not supported` message.
Why: Firefox has no `chrome.debugger`. Safari has no usable extension path without a signed app. Capability flags let one engine serve all browsers.
Rejected: CDP port (blocked on default profiles). WebDriver (heavy, needs a separate browser instance). AppleScript source built from data (injection risk).

## Arc dropped, browser identity and default browser (2026-12-22)

Decision: Arc support is removed (spaces code, `--space`, `--spaces`, `--browser`, the `arc` setup target). The supported set is Dia, Chrome, Brave, Firefox and Safari. The daemon names the browser behind each extension connection from the process that owns the peer TCP port, and reads the macOS default browser to pick a profile for `open` when none is given.
Why: Chrome covers the Chromium case. Dia and Chrome share Chromium brands, so only the process tells them apart.
Rejected: keeping Arc as an unlisted target (dead code). Asking the extension to guess from the userAgent (Dia looks like Chrome).

## Tab groups, optional tabGroups permission (2026-12-23)

Decision: grouping uses `chrome.tabs.group` and `tabs.ungroup`, which need no permission. Naming and coloring use `chrome.tabGroups`, declared only in `optional_permissions` and granted in the popup. The daemon keeps group names in the store table `tab_groups`, so groups work before the grant. Each stored name carries the `browserSession` id of the extension (`chrome.storage.session`), because Chromium group ids last one browser session only: a mapping from another session is deleted, never used. One daemon function (`groupSupport`) decides whether a profile can group, so every refusal happens before a tab opens.
Why: a new required permission can disable the extension or prompt on update, and the owner must not have to act in the browser for the core feature. The permissions list, the optional host permission and the key are unchanged.
Rejected: a required `tabGroups` permission. Sniffing the browser from the userAgent (every call is feature-detected). Declaring `tabGroups` in the Firefox manifest (support as an optional permission there is unverified).

## Web client: read <url> and search (2026-12-22)

Decision: `read <url>` fetches anonymously over plain HTTP (site APIs first, then HTML to text) and never uses the user's browser session. `open <url> --read text` is the only path that carries the user's login, and `read <url>` uses it automatically only for hosts with a route. `search` defaults to Exa's keyless hosted endpoint, with SearXNG (Docker) and Brave as options. Blocked pages get a typed error with a hint and a per-host cooldown, never a workaround.
Why: the real browser already solves logged-in and blocked pages, so the HTTP path can stay light and honest. Keeping the two paths apart stops a prompt-injected URL from getting the user's cookies for free.
Rejected: TLS impersonation, fake crawler user agents and JS challenge solving (evasion). A stealth headless browser and copying cookies into it (heavy, security risk). Reader services such as Jina (send URLs to a third party). Scraping DuckDuckGo HTML (against its terms).

## Public repo with neutral names and a local store for personal data (2026-12-22)

Decision: the repo is public, its main branch starts from one fresh commit, and code, tests and docs use neutral examples (`work`, `personal`). Personal routing (which hosts open in which profile), the default profile and history live only in the local `tabhand.db`.
Why: the owner wanted to publish without exposing employer names, job sites or tab history.
Rejected: publishing the full history (old commits named the owner's employer and job sites). Keeping personal routes in config files in the repo.

## Form widgets: keys, guards and the value-write fallback (2026-12-24)

Decision: widget keys go out as synthetic DOM events first and as debugger keys only when the page showed no reaction, and a keyboard walk never mixes the two. Every key tabhand sends runs inside a submit guard (capture-phase submit listener that lifts itself after 10 s), and Enter goes only to the target field or the open popup. A `date` step checks the other date fields before and after, restores any it changed and fails loudly. Writing a value into a readonly date field is the last resort and the result says so.
Why: on real forms an accidental submit or a wrong field is the worst outcome, and debugger keys do not reach background tabs in Dia.
Rejected: trusted keys only (do not reach background tabs). Activating the tab for every key step (flips the user's view). Writing readonly fields first (the page's own model may not see it).
