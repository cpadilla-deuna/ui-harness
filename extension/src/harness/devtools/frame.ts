// Identity of the current document within the tab.
//
// All ids Claude sees (refs `e4`, requests `r12`, logs `l3`, traces
// `t1`) are generated per document. With the Chrome extension there is one harness per
// frame, so iframe ids carry their own prefix (`fa7ke4`) to
// stay unique within the tab and let the router know which frame to send the call to.
// In the main frame the prefix is "" (short ids, same as before).

function inIframe(): boolean {
  if (typeof window === "undefined") return false;
  try {
    // `window.top` is missing in test environments with a simulated DOM: there are no frames there.
    return window.top !== undefined && window.top !== window.self;
  } catch {
    // Access blocked by origin: only happens inside an iframe.
    return true;
  }
}

/** "" in the main frame; `f` + 3 characters in an iframe. */
export const FRAME_PREFIX = inIframe()
  ? `f${Math.random().toString(36).slice(2, 5).padEnd(3, "0")}`
  : "";

/** Frame prefix of an id/ref (`fa7ke12` → `fa7k`, `e12` → ""). */
export function framePrefixOf(id: string): string {
  return /^f[0-9a-z]{3}(?=[a-z])/.exec(id)?.[0] ?? "";
}
