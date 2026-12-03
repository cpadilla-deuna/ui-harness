// Redaction of sensitive data. Applied on READ (when building the output for
// Claude), not on capture: raw data only lives in the page's memory.

import type { RedactConfig } from "../../shared/types";

export const REDACTED = "[REDACTED]";

const DEFAULT_HEADERS = [
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-auth-token",
  "x-access-token",
  "x-csrf-token",
  "x-xsrf-token",
];

/** If any word in the key contains one of these fragments, it is hidden. */
const SENSITIVE_FRAGMENTS = [
  "token",
  "secret",
  "password",
  "passwd",
  "pwd",
  "apikey",
  "authorization",
  "cookie",
  "session",
  "credential",
  "privatekey",
  "cvv",
  "cvc",
];
/** Words that only count as sensitive when they match exactly (avoids "panel", "author"). */
const SENSITIVE_WORDS = new Set(["auth", "jwt", "pan", "ssn", "card", "pin", "otp", "sid"]);

const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/=]{8,}/gi;
const JWT = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g;
/**
 * Card number candidates: 15–19 digits with optional separators.
 * Confirmed with Luhn; 13 digits are excluded so ms timestamps are not masked.
 */
const CARD_CANDIDATE = /\b(?:\d[ -]?){14,18}\d\b/g;

let extraHeaders = new Set<string>();
let extraKeys: (string | RegExp)[] = [];

export function configureRedaction(config: RedactConfig = {}): void {
  extraHeaders = new Set((config.headers ?? []).map((h) => h.toLowerCase()));
  extraKeys = config.keys ?? [];
}

function isSensitiveHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return DEFAULT_HEADERS.includes(lower) || extraHeaders.has(lower) || isSensitiveKey(name);
}

export function isSensitiveKey(key: string): boolean {
  if (extraKeys.some((k) => (typeof k === "string" ? k.toLowerCase() === key.toLowerCase() : k.test(key))))
    return true;
  const words = splitWords(key);
  const joined = words.join("");
  return (
    words.some((w) => SENSITIVE_WORDS.has(w)) ||
    SENSITIVE_FRAGMENTS.some((f) => joined.includes(f))
  );
}

/** "x-authToken_value" → ["x", "auth", "token", "value"] */
function splitWords(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Hides Bearer/JWT tokens and card numbers inside free text. */
export function scrubString(text: string): string {
  return text
    .replace(BEARER, `$1 ${REDACTED}`)
    .replace(JWT, REDACTED)
    .replace(CARD_CANDIDATE, (match) => (passesLuhn(match.replace(/\D/g, "")) ? REDACTED : match));
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/** Recursively redacts a JSON-safe value (result of `toSafe`). */
export function redactDeep(value: unknown): unknown {
  if (typeof value === "string") return scrubString(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value))
      out[k] = isSensitiveKey(k) && v != null && v !== "" ? REDACTED : redactDeep(v);
    return out;
  }
  return value;
}

export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) out[k] = isSensitiveHeader(k) ? REDACTED : scrubString(v);
  return out;
}

/** Redacts sensitive query params of a URL (leaves the rest intact). */
export function redactUrl(url: string): string {
  const q = url.indexOf("?");
  if (q < 0) return scrubString(url);
  const hashAt = url.indexOf("#", q);
  const query = url.slice(q + 1, hashAt < 0 ? undefined : hashAt);
  const hash = hashAt < 0 ? "" : url.slice(hashAt);
  return `${scrubString(url.slice(0, q))}?${redactParams(query)}${hash}`;
}

function redactParams(query: string): string {
  return query
    .split("&")
    .map((pair) => {
      const eq = pair.indexOf("=");
      if (eq < 0) return pair;
      const key = safeDecode(pair.slice(0, eq));
      return isSensitiveKey(key) ? `${pair.slice(0, eq)}=${REDACTED}` : scrubString(pair);
    })
    .join("&");
}

/**
 * Redacts a text body: JSON → by keys; urlencoded → by params;
 * anything else → token scrub.
 */
export function redactBody(body: string, contentType = ""): string {
  const trimmed = body.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.stringify(redactDeep(JSON.parse(trimmed)));
    } catch {
      // Truncated body or invalid JSON: falls back to the generic scrub.
    }
  }
  if (contentType.includes("x-www-form-urlencoded") || /^[\w.%-]+=[^&]*(&[\w.%-]+=[^&]*)*$/.test(trimmed))
    return redactParams(trimmed);
  return scrubString(body);
}

/** Redacts the value of a key/value entry (storage, cookies). */
export function redactEntry(key: string, value: string): string {
  if (isSensitiveKey(key)) return REDACTED;
  return redactBody(value);
}

export function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}
