// Panel lateral: el mismo chat del harness embebido, pero las herramientas se
// run on the tab (all its frames) through the service worker.

import { useCallback, useRef, useState } from "react";
import { Composer, type ComposerHandle } from "./Composer";
import { HistoryPane } from "./HistoryPane";
import { MessageList } from "./MessageList";
import { ModelPicker } from "./ModelPicker";
import type { BrowserOutput } from "../shared/types";
import { useClaudeSession, type BrowserExecutor } from "./useClaudeSession";
import { errorMessage } from "../shared/errors";
import { isCaptureDenied, requestCapturePermission } from "./capturePermission";
import { saveSettings, type Settings } from "../shared/settings";
import { SettingsPane } from "./Settings";
import { ask } from "./transport";
import { usePanelTools } from "./usePanelTools";
import { useTarget, type Target } from "./useTarget";

export function Panel({ initialSettings }: { initialSettings: Settings }) {
  const [settings, setSettings] = useState(initialSettings);
  const [showSettings, setShowSettings] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const { target, pin } = useTarget();

  // The executor lives as long as the session: it reads the current tab when called.
  const targetRef = useRef<Target | null>(target);
  targetRef.current = target;

  // Set when Chrome refused a screenshot: the panel offers the permission in the chat.
  const [captureDenied, setCaptureDenied] = useState(false);

  const execute = useCallback<BrowserExecutor>((tool, args) => {
    const tabId = targetRef.current?.tabId;
    if (tabId === undefined)
      return Promise.reject(new Error("No tab selected in the panel."));
    return ask<BrowserOutput>({ type: "tool", tabId, tool, args }).catch((err: unknown) => {
      if (isCaptureDenied(errorMessage(err))) setCaptureDenied(true);
      throw err;
    });
  }, []);

  async function allowCapture() {
    if (await requestCapturePermission().catch(() => false)) setCaptureDenied(false);
  }

  const chat = useClaudeSession({
    baseUrl: settings.serverUrl,
    cwd: settings.cwd || undefined,
    client: "extension",
    model: settings.model || undefined,
    // Persisted: the panel is reopened often and the choice must survive.
    onModelChange: (model) => void saveSettings({ model: model ?? "" }).then(setSettings),
    execute,
  });
  const composer = useRef<ComposerHandle>(null);
  const tools = usePanelTools(target?.tabId, (item) => composer.current?.attach(item));

  return (
    <section className="uih-panel uih-panel-side" aria-label="Chat con Claude">
      <header className="uih-header">
        <span className={`uih-dot ${chat.busy ? "busy" : ""}`} />
        <div className="uih-header-text">
          <strong>Claude</strong>
          <small>{chat.model ?? "no session"}</small>
        </div>
        <ModelPicker
          models={chat.models}
          value={chat.selectedModel}
          running={chat.model}
          error={chat.modelsError}
          onOpen={() => void chat.loadModels()}
          onChange={(value) => void chat.setModel(value)}
        />
        <button
          className="uih-icon"
          onClick={chat.reset}
          disabled={chat.items.length === 0 && !chat.busy}
          aria-label="New session"
          title="New session"
        >
          +
        </button>
        <button
          className="uih-icon"
          onClick={() => setShowHistory((v) => !v)}
          aria-label="Past sessions"
          aria-pressed={showHistory}
          title="Past sessions"
        >
          ⟲
        </button>
        <button
          className="uih-icon"
          onClick={() => setShowSettings((v) => !v)}
          aria-label="Settings"
          aria-pressed={showSettings}
        >
          ⚙
        </button>
      </header>

      <div className="uih-target">
        <span title={target?.url}>{target ? target.title || target.url : "No tab"}</span>
        <button className="uih-tool-btn" onClick={() => void pin()}>
          Use current tab
        </button>
      </div>

      {showHistory && (
        <HistoryPane
          load={chat.history}
          onPick={chat.resume}
          onDone={() => setShowHistory(false)}
        />
      )}

      {showSettings && (
        <SettingsPane settings={settings} target={target} onChange={setSettings} />
      )}

      <MessageList items={chat.items} busy={chat.busy} />

      {captureDenied && (
        <div className="uih-notice" role="alert">
          <span>
            Chrome blocked the screenshot: the extension has no access to this tab. Allow it once
            (revocable in ⚙) and ask again.
          </span>
          <button className="uih-tool-btn" onClick={() => void allowCapture()}>
            Allow screenshots
          </button>
        </div>
      )}

      {tools.error && <p className="uih-msg error">{tools.error}</p>}

      <Composer
        ref={composer}
        busy={chat.busy}
        onSend={(text, images, display) =>
          chat.send(
            text || (images.length ? "See the attached image(s)." : "What do you see on this tab?"),
            images,
            display || undefined,
          )
        }
        onStop={chat.interrupt}
        toolbar={
          <>
            <button
              className="uih-tool-btn"
              onClick={() => void tools.pick()}
              disabled={tools.picking || !target}
              title="Select an element on the tab to attach it (Esc cancels)"
            >
              ◎ {tools.picking ? "Selecting…" : "Element"}
            </button>
            <button
              className="uih-tool-btn"
              onClick={() => void tools.toggleRecording()}
              aria-pressed={tools.recording !== null}
              disabled={!target}
              title="Records requests, logs, storage, renders and DOM while you interact"
            >
              <span className="uih-rec-dot" /> {tools.recording ? "Stop" : "Record"}
            </button>
          </>
        }
      />
    </section>
  );
}
