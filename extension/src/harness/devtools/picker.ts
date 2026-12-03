// Element picker: the dev points at an element on the page and it is attached
// to the message with its ref, selector, React component and JSX location.

import { ensureRef, ROOT_ATTR } from "../browser/snapshot";
import { componentChain, fiberOf, jsxLocation, nearestComponent } from "./react";
import { clip, cssPath, describeNode, oneLine } from "./serialize";
import { formatFrame } from "./stack";

export type PickedElement = {
  ref: string;
  /** Short text for the composer chip. */
  label: string;
  /** Context added to the message for Claude. */
  context: string;
};

const BLOCKED = ["pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick"] as const;

/** Enables selection mode. Resolves with the element, or null if cancelled (Escape). */
export function pickElement(): Promise<PickedElement | null> {
  return new Promise((resolve) => {
    const overlay = createOverlay();
    let current: HTMLElement | null = null;

    const targetAt = (x: number, y: number): HTMLElement | null => {
      const el = document.elementsFromPoint(x, y).find((e) => !e.closest(`[${ROOT_ATTR}]`));
      return el instanceof HTMLElement ? el : null;
    };

    const onMove = (e: MouseEvent) => {
      const next = targetAt(e.clientX, e.clientY);
      // No need to recompute box, fiber or label if the element hasn't changed.
      if (next === current) return;
      current = next;
      highlight(overlay, current);
    };

    const block = (e: Event) => {
      const target = e.target;
      if (target instanceof Element && target.closest(`[${ROOT_ATTR}]`)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.type === "click" && current) finish(current);
    };

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      finish(null);
    };

    const finish = (el: HTMLElement | null) => {
      document.removeEventListener("mousemove", onMove, true);
      document.removeEventListener("keydown", onKey, true);
      for (const type of BLOCKED) document.removeEventListener(type, block, true);
      overlay.box.remove();
      overlay.tip.remove();
      document.documentElement.style.cursor = "";
      if (!el) return resolve(null);
      void describePicked(el).then(resolve, () => resolve(null));
    };

    document.addEventListener("mousemove", onMove, true);
    document.addEventListener("keydown", onKey, true);
    for (const type of BLOCKED) document.addEventListener(type, block, true);
    document.documentElement.style.cursor = "crosshair";
  });
}

function createOverlay() {
  const box = document.createElement("div");
  box.className = "uih-pick-box";
  box.setAttribute(ROOT_ATTR, "");
  const tip = document.createElement("div");
  tip.className = "uih-pick-tip";
  tip.setAttribute(ROOT_ATTR, "");
  document.body.append(box, tip);
  return { box, tip };
}

function highlight({ box, tip }: { box: HTMLElement; tip: HTMLElement }, el: HTMLElement | null): void {
  if (!el) {
    box.style.display = tip.style.display = "none";
    return;
  }
  const r = el.getBoundingClientRect();
  Object.assign(box.style, { display: "block", left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
  const component = nearestComponent(fiberOf(el));
  tip.textContent = `${describeNode(el)}${component ? ` · ${componentChain(component, 1)[0]}` : ""} · ${Math.round(r.width)}×${Math.round(r.height)}`;
  Object.assign(tip.style, { display: "block", left: `${Math.max(4, r.left)}px`, top: `${r.top > 28 ? r.top - 26 : r.bottom + 4}px` });
}

async function describePicked(el: HTMLElement): Promise<PickedElement> {
  const ref = ensureRef(el);
  const text = oneLine(el.innerText ?? "", 60);
  const fiber = fiberOf(el);
  const chain = componentChain(fiber, 3);
  const jsx = fiber ? await jsxLocation(fiber) : null;
  const parts = [
    `ref=${ref}`,
    `${describeNode(el)}${text ? ` "${text}"` : ""}`,
    `selector ${cssPath(el)}`,
    chain.length ? `component ${chain.join(" ← ")}` : "",
    jsx ? `JSX ${formatFrame(jsx)}` : "",
  ].filter(Boolean);
  return {
    ref,
    label: shortLabel(el, text, chain[0]),
    context: `[selected element: ${parts.join(" · ")}]`,
  };
}

/** Short chip name: "<section> Datos de envío…", or "<button> SubmitButton" without text. */
function shortLabel(el: HTMLElement, text: string, component?: string): string {
  const tag = `<${el.tagName.toLowerCase()}>`;
  if (text) return `${tag} ${text.length > 20 ? `${text.slice(0, 20).trimEnd()}…` : text}`;
  return component ? `${tag} ${component}` : tag;
}
