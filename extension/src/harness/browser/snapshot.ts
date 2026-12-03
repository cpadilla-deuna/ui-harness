// Textual snapshot of the page so Claude can "see" the DOM. Each interactive
// element receives a stable ref (`data-uih-ref`) that actions use.

import { FRAME_PREFIX } from "../devtools/frame";
import { isDisabled, isTextField } from "./dom";

export const REF_ATTR = "data-uih-ref";
/** Marks the harness's own nodes so they are excluded from the snapshot. */
export const ROOT_ATTR = "data-uih-root";

const MAX_CHARS = 15_000;
const MAX_TEXT = 80;
const TRUNCATED = "… (snapshot truncated)";

const SKIP_TAGS = new Set([
  "SCRIPT",
  "STYLE",
  "NOSCRIPT",
  "TEMPLATE",
  "SVG",
  "CANVAS",
  "LINK",
  "META",
]);

const INTERACTIVE_SELECTOR = "a[href], button, input, textarea, select, summary";
/** Controls whose content is already summarized in their accessible name. */
const LEAF_SELECTOR = "a, button, input, textarea, select, summary, [role=button], [role=link]";

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "textbox",
  "searchbox",
  "combobox",
  "slider",
  "spinbutton",
]);

/** Containers worth showing as an indentation level. */
const GROUP_ROLES: Record<string, string> = {
  FORM: "form",
  NAV: "navigation",
  MAIN: "main",
  HEADER: "banner",
  FOOTER: "contentinfo",
  ASIDE: "complementary",
  DIALOG: "dialog",
  UL: "list",
  OL: "list",
  LI: "listitem",
  TABLE: "table",
  TR: "row",
};

const INPUT_ROLES: Record<string, string> = {
  checkbox: "checkbox",
  radio: "radio",
  range: "slider",
  button: "button",
  submit: "button",
  reset: "button",
};

const ARIA_STATES = ["selected", "checked", "expanded", "pressed"];

let nextRef = 1;

export function findByRef(ref: string): HTMLElement {
  const el = document.querySelector<HTMLElement>(`[${REF_ATTR}="${CSS.escape(ref)}"]`);
  if (!el?.isConnected) throw new Error(`Element ${ref} does not exist; call snapshot again.`);
  return el;
}

export function takeSnapshot(): string {
  const out = new SnapshotWriter();
  walk(document.body, new Scope(out));
  return [...pageHeader(), "", ...out.lines].join("\n");
}

function pageHeader(): string[] {
  // Inside an iframe, the path alone does not say which document it is.
  const url = FRAME_PREFIX ? location.href : `${location.pathname}${location.search}${location.hash}`;
  const header = [`URL: ${url}`, `Title: ${document.title}`];
  if (FRAME_PREFIX) header.push(`Frame: ${FRAME_PREFIX} (all refs in this frame carry that prefix)`);
  const focused = document.activeElement?.getAttribute(REF_ATTR);
  if (focused) header.push(`Focus: ${focused}`);
  return header;
}

/** Accumulates indented lines and cuts off once MAX_CHARS is exceeded. */
class SnapshotWriter {
  readonly lines: string[] = [];
  private size = 0;
  private full = false;

  add(depth: number, line: string): void {
    if (this.full) return;
    const text = `${"  ".repeat(depth)}- ${line}`;
    this.size += text.length + 1;
    this.full = this.size > MAX_CHARS;
    this.lines.push(this.full ? TRUNCATED : text);
  }
}

/** Output position of the traversal: where the next line goes and how deep. */
class Scope {
  constructor(
    private readonly out: SnapshotWriter,
    private readonly depth = 0,
  ) {}

  add(line: string): void {
    this.out.add(this.depth, line);
  }

  nested(): Scope {
    return new Scope(this.out, this.depth + 1);
  }
}

// ---------- Traversal ----------

function walk(parent: Element, scope: Scope): void {
  for (const el of parent.children) {
    if (!(el instanceof HTMLElement) || shouldSkip(el)) continue;
    if (el instanceof HTMLIFrameElement) {
      scope.add(describeIframe(el));
      continue;
    }
    if (isInteractive(el)) {
      visitInteractive(el, scope);
      continue;
    }
    visitStatic(el, scope);
  }
}

function visitInteractive(el: HTMLElement, scope: Scope): void {
  scope.add(describeInteractive(el));
  if (el instanceof HTMLSelectElement) {
    const inner = scope.nested();
    for (const option of el.options)
      inner.add(`option "${clip(option.text)}"${option.selected ? " [selected]" : ""}`);
    return;
  }
  if (el.matches(LEAF_SELECTOR)) return;
  walk(el, scope.nested());
}

/** An iframe's content is a separate document: it is only announced as present. */
function describeIframe(el: HTMLIFrameElement): string {
  const name = el.getAttribute("title") || el.getAttribute("name") || "";
  const src = el.getAttribute("src") ?? "";
  return ["iframe", name && `"${clip(name)}"`, src && `src="${clip(src)}"`].filter(Boolean).join(" ");
}

