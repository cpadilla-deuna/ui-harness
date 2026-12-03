// Panel settings: session server (discovered on ports 11000+), Claude's cwd,
// extra redaction and the sites (outside localhost) where the harness is injected.

import { useEffect, useState } from "react";
import { errorMessage } from "../shared/errors";
import type { AboutInfo } from "../shared/types";
import { saveSettings, type Settings } from "../shared/settings";
import { UPDATE_COMMANDS, checkForUpdate, type UpdateInfo } from "../shared/update";
import {
  hasCapturePermission,
  requestCapturePermission,
  revokeCapturePermission,
} from "./capturePermission";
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
  const [captureAll, setCaptureAll] = useState(false);
  const [checking, setChecking] = useState(false);
  const [update, setUpdate] = useState<UpdateInfo | null>(null);

  useEffect(() => {
    void hasCapturePermission().then(setCaptureAll);
  }, []);

  async function toggleCapture() {
    setNote(null);
    try {
      const ok = captureAll ? await revokeCapturePermission() : await requestCapturePermission();
      setCaptureAll(ok);
      if (!captureAll && !ok) setNote("Permission denied.");
    } catch (err) {
      setNote(errorMessage(err));
    }
  }

  async function checkUpdates() {
    setNote(null);
    setChecking(true);
    try {
      setUpdate(await checkForUpdate());
    } catch (err) {
      setUpdate(null);
      setNote(errorMessage(err));
    } finally {
      setChecking(false);
    }
  }

  const updateSettings = async (patch: Partial<Settings>) => onChange(await saveSettings(patch));

  // Picking an instance also clears the cwd: the repo is the one it reports.
  async function selectServer(info: AboutInfo) {
    await updateSettings({ serverUrl: info.url, cwd: "" });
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
          onChange={(e) => void updateSettings({ serverUrl: e.target.value.trim() })}
          placeholder="http://127.0.0.1:11000"
        />
      </label>
      <label>
        Repo directory (Claude's cwd)
        <input
          value={settings.cwd}
          onChange={(e) => void updateSettings({ cwd: e.target.value })}
          placeholder="(the server's)"
        />
      </label>
      <label>
        Extra keys to redact (comma-separated)
        <input
          value={settings.redactKeys}
          onChange={(e) => void updateSettings({ redactKeys: e.target.value })}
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

      <div className="uih-settings-origins">
        <span>Screenshots</span>
        <small>
          Chrome only lets the extension capture a tab with access to all sites, or right after you
          click its icon on that tab.
        </small>
        <button
          className="uih-tool-btn"
          aria-pressed={captureAll}
          onClick={() => void toggleCapture()}
        >
          {captureAll ? "Revoke screenshot access (all sites)" : "Allow screenshots (all sites)"}
        </button>
      </div>

      <div className="uih-settings-origins">
        <span>Version {chrome.runtime.getManifest().version}</span>
        <button className="uih-tool-btn" disabled={checking} onClick={() => void checkUpdates()}>
          {checking ? "Checking…" : "Check for updates"}
        </button>
        {update && !update.updateAvailable && <small>Up to date ({update.current}).</small>}
        {update?.updateAvailable && (
          <>
            <small>
              New version {update.latest} available. In a terminal, then reload the extension in
              chrome://extensions and restart the server:
            </small>
            <code className="uih-update-cmd">
              {UPDATE_COMMANDS.map((c) => c.replace("{version}", update.latest)).join("\n")}
            </code>
          </>
        )}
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
