// Extra origins to inject the harness into. The manifest only covers localhost;
// any other site (staging) is enabled by hand from the panel, by requesting its
// optional permission and registering the content scripts on the fly.

import { loadSettings, saveSettings } from "../shared/settings";

const MAIN_ID = "uih-main-extra";
const BRIDGE_ID = "uih-bridge-extra";

/** Registers the content scripts on the origins that already have permission. */
export async function syncOrigins(origins?: string[]): Promise<string[]> {
  const list = origins ?? (await loadSettings()).origins;
  if (origins) await saveSettings({ origins });

  const granted = (await chrome.permissions.getAll()).origins ?? [];
  const matches = list.filter((origin) => granted.includes(origin) || granted.includes("<all_urls>"));

  // unregister fails if nothing was registered: this is not an error.
  await chrome.scripting.unregisterContentScripts({ ids: [MAIN_ID, BRIDGE_ID] }).catch(() => {});
  if (matches.length === 0) return [];

  await chrome.scripting.registerContentScripts([
    {
      id: MAIN_ID,
      matches,
      js: ["content-main.js"],
      runAt: "document_start",
      allFrames: true,
      matchOriginAsFallback: true,
      world: "MAIN",
      persistAcrossSessions: true,
    },
    {
      id: BRIDGE_ID,
      matches,
      js: ["content-bridge.js"],
      css: ["page.css"],
      runAt: "document_start",
      allFrames: true,
      matchOriginAsFallback: true,
      persistAcrossSessions: true,
    },
  ]);
  return matches;
}
