// Update check for installs from GitHub: compares the manifest version with the
// highest `vX.Y.Z` tag of the public repo. Nothing is downloaded or installed.

const REPO = "cpadilla-deuna/ui-harness";

export type UpdateInfo = {
  current: string;
  latest: string;
  updateAvailable: boolean;
};

export const UPDATE_COMMANDS = [
  `bun add -g github:${REPO}#v{version}`,
  "ui-harness install-extension",
];

function parse(v: string): number[] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** >0 when a is newer than b. */
export function compareVersions(a: string, b: string): number {
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i]! - pb[i]!;
  return 0;
}

export async function checkForUpdate(): Promise<UpdateInfo> {
  const current = chrome.runtime.getManifest().version;
  const res = await fetch(`https://api.github.com/repos/${REPO}/tags?per_page=100`, {
    headers: { Accept: "application/vnd.github+json" },
  });
  if (res.status === 403 || res.status === 429) throw new Error("GitHub rate limit; try again later.");
  if (!res.ok) throw new Error(`GitHub answered ${res.status}.`);
  const tags = ((await res.json()) as { name: string }[]).map((t) => t.name).filter((n) => parse(n));
  if (tags.length === 0) throw new Error("No release tags found.");
  const latest = tags.reduce((a, b) => (compareVersions(b, a) > 0 ? b : a)).replace(/^v/, "");
  return { current, latest, updateAvailable: compareVersions(latest, current) > 0 };
}
