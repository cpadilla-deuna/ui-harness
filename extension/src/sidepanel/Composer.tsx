import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { MAX_MESSAGE_IMAGES, type Attachment, type BrowserImage } from "../shared/types";
import { errorMessage } from "../shared/errors";
import { imageFiles, imageSrc, toBrowserImage } from "./images";

type Props = {
  busy: boolean;
  /** `text` is what Claude receives (tokens expanded); `display` is what the chat shows. */
  onSend: (text: string, images: BrowserImage[], display: string) => void;
  onStop: () => void;
  /** Extra buttons next to the input (element picker, record…). */
  toolbar?: ReactNode;
};

export type ComposerHandle = {
  /** Inserts the attachment as a short token at the cursor of the draft. */
  attach: (item: Attachment) => void;
};

export const Composer = forwardRef<ComposerHandle, Props>(function Composer(
  { busy, onSend, onStop, toolbar },
  handle,
) {
  const [hasContent, setHasContent] = useState(false);
  const editor = useRef<HTMLDivElement>(null);
  // Last caret position inside the editor (the selection is lost when the picker takes focus).
  const savedRange = useRef<Range | null>(null);
  const [images, setImages] = useState<BrowserImage[]>([]);
  const [imageError, setImageError] = useState<string>();
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const canSend = hasContent || images.length > 0;

  useEffect(() => {
    const save = () => {
      const sel = document.getSelection();
      const el = editor.current;
      if (el && sel?.rangeCount && el.contains(sel.anchorNode)) savedRange.current = sel.getRangeAt(0).cloneRange();
    };
    document.addEventListener("selectionchange", save);
    return () => document.removeEventListener("selectionchange", save);
  }, []);

  function syncContent() {
    const el = editor.current;
    if (!el) return;
    const has = Boolean(serialize(el).text.trim());
    // A caret cannot sit next to a non-editable chip unless a text node touches it.
    for (const chip of Array.from(el.querySelectorAll("[data-context]"))) {
      if (chip.previousSibling?.nodeType !== Node.TEXT_NODE) chip.before(document.createTextNode("\u200b"));
      if (chip.nextSibling?.nodeType !== Node.TEXT_NODE) chip.after(document.createTextNode("\u200b"));
    }
    // Browsers leave a stray <br> behind: clear it so the placeholder shows.
    if (!has && !el.querySelector("[data-context]")) el.innerHTML = "";
    setHasContent(has);
  }

  useImperativeHandle(handle, () => ({
    attach(item) {
      const el = editor.current;
      if (!el) return;
      const chip = document.createElement("span");
      chip.className = "uih-chip-inline";
      chip.contentEditable = "false";
      chip.dataset.context = item.context;
      chip.dataset.label = item.label;
      chip.title = item.label;
      chip.textContent = `◎ ${item.label}`;
      el.focus();
      const sel = document.getSelection()!;
      const range = savedRange.current ?? (() => {
        const r = document.createRange();
        r.selectNodeContents(el);
        r.collapse(false);
        return r;
      })();
      range.deleteContents();
      const space = document.createTextNode("\u00a0");
      range.insertNode(space);
      range.insertNode(chip);
      range.setStartAfter(space);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
      savedRange.current = range.cloneRange();
      syncContent();
    },
  }));

  function submit() {
    const el = editor.current;
    if (!canSend || !el) return;
    const { text, display } = serialize(el);
    onSend(text.trim(), images, display.trim());
    el.innerHTML = "";
    setHasContent(false);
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

  function handlePaste(e: ClipboardEvent<HTMLDivElement>) {
    const files = imageFiles(e.clipboardData.files);
    e.preventDefault();
    if (files.length > 0) return void addFiles(files);
    // Plain text only: no foreign markup inside the editor.
    document.execCommand("insertText", false, e.clipboardData.getData("text/plain"));
  }

  function handleDrop(e: DragEvent) {
    e.preventDefault();
    setDragging(false);
    void addFiles(imageFiles(e.dataTransfer.files));
  }

  // Enter sends; Shift+Enter inserts a line break; ignored during IME composition.
  function handleKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    e.preventDefault();
    if (e.shiftKey) document.execCommand("insertLineBreak");
    else submit();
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
      {toolbar && <div className="uih-toolbar">{toolbar}</div>}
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
        <div
          ref={editor}
          className="uih-editor"
          contentEditable
          role="textbox"
          aria-multiline="true"
          data-placeholder="Type a message…"
          onInput={syncContent}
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
});

const CHIP_OPEN = "\uE000";
const CHIP_CLOSE = "\uE001";

/** Draft → `text` for Claude (chips expanded inline) and `display` for the chat (chips kept short). */
function serialize(root: HTMLElement): { text: string; display: string } {
  let text = "";
  let display = "";
  const walk = (node: Node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child instanceof HTMLElement && child.dataset.context !== undefined) {
        text += `[${child.dataset.context}]`;
        display += `${CHIP_OPEN}${child.dataset.label}${CHIP_CLOSE}`;
      } else if (child instanceof HTMLBRElement) {
        text += "\n";
        display += "\n";
      } else if (child.nodeType === Node.TEXT_NODE) {
        const t = (child.textContent ?? "").replace(/\u200b/g, "").replace(/\u00a0/g, " ");
        text += t;
        display += t;
      } else {
        if (child instanceof HTMLDivElement && text && !text.endsWith("\n")) {
          text += "\n";
          display += "\n";
        }
        walk(child);
      }
    }
  };
  walk(root);
  return { text, display };
}
