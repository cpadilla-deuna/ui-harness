// Panel settings: session server (discovered on ports 11000+), Claude's cwd,
// extra redaction and the sites (outside localhost) where the harness is injected.

import { useState } from "react";
import { errorMessage } from "../shared/errors";
import type { AboutInfo } from "../shared/types";
import { saveSettings, type Settings } from "../shared/settings";
import { ServerPicker } from "./ServerPicker";
import { ask } from "./transport";
import type { Target } from "./useTarget";

type Props = {
  settings: Settings;
  target: Target | null;
  onChange: (settings: Settings) => void;
};

export function SettingsPane({ settings, target, onChange }: Props) {
  const [note, setNote] = useState<string | null>(null);

  const update = async (patch: Partial<Settings>) => onChange(await saveSettings(patch));

  // Picking an instance also clears the cwd: the repo is the one it reports.
  async function selectServer(info: AboutInfo) {
    await update({ serverUrl: info.url, cwd: "" });
    setNote(`Server: ${info.cwd}`);
  }

  async function allowCurrentSite() {
    setNote(null);
    const origin = originPattern(target?.url);
    if (!origin) return setNote("The current tab has no http(s) origin.");
    try {
      const granted = await chrome.permissions.request({ origins: [origin] });
      if (!granted) return setNote("Permission denied.");
      const origins = [...new Set([...settings.origins, origin])];
      await ask({ type: "origins", origins });
      onChange({ ...settings, origins });
      setNote("Done: reload the tab so the harness is injected.");
    } catch (err) {
      setNote(errorMessage(err));
    }
  }

  async function removeOrigin(origin: string) {
    const origins = settings.origins.filter((o) => o !== origin);
    await chrome.permissions.remove({ origins: [origin] }).catch(() => false);
    await ask({ type: "origins", origins });
    onChange({ ...settings, origins });
  }

  return (
    <div className="uih-settings">
      <ServerPicker serverUrl={settings.serverUrl} onSelect={(info) => void selectServer(info)} />

      <label>
        Session server
        <input
          value={settings.serverUrl}
          onChange={(e) => void update({ serverUrl: e.target.value.trim() })}
          placeholder="http://127.0.0.1:11000"
        />
      </label>
      <label>
        Repo directory (Claude's cwd)
        <input
          value={settings.cwd}
          onChange={(e) => void update({ cwd: e.target.value })}
          placeholder="(the server's)"
        />
      </label>
      <label>
        Extra keys to redact (comma-separated)
        <input
          value={settings.redactKeys}
          onChange={(e) => void update({ redactKeys: e.target.value })}
          placeholder="merchantId, accountNumber"
        />
      </label>

      <div className="uih-settings-origins">
        <span>Enabled sites (in addition to localhost)</span>
        {settings.origins.length === 0 && <small>None.</small>}
        {settings.origins.map((origin) => (
          <span key={origin} className="uih-chip">
            {origin}
            <button onClick={() => void removeOrigin(origin)} aria-label={`Remove ${origin}`}>
              ×
            </button>
          </span>
        ))}
        <button className="uih-tool-btn" onClick={() => void allowCurrentSite()}>
          + Enable this site
        </button>
      </div>

      {note && <small className="uih-settings-note">{note}</small>}
      <small className="uih-settings-note">
        For development or staging only: the harness instruments each enabled page and sends what
        it captures (redacted) to Claude.
      </small>
    </div>
  );
}

function originPattern(url?: string): string | null {
  if (!url) return null;
  try {
    const { protocol, origin } = new URL(url);
    return protocol === "http:" || protocol === "https:" ? `${origin}/*` : null;
  } catch {
    return null;
  }
}
