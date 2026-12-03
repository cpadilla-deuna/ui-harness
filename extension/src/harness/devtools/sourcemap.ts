// Minimal source map (v3) resolution without dependencies: generated position →
// original file:line. Supports inline (data:) and same-origin external maps.

import { nativeFetch } from "./native";

type Position = { source: string; line: number; col: number };
/** Decoded segment: [generatedCol, sourceIdx, sourceLine, sourceCol]. */
type Segment = [number, number, number, number];
type SourceMap = { sources: string[]; lines: Segment[][] };

const MAX_SCRIPT_BYTES = 8_000_000;
const SOURCE_MAP_URL = /\/\/[#@] sourceMappingURL=([^\s'"]+)\s*$/m;
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_INDEX = new Map([...B64].map((c, i) => [c, i]));

/** With HMR every edit creates a new URL (`?t=…`): the cache is bounded (LRU). */
const MAX_CACHED_MAPS = 30;
const cache = new Map<string, Promise<SourceMap | null>>();

export interface GeneratedPosition {
  url: string;
  line: number;
  col: number;
}

/** Original position (1-based) or null if there is no source map. */
export async function resolvePosition({ url, line, col }: GeneratedPosition): Promise<Position | null> {
  if (!/^https?:/.test(url)) return null;
  const key = url.replace(/#.*$/, "");
  const map = cache.get(key) ?? loadMap(key).catch(() => null);
  cache.delete(key);
  cache.set(key, map);
  if (cache.size > MAX_CACHED_MAPS) cache.delete(cache.keys().next().value!);
  const loaded = await map;
  return loaded ? lookup(loaded, { line, col }) : null;
}

async function loadMap(scriptUrl: string): Promise<SourceMap | null> {
  if (new URL(scriptUrl).origin !== location.origin) return null;
  const res = await nativeFetch(scriptUrl);
  if (!res.ok) return null;
  const code = await res.text();
  if (code.length > MAX_SCRIPT_BYTES) return null;

  const ref = SOURCE_MAP_URL.exec(code)?.[1];
  if (!ref) return null;
  const mapUrl = new URL(ref, scriptUrl);
  const raw = ref.startsWith("data:") ? decodeDataUrl(ref) : await fetchSameOrigin(mapUrl);
  if (!raw) return null;
  return parseMap(JSON.parse(raw), ref.startsWith("data:") ? scriptUrl : mapUrl.href);
}

async function fetchSameOrigin(url: URL): Promise<string | null> {
  if (url.origin !== location.origin) return null;
  const res = await nativeFetch(url);
  return res.ok ? res.text() : null;
}

function decodeDataUrl(dataUrl: string): string | null {
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return null;
  const meta = dataUrl.slice(0, comma);
  const payload = dataUrl.slice(comma + 1);
  if (!meta.includes(";base64")) return decodeURIComponent(payload);
  const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

type RawMap = { sources?: string[]; sourceRoot?: string; mappings?: string };

function parseMap(raw: RawMap, baseUrl: string): SourceMap | null {
  if (typeof raw.mappings !== "string" || !Array.isArray(raw.sources)) return null;
  const root = raw.sourceRoot ? `${raw.sourceRoot.replace(/\/?$/, "/")}` : "";
  const sources = raw.sources.map((s) => resolveSource(`${root}${s}`, baseUrl));
  return { sources, lines: decodeMappings(raw.mappings) };
}

/** Absolute FS paths are kept as-is; relative ones are resolved against the map. */
function resolveSource(source: string, baseUrl: string): string {
  if (source.startsWith("/") && !source.startsWith("//")) return source;
  try {
    return new URL(source, baseUrl).href;
  } catch {
    return source;
  }
}

export function decodeMappings(mappings: string): Segment[][] {
  const lines: Segment[][] = [];
  let srcIdx = 0;
  let srcLine = 0;
  let srcCol = 0;
  for (const lineText of mappings.split(";")) {
    const segments: Segment[] = [];
    let genCol = 0;
    for (const segText of lineText.split(",")) {
      if (!segText) continue;
      const values = decodeVlq(segText);
      genCol += values[0] ?? 0;
      if (values.length >= 4) {
        srcIdx += values[1]!;
        srcLine += values[2]!;
        srcCol += values[3]!;
        segments.push([genCol, srcIdx, srcLine, srcCol]);
      }
    }
    lines.push(segments);
  }
  return lines;
}

function decodeVlq(text: string): number[] {
  const values: number[] = [];
  let value = 0;
  let shift = 0;
  for (const char of text) {
    const digit = B64_INDEX.get(char);
    if (digit === undefined) break;
    value += (digit & 31) << shift;
    if (digit & 32) {
      shift += 5;
      continue;
    }
    values.push(value & 1 ? -(value >>> 1) : value >>> 1);
    value = 0;
    shift = 0;
  }
  return values;
}

/** Finds the last segment with column ≤ col on the line (both 1-based). */
export function lookup(map: SourceMap, { line, col }: Omit<GeneratedPosition, "url">): Position | null {
  const segments = map.lines[line - 1];
  if (!segments?.length) return null;
  let found: Segment | undefined;
  for (const seg of segments) {
    if (seg[0] > col - 1) break;
    found = seg;
  }
  found ??= segments[0];
  if (!found) return null;
  const source = map.sources[found[1]];
  return source ? { source, line: found[2] + 1, col: found[3] + 1 } : null;
}
