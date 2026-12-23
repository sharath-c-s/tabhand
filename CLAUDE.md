@AGENTS.md

- Live checks use the CLI and `node scripts/smoke.mjs --profile <name>`.
- Prefer `tabhand reload-extension` over asking the user to reload the extension in the browser.
- Clean up only the tabs you opened. Do not close tabs by a broad host filter.
- `main` is public. Work on a feature branch and push only when the owner asks.
- Check every builder claim against the diff and a test run before accepting it. Builders have reported fixes and tests that did not exist.
