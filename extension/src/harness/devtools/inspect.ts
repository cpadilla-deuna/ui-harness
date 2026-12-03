// Element inspector: box model, key computed styles, visibility/clickability
// diagnostics and, if React is present, component, props and hooks.

import { findByRef, ROOT_ATTR } from "../browser/snapshot";
import {
  componentChain,
  fiberOf,
  handlersFor,
  hooksOf,
  jsxLocation,
  nearestComponent,
  propsOf,
} from "./react";
import { REDACTED, redactDeep } from "./redact";
import { clip, cssPath, describeNode, limitOutput, oneLine } from "./serialize";
import { formatFrame } from "./stack";

const STYLE_PROPS = [
  "display",
  "position",
  "top",
  "left",
  "z-index",
  "visibility",
  "opacity",
  "overflow",
  "pointer-events",
  "cursor",
  "width",
  "height",
  "min-height",
  "max-width",
  "margin",
  "padding",
  "border",
  "box-sizing",
  "flex-direction",
  "flex-wrap",
  "justify-content",
  "align-items",
  "gap",
  "grid-template-columns",
  "color",
  "background-color",
  "font-family",
  "font-size",
  "font-weight",
  "line-height",
  "text-overflow",
  "white-space",
  "transform",
  "transition",
];

/** Default values that carry no information. */
const BORING = new Set(["none", "normal", "auto", "0px", "visible", "static", "rgba(0, 0, 0, 0)", "0s", "nowrap normal"]);

const EVENT_PROPS = ["onClick", "onMouseDown", "onPointerDown", "onChange", "onInput", "onSubmit", "onKeyDown", "onBlur", "onFocus"];

interface InspectParams {
  ref: string;
  includeReact?: boolean;
}

export async function inspectElement({ ref, includeReact = true }: InspectParams): Promise<string> {
  const el = findByRef(ref);
  const out = [
    `${ref} ${describeNode(el)}${el.textContent?.trim() ? ` "${oneLine(el.textContent, 80)}"` : ""}`,
    `Selector: ${cssPath(el)}`,
    ...attributes(el),
    "",
    ...box(el),
    "",
    ...visibility(el),
    "",
    "Computed styles (without default values):",
    ...styles(el),
  ];
  if (includeReact) out.push("", ...(await reactInfo(el)));
  return limitOutput(out.join("\n"));
}

function attributes(el: HTMLElement): string[] {
  const attrs = [...el.attributes]
    .filter((a) => !a.name.startsWith("data-uih"))
    .map((a) => {
      const value = el instanceof HTMLInputElement && el.type === "password" && a.name === "value" ? REDACTED : a.value;
      return `${a.name}="${clip(value, 120)}"`;
    });
  return attrs.length ? [`Attributes: ${attrs.join(" ")}`] : [];
}

function box(el: HTMLElement): string[] {
  const r = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  return [
    `Box: x=${Math.round(r.x)} y=${Math.round(r.y)} ${Math.round(r.width)}×${Math.round(r.height)} (viewport ${innerWidth}×${innerHeight})`,
    `  margin ${cs.margin} · padding ${cs.padding} · border ${cs.borderWidth}`,
    el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1
      ? `  content overflows: scroll ${el.scrollWidth}×${el.scrollHeight} vs visible ${el.clientWidth}×${el.clientHeight}`
      : "",
  ].filter(Boolean);
}

/** Why the element may not be visible or not receive clicks. */
function visibility(el: HTMLElement): string[] {
  const issues: string[] = [];
  const r = el.getBoundingClientRect();
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    const cs = getComputedStyle(node);
    const who = node === el ? "the element" : `ancestor ${describeNode(node)}`;
    if (cs.display === "none") issues.push(`${who} has display:none`);
    if (cs.visibility === "hidden") issues.push(`${who} has visibility:hidden`);
    if (Number(cs.opacity) === 0) issues.push(`${who} has opacity:0`);
    if (cs.pointerEvents === "none" && node === el) issues.push("pointer-events:none (does not receive clicks)");
    if (node.hasAttribute("inert")) issues.push(`${who} is inert`);
  }
  if (r.width === 0 || r.height === 0) issues.push("size 0");
  const inViewport = r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  if (!inViewport) issues.push("outside the viewport (scroll to see it)");
  const cover = inViewport ? coverIssue(el, r) : undefined;
  if (cover) issues.push(cover);
  if ((el as HTMLButtonElement).disabled) issues.push("disabled");
  if (el.getAttribute("aria-disabled") === "true") issues.push("aria-disabled");
  return issues.length ? ["Visibility/interaction:", ...issues.map((i) => `  ⚠ ${i}`)] : ["Visibility: visible and clickable."];
}

/** Describes the element covering the center of `el`, if any. */
function coverIssue(el: HTMLElement, r: DOMRect): string | undefined {
  if (!r.width || !r.height) return undefined;
  const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  if (!top || top === el || el.contains(top) || top.closest(`[${ROOT_ATTR}]`)) return undefined;
  return `covered at its center by ${describeNode(top)} (${cssPath(top)})`;
}

function styles(el: HTMLElement): string[] {
  const cs = getComputedStyle(el);
  return STYLE_PROPS.map((p) => [p, cs.getPropertyValue(p)] as const)
    .filter(([, v]) => v && !BORING.has(v))
    .map(([p, v]) => `  ${p}: ${clip(v, 120)}`);
}

async function reactInfo(el: HTMLElement): Promise<string[]> {
  const fiber = fiberOf(el);
  if (!fiber) return ["React: this element has no fiber (not React, or a production build without internals)."];

  const component = nearestComponent(fiber);
  const chain = componentChain(fiber);
  const lines = [`React: ${chain.length ? chain.join(" ← ") : "no component"}`];
  const jsx = await jsxLocation(fiber);
  if (jsx) lines.push(`  Element JSX: ${formatFrame(jsx)}`);

  const handlers = handlersFor(el, EVENT_PROPS).slice(0, 8);
  if (handlers.length)
    lines.push("  Handlers (own and inherited via bubbling):", ...handlers.map((h) => `    ${h.prop}=${h.fn} on ${h.element}`));

  if (component) {
    const where = await jsxLocation(component);
    lines.push(`  Component ${chain[0]}${where ? ` (rendered at ${formatFrame(where)})` : ""}`);
    lines.push(`  props: ${clip(JSON.stringify(redactDeep(propsOf(component))), 1500)}`);
    const hooks = hooksOf(component).map((h) => `    ${clip(h, 300)}`);
    if (hooks.length) lines.push("  hooks/state:", ...hooks);
  }
  return lines;
}