function visitStatic(el: HTMLElement, scope: Scope): void {
  const level = headingLevel(el);
  if (level) {
    scope.add(`heading "${clip(el.innerText)}" [level=${level}]`);
    return;
  }

  const text = ownText(el);
  if (text) scope.add(`text: "${clip(text)}"`);

  const group = el.getAttribute("role") ?? GROUP_ROLES[el.tagName];
  if (!group) {
    walk(el, scope);
    return;
  }
  const label = el.getAttribute("aria-label");
  scope.add(label ? `${group} "${clip(label)}"` : group);
  walk(el, scope.nested());
}

// ---------- Classification ----------

function shouldSkip(el: HTMLElement): boolean {
  return (
    SKIP_TAGS.has(el.tagName.toUpperCase()) ||
    el.hasAttribute(ROOT_ATTR) ||
    el.getAttribute("aria-hidden") === "true" ||
    (el instanceof HTMLInputElement && el.type === "hidden") ||
    !isVisible(el)
  );
}

function isVisible(el: HTMLElement): boolean {
  if (typeof el.checkVisibility === "function")
    return el.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  return el.offsetParent !== null || getComputedStyle(el).position === "fixed";
}

function isInteractive(el: HTMLElement): boolean {
  const role = el.getAttribute("role");
  return (
    el.matches(INTERACTIVE_SELECTOR) ||
    (el.isContentEditable && !el.parentElement?.isContentEditable) ||
    (role !== null && INTERACTIVE_ROLES.has(role)) ||
    (el.hasAttribute("tabindex") && el.tabIndex >= 0)
  );
}

function isCheckable(el: HTMLElement): el is HTMLInputElement {
  return el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio");
}

function headingLevel(el: HTMLElement): string | undefined {
  return /^H([1-6])$/.exec(el.tagName)?.[1];
}

function roleOf(el: HTMLElement): string {
  const explicit = el.getAttribute("role");
  if (explicit) return explicit;
  if (el instanceof HTMLInputElement) return INPUT_ROLES[el.type] ?? "textbox";
  if (el instanceof HTMLTextAreaElement || el.isContentEditable) return "textbox";
  if (el instanceof HTMLSelectElement) return "combobox";
  if (el instanceof HTMLAnchorElement) return "link";
  if (el.tagName === "SUMMARY" || el.tagName === "BUTTON") return "button";
  return "generic";
}

// ---------- Description ----------

function describeInteractive(el: HTMLElement): string {
  const name = accessibleName(el);
  const parts = [roleOf(el)];
  if (name) parts.push(`"${clip(name)}"`);
  parts.push(`[ref=${ensureRef(el)}]`, ...valueParts(el, name), ...stateParts(el));
  if (el.title && el.title !== name) parts.push(`title="${clip(el.title)}"`);
  return parts.join(" ");
}

export function ensureRef(el: HTMLElement): string {
  let ref = el.getAttribute(REF_ATTR);
  if (!ref) {
    ref = `${FRAME_PREFIX}e${nextRef++}`;
    el.setAttribute(REF_ATTR, ref);
  }
  return ref;
}

function valueParts(el: HTMLElement, name: string): string[] {
  if (isCheckable(el)) return el.checked ? ["[checked]"] : [];
  if (isTextField(el)) {
    if (el.value) return [`value="${clip(el.value)}"`];
    if (el.placeholder && el.placeholder !== name) return [`placeholder="${clip(el.placeholder)}"`];
    return [];
  }
  if (el.isContentEditable && el.innerText.trim()) return [`value="${clip(el.innerText)}"`];
  if (el instanceof HTMLAnchorElement) return [`href="${el.getAttribute("href")}"`];
  return [];
}

function stateParts(el: HTMLElement): string[] {
  const states = ARIA_STATES.filter((s) => el.getAttribute(`aria-${s}`) === "true");
  if (isDisabled(el)) states.push("disabled");
  return states.map((s) => `[${s}]`);
}

function accessibleName(el: HTMLElement): string {
  return (
    el.getAttribute("aria-label") ||
    labelledByText(el) ||
    labelText(el) ||
    fallbackName(el)
  );
}

function labelledByText(el: HTMLElement): string {
  const ids = el.getAttribute("aria-labelledby")?.split(/\s+/) ?? [];
  return ids
    .map((id) => document.getElementById(id)?.innerText ?? "")
    .join(" ")
    .trim();
}

function labelText(el: HTMLElement): string {
  const labels = (el as HTMLInputElement).labels;
  return labels ? [...labels].map((l) => l.innerText).join(" ").trim() : "";
}

function fallbackName(el: HTMLElement): string {
  if (el instanceof HTMLInputElement) return INPUT_ROLES[el.type] === "button" ? el.value : el.placeholder;
  if (el instanceof HTMLTextAreaElement) return el.placeholder;
  if (el instanceof HTMLSelectElement || el.isContentEditable) return "";
  return el.innerText.trim() || el.title;
}

// ---------- Text ----------

/** The element's own text (excluding the text of its child elements). */
function ownText(el: HTMLElement): string {
  const text = [...el.childNodes]
    .filter((node) => node.nodeType === Node.TEXT_NODE)
    .map((node) => node.textContent)
    .join("");
  return normalize(text);
}

function clip(text: string): string {
  const t = normalize(text).replaceAll('"', "'");
  return t.length > MAX_TEXT ? `${t.slice(0, MAX_TEXT)}…` : t;
}

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}
