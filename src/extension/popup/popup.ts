import { base32Decode } from "../../shared/base32.js";
import { DEFAULT_PORT, LABEL_MAX, parsePort } from "../../shared/constants.js";

const secretEl = document.getElementById("secret") as HTMLInputElement;
const labelEl = document.getElementById("label") as HTMLInputElement;
const portEl = document.getElementById("port") as HTMLInputElement;
const statusEl = document.getElementById("status") as HTMLDivElement;

function showStatus(status: unknown): void {
  statusEl.textContent = typeof status === "string" ? status : "server not reachable";
}

const stored = await chrome.storage.local.get(["secret", "port", "label"]);
secretEl.value = typeof stored["secret"] === "string" ? stored["secret"] : "";
labelEl.value = typeof stored["label"] === "string" ? stored["label"] : "";
portEl.value = String(stored["port"] ?? DEFAULT_PORT);
showStatus((await chrome.storage.session.get("status"))["status"]);

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "session" && changes["status"]) showStatus(changes["status"].newValue);
});

const grantStateEl = document.getElementById("grant-state") as HTMLDivElement;

async function showGrant(): Promise<void> {
  const pages = await chrome.permissions.contains({ origins: ["<all_urls>"] });
  grantStateEl.textContent = `page access: ${pages ? "granted" : "not granted"}`;
}
await showGrant();

document.getElementById("grant")!.addEventListener("click", () => {
  // request() needs the click's user gesture, so it must run before any await
  chrome.permissions
    .request({ origins: ["<all_urls>"] })
    .then(showGrant, (e: unknown) => {
      grantStateEl.textContent = e instanceof Error ? e.message : String(e);
    });
});

document.getElementById("save")!.addEventListener("click", async () => {
  const port = parsePort(portEl.value.trim());
  if (port === null) {
    statusEl.textContent = "invalid port: use a whole number from 1 to 65535";
    return;
  }
  const secret = secretEl.value.trim();
  let valid = false;
  try {
    valid = base32Decode(secret).length === 20;
  } catch {
    // invalid characters
  }
  if (!valid) {
    statusEl.textContent = "invalid pairing code: paste the output of `tabhand pair-code`";
    return;
  }
  // savedAt makes re-saving identical values fire onChanged, which clears a terminal pairing failure
  await chrome.storage.local.set({ secret, port, label: labelEl.value.trim().slice(0, LABEL_MAX), savedAt: Date.now() });
});
