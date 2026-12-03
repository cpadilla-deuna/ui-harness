import { useState, type KeyboardEvent, type ReactNode } from "react";
import type { Attachment } from "../shared/types";

type Props = {
  busy: boolean;
  onSend: (text: string) => void;
  onStop: () => void;
  /** Extra buttons next to the input (element picker, record…). */
  toolbar?: ReactNode;
  attachments?: Attachment[];
  onRemoveAttachment?: (id: string) => void;
};

export function Composer({ busy, onSend, onStop, toolbar, attachments = [], onRemoveAttachment }: Props) {
  const [draft, setDraft] = useState("");
  const text = draft.trim();
  const canSend = Boolean(text) || attachments.length > 0;

  function submit() {
    if (!canSend) return;
    onSend(text);
    setDraft("");
  }

  // Enter sends; Shift+Enter inserts a line break; ignored during IME composition.
  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  }

  return (
    <div className="uih-composer-wrap">
      {(toolbar || attachments.length > 0) && (
        <div className="uih-toolbar">
          {toolbar}
          {attachments.map((a) => (
            <span key={a.id} className="uih-chip" title={a.context}>
              {a.label}
              <button onClick={() => onRemoveAttachment?.(a.id)} aria-label={`Remove ${a.label}`}>
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="uih-composer">
        <textarea
          value={draft}
          rows={1}
          placeholder="Type a message…"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={handleKeyDown}
        />
        {busy ? (
          <button className="uih-btn stop" onClick={onStop} aria-label="Stop">
            ■
          </button>
        ) : (
          <button className="uih-btn" onClick={submit} disabled={!canSend} aria-label="Send">
            ↑
          </button>
        )}
      </div>
    </div>
  );
}
