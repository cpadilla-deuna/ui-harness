// Element picker and trace recording from the panel: the same as the embedded
// harness toolbar, but executed on the tab via the service worker.

import { useState } from "react";
import { errorMessage } from "../shared/errors";
import type { Attachment } from "../shared/types";
import type { PickValue, TraceValue } from "../shared/protocol";
import { ask } from "./transport";

export function usePanelTools(tabId?: number) {
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [picking, setPicking] = useState(false);
  const [recording, setRecording] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const attach = (item: Attachment) =>
    setAttachments((xs) => [...xs.filter((x) => x.id !== item.id), item]);

  async function pick() {
    if (!tabId) return;
    setPicking(true);
    setError(null);
    try {
      const picked = await ask<PickValue>({ type: "pick", tabId });
      if (picked) attach({ id: `el:${picked.ref}`, label: picked.label, context: picked.context });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPicking(false);
    }
  }

  async function toggleRecording() {
    if (!tabId) return;
    setError(null);
    try {
      if (!recording) {
        const trace = await ask<TraceValue>({ type: "trace-start", tabId });
        setRecording(trace.id);
        return;
      }
      const trace = await ask<TraceValue>({ type: "trace-stop", tabId, id: recording });
      setRecording(null);
      attach({
        id: `trace:${trace.id}`,
        label: `trace ${trace.id} (${trace.events} events)`,
        context: `[trace ${trace.id} recorded by the user while interacting (${trace.events} events). Read it with trace_get {id: "${trace.id}"}]`,
      });
    } catch (err) {
      setRecording(null);
      setError(errorMessage(err));
    }
  }

  /** Final message text with the attachments; consumes them. */
  function compose(text: string): string {
    const context = attachments.map((a) => a.context);
    setAttachments([]);
    return [text, ...context].filter(Boolean).join("\n\n");
  }

  return {
    attachments,
    removeAttachment: (id: string) => setAttachments((xs) => xs.filter((x) => x.id !== id)),
    picking,
    pick,
    recording,
    toggleRecording,
    compose,
    error,
  };
}
