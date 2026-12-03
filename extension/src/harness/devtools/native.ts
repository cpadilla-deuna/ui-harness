// References to the native APIs captured BEFORE devtools patches them.
// The harness uses them so its own traffic/timers don't appear in what Claude sees.

const hasWindow = typeof window !== "undefined";

export const nativeFetch = (hasWindow ? window.fetch.bind(window) : fetch) as typeof fetch;

export const nativeSetTimeout: typeof setTimeout = hasWindow
  ? (window.setTimeout.bind(window) as typeof setTimeout)
  : setTimeout;

export const nativeClearTimeout = (hasWindow ? window.clearTimeout.bind(window) : clearTimeout) as (
  id?: number,
) => void;
