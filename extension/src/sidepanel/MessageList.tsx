import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useEffect, useRef } from "react";
import { imageSrc } from "./images";
import { BROWSER_TOOL_PREFIX, type ChatItem, type ToolInput } from "../shared/types";

type Props = { items: ChatItem[]; busy: boolean };

export function MessageList({ items, busy }: Props) {
  const ref = useRef<HTMLDivElement>(null);

  // Follow the end of the conversation when messages or the indicator arrive.
  useEffect(() => {
    const el = ref.current;
    el?.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [items.length, busy]);

  return (
    <div className="uih-messages" ref={ref}>
      {items.length === 0 && <p className="uih-empty">How can I help?</p>}
      {/* The list only grows (append-only): the index is a stable key. */}
      {items.map((item, i) =>
        item.kind === "tool" ? (
          <ToolCall key={i} name={item.name} input={item.input} />
        ) : (
          <div key={i} className={`uih-msg ${item.kind}${item.kind === "assistant" ? " uih-md" : ""}`}>
            {item.kind === "assistant" ? (
              <Markdown remarkPlugins={[remarkGfm]}>{item.text}</Markdown>
            ) : (
              <>
                {item.kind === "user" && item.images && item.images.length > 0 && (
                  <div className="uih-msg-images">
                    {item.images.map((image, j) => (
                      <img key={j} src={imageSrc(image)} alt={`Attached image ${j + 1}`} />
                    ))}
                  </div>
                )}
                {item.kind === "user" ? <WithChips text={item.text} /> : item.text}
              </>
            )}
          </div>
        ),
      )}
      {busy && <TypingIndicator />}
    </div>
  );
}

function ToolCall({ name, input }: { name: string; input: ToolInput }) {
  return (
    <details className="uih-tool">
      <summary>
        <b>{name.replace(BROWSER_TOOL_PREFIX, "")}</b> {toolPreview(input)}
      </summary>
      <pre>{JSON.stringify(input, null, 2)}</pre>
    </details>
  );
}

function TypingIndicator() {
  return (
    <div className="uih-typing" aria-label="Claude is typing">
      <span />
      <span />
      <span />
    </div>
  );
}

/** First argument of the tool (e.g. the command or path). */
function toolPreview(input: ToolInput): string {
  const first = Object.values(input)[0];
  return first == null ? "" : String(first);
}

/** User text with `\uE000label\uE001` markers (picked elements) drawn as chips. */
function WithChips({ text }: { text: string }) {
  return (
    <>
      {text.split(/\uE000(.*?)\uE001/).map((part, i) =>
        i % 2 ? (
          <span key={i} className="uih-chip-inline" title={part}>
            ◎ {part}
          </span>
        ) : (
          part
        ),
      )}
    </>
  );
}
