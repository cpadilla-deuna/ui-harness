// Tab that Claude operates on. It is pinned when the panel opens (it does not
// move on its own when switching tabs) and can be re-pinned to the active tab.

import { useCallback, useEffect, useState } from "react";

export type Target = { tabId: number; title: string; url: string };

export function useTarget() {
  const [target, setTarget] = useState<Target | null>(null);

  const pin = useCallback(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    setTarget(toTarget(tab));
  }, []);

  useEffect(() => {
    void pin();
  }, [pin]);

  const tabId = target?.tabId;
  useEffect(() => {
    if (tabId === undefined) return;
    const onUpdated = (id: number, _info: chrome.tabs.OnUpdatedInfo, tab: chrome.tabs.Tab) => {
      if (id === tabId) setTarget(toTarget(tab));
    };
    const onRemoved = (id: number) => {
      if (id === tabId) setTarget(null);
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    return () => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
    };
  }, [tabId]);

  return { target, pin };
}

function toTarget(tab?: chrome.tabs.Tab): Target | null {
  return tab?.id === undefined ? null : { tabId: tab.id, title: tab.title ?? "", url: tab.url ?? "" };
}
