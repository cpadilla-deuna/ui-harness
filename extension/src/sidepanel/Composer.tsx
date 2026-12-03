import { useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { MAX_MESSAGE_IMAGES, type Attachment, type BrowserImage } from "../shared/types";
import { errorMessage } from "../shared/errors";
import { imageFiles, imageSrc, toBrowserImage } from "./images";

type Props = {
  busy: boolean;
  onSend: (text: string, images: BrowserImage[]) => void;
  onStop: () => void;
  /** Extra buttons next to the input (element picker, record…). */
  toolbar?: ReactNode;
  attachments?: Attachment[];
  onRemoveAttachment?: (id: string) => void;
};

export function Composer({ busy, onSend, onStop, toolbar, attachments = [], onRemoveAttachment }: Props) {
  const [draft, setDraft] = useState("");
  const [images, setImages] = useState<BrowserImage[]>([]);
  const [imageError, setImageError] = useState<string>();
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const text = draft.trim();
  const canSend = Boolean(text) || attachments.length > 0 || images.length > 0;

  function submit() {
    if (!canSend) return;
    onSend(text, images);
    setDraft("");
    setImages([]);
    setImageError(undefined);
  }

  async function addFiles(files: File[]) {
    if (files.length === 0) return;
    setImageError(undefined);
    const room = MAX_MESSAGE_IMAGES - images.length;
    if (files.length > room) setImageError(`Max ${MAX_MESSAGE_IMAGES} images per message`);
    const results = await Promise.allSettled(files.slice(0, Math.max(room, 0)).map(toBrowserImage));
    const ok = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    const failed = results.find((r) => r.status === "rejected");
    if (failed) setImageError(errorMessage(failed.reason));
    setImages((xs) => [...xs, ...ok].slice(0, MAX_MESSAGE_IMAGES));
  }

  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files = imageFiles(e.clipboardData.files);
    if (files.length === 0) return; // plain text paste
    e.preventDefault();
    void addFiles(files);
  }

  function handleDrop(e: DragEvent) {
    e.preventDefault();
    setDragging(false);
    void addFiles(imageFiles(e.dataTransfer.files));
  }

  // Enter sends; Shift+Enter inserts a line break; ignored during IME composition.
  function handleKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  }

  return (
    <div
      className={`uih-composer-wrap${dragging ? " dragging" : ""}`}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={handleDrop}
    >
      {images.length > 0 && (
        <div className="uih-thumbs">
          {images.map((image, i) => (
            <span key={i} className="uih-thumb">
              <img src={imageSrc(image)} alt={`Attached image ${i + 1}`} />
              <button
                onClick={() => setImages((xs) => xs.filter((_, j) => j !== i))}
                aria-label={`Remove image ${i + 1}`}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      {imageError && <p className="uih-msg error">{imageError}</p>}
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
        <input
          ref={fileInput}
          type="file"
          accept="image/*"
          multiple
          hidden
          onChange={(e) => {
            void addFiles(imageFiles(e.target.files));
            e.target.value = ""; // allows picking the same file again
          }}
        />
        <button
          className="uih-icon"
          onClick={() => fileInput.current?.click()}
          disabled={images.length >= MAX_MESSAGE_IMAGES}
          aria-label="Attach image"
          title="Attach image (or paste / drop one)"
        >
          📎
        </button>
        <textarea
          value={draft}
          rows={1}
          placeholder="Type a message…"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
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
