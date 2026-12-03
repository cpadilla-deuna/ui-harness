// DOM utilities to simulate user interaction so the app
// (React or another framework) reacts as if it were real.

const FLASH_ATTR = "data-uih-flash";
const FLASH_MS = 800;
const POINTER_SEQUENCE = ["pointerdown", "mousedown", "pointerup", "mouseup"];
const SETTLE_MS = 50;

type FormControl = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

export function isDisabled(el: HTMLElement): boolean {
  return Boolean((el as HTMLButtonElement).disabled) || el.getAttribute("aria-disabled") === "true";
}

export function assertEnabled(el: HTMLElement): void {
  if (isDisabled(el)) throw new Error("The element is disabled.");
}

export function isTextField(el: HTMLElement): el is HTMLInputElement | HTMLTextAreaElement {
  return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
}

/**
 * React (and others) intercept the `value` setter; use the native prototype's setter
 * so the `input` event reaches controlled inputs.
 */
function assignValue(el: FormControl, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set;
  if (!setter) {
    el.value = value;
    return;
  }
  setter.call(el, value);
}

export function setNativeValue(el: FormControl, value: string): void {
  assignValue(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}

export function setEditableText(el: HTMLElement, value: string): void {
  el.textContent = value;
  el.dispatchEvent(new InputEvent("input", { bubbles: true }));
}

/** Full pointer sequence: some menus listen for mousedown/pointerdown. */
export function realisticClick(el: HTMLElement): void {
  for (const type of POINTER_SEQUENCE)
    el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
  el.focus({ preventScroll: true });
  el.click();
}

/** Synthetic events do not trigger native behavior, so form submit on Enter is emulated. */
export function pressKey(el: HTMLElement, key: string): void {
  el.focus({ preventScroll: true });
  const init = { key, bubbles: true, cancelable: true };
  const notCancelled = el.dispatchEvent(new KeyboardEvent("keydown", init));
  if (notCancelled && key === "Enter" && el instanceof HTMLInputElement) el.form?.requestSubmit();
  el.dispatchEvent(new KeyboardEvent("keyup", init));
}

export function focusedElement(): HTMLElement {
  const active = document.activeElement;
  return active instanceof HTMLElement ? active : document.body;
}

/** Briefly highlights the element Claude is acting on. */
export function flash(el: HTMLElement): void {
  el.setAttribute(FLASH_ATTR, "");
  setTimeout(() => el.removeAttribute(FLASH_ATTR), FLASH_MS);
}

/** Gives the app time to re-render before taking the snapshot. */
export function settle(): Promise<void> {
  return new Promise((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, SETTLE_MS))),
  );
}
