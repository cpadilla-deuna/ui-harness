// Page performance: navigation, Web Vitals (FCP, LCP, CLS, approximate INP),
// resources, long tasks and Long Animation Frames (attributed to scripts).

import { lookup } from "../../shared/dispatch";
import { RingBuffer } from "./buffer";
import { describeNode, formatBytes, limitOutput } from "./serialize";
import { shortPath } from "./stack";

type Lcp = { time: number; element?: string; url?: string; size: number };
type Shift = { value: number; time: number; sources: string[] };
type Interaction = { name: string; target: string; duration: number; delay: number; processing: number; time: number };
type LongTask = { time: number; duration: number };
type Loaf = { time: number; duration: number; blocking: number; scripts: string[] };

const MAX_ITEMS = 200;
const MIN_INTERACTION_MS = 16;
const MIN_LOAF_SCRIPT_MS = 5;
const MAX_LOAF_SCRIPTS = 3;
const CLS_SESSION_GAP_MS = 1000;
const CLS_SESSION_MAX_MS = 5000;
const SLOW_INTERACTIONS_SHOWN = 5;
const SUMMARY_SLOWEST = 8;
const SUMMARY_LONG_TASKS = 3;
const FULL_LONG_TASKS = 20;
const TABLE_ROWS = 60;
const BLOCKING_SHOWN = 10;
const MAX_HINT_BLOCKING = 3;
const LARGE_JS_BYTES = 1_000_000;
const LARGE_IMAGE_BYTES = 300_000;
const SLOW_API_MS = 1000;
const LONG_TASK_WARN_MS = 200;
const MAX_URL_TAIL = 90;
const CLS_SOURCES_SHOWN = 4;

const data = {
  lcp: undefined as Lcp | undefined,
  shifts: new RingBuffer<Shift>(MAX_ITEMS),
  interactions: new RingBuffer<Interaction>(MAX_ITEMS),
  longTasks: new RingBuffer<LongTask>(MAX_ITEMS),
  loafs: new RingBuffer<Loaf>(MAX_ITEMS),
};

/** web.dev thresholds: [good, poor]. */
const THRESHOLDS: Record<string, [number, number]> = {
  TTFB: [800, 1800],
  FCP: [1800, 3000],
  LCP: [2500, 4000],
  CLS: [0.1, 0.25],
  INP: [200, 500],
};

export function installPerformance(): void {
  if (typeof PerformanceObserver === "undefined") return;
  observe({ type: "largest-contentful-paint", onEntry: recordLcp });
  observe({ type: "layout-shift", onEntry: recordShift });
  observe({ type: "event", onEntry: recordInteraction, options: { durationThreshold: MIN_INTERACTION_MS } });
  observe({ type: "longtask", onEntry: (e) => data.longTasks.push({ time: e.startTime, duration: e.duration }) });
  observe({ type: "long-animation-frame", onEntry: recordLoaf });
}

function recordLcp(e: PerformanceEntry): void {
  const lcp = e as PerformanceEntry & { element?: Element; url?: string; size?: number };
  data.lcp = {
    time: lcp.startTime,
    element: lcp.element ? describeNode(lcp.element) : undefined,
    url: lcp.url || undefined,
    size: lcp.size ?? 0,
  };
}

function recordShift(e: PerformanceEntry): void {
  const shift = e as PerformanceEntry & { value: number; hadRecentInput: boolean; sources?: { node?: Node }[] };
  if (shift.hadRecentInput) return;
  data.shifts.push({
    value: shift.value,
    time: shift.startTime,
    sources: (shift.sources ?? []).flatMap((s) => (s.node ? [describeNode(s.node)] : [])),
  });
}

function recordInteraction(e: PerformanceEntry): void {
  const ev = e as PerformanceEventTiming & { interactionId?: number };
  if (!ev.interactionId) return;
  data.interactions.push({
    name: ev.name,
    target: ev.target ? describeNode(ev.target as Node) : "?",
    duration: ev.duration,
    delay: ev.processingStart - ev.startTime,
    processing: ev.processingEnd - ev.processingStart,
    time: ev.startTime,
  });
}

function recordLoaf(e: PerformanceEntry): void {
  const loaf = e as PerformanceEntry & { blockingDuration?: number; scripts?: LoafScript[] };
  data.loafs.push({
    time: loaf.startTime,
    duration: loaf.duration,
    blocking: loaf.blockingDuration ?? 0,
    scripts: (loaf.scripts ?? [])
      .filter((s) => s.duration > MIN_LOAF_SCRIPT_MS)
      .sort((a, b) => b.duration - a.duration)
      .slice(0, MAX_LOAF_SCRIPTS)
      .map(describeScript),
  });
}

type LoafScript = {
  duration: number;
  invoker?: string;
  invokerType?: string;
  sourceURL?: string;
  sourceFunctionName?: string;
  sourceCharPosition?: number;
  forcedStyleAndLayoutDuration?: number;
};

function describeScript(s: LoafScript): string {
  const fn = s.sourceFunctionName ? `${s.sourceFunctionName} ` : "";
  const src = s.sourceURL ? `(${shortPath(s.sourceURL)}) ` : "";
  const layout = s.forcedStyleAndLayoutDuration ? ` · forced layout ${ms(s.forcedStyleAndLayoutDuration)}` : "";
  return `${ms(s.duration)} ${fn}${src}← ${s.invokerType ?? ""} ${s.invoker ?? ""}${layout}`.replace(/\s+/g, " ").trim();
}

interface ObserveParams {
  type: string;
  onEntry: (e: PerformanceEntry) => void;
  options?: Record<string, unknown>;
}

function observe({ type, onEntry, options = {} }: ObserveParams): void {
  if (!PerformanceObserver.supportedEntryTypes?.includes(type)) return;
  try {
    new PerformanceObserver((list) => list.getEntries().forEach(onEntry)).observe({ type, buffered: true, ...options });
  } catch {
    // Entry type not supported by this browser.
  }
}

// ---------- Report ----------

export type PerfSection = "summary" | "vitals" | "resources" | "longtasks";

export function performanceReport(section: PerfSection = "summary", resourceType?: string): string {
  return limitOutput(reportLines(section, resourceType).join("\n"));
}

const SECTION_LINES: Record<PerfSection, (resourceType?: string) => string[]> = {
  summary: () => summary(),
  vitals: () => vitals(),
  resources: (resourceType) => resourcesTable(resourceType),
  longtasks: () => longTasksReport(FULL_LONG_TASKS),
};

function reportLines(section: PerfSection, resourceType?: string): string[] {
  // The section comes from the model: an unknown one falls back to the summary.
  const lines = lookup(SECTION_LINES, section) ?? SECTION_LINES.summary;
  return lines(resourceType);
}

function summary(): string[] {
  const resources = resourceEntries();
  return [
    ...navigation(),
    "",
    ...vitals(),
    "",
    ...resourceTotals(resources),
    "",
    "Slowest:",
    ...slowest(resources, SUMMARY_SLOWEST).map(resourceLine),
    ...renderBlocking(resources),
    "",
    ...longTasksReport(SUMMARY_LONG_TASKS),
    ...memory(),
    "",
    ...hints(resources),
    "",
    "More detail: performance {section: vitals|resources|longtasks}",
  ];
}

function navigation(): string[] {
  const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  const age = `loaded ${seconds(performance.now())} ago`;
  if (!nav) return [`Navigation: no Navigation Timing data (${age}).`];
  const parts = [
    nav.redirectEnd ? `redirect ${ms(nav.redirectEnd - nav.redirectStart)}` : "",
    `DNS ${ms(nav.domainLookupEnd - nav.domainLookupStart)}`,
    `TCP ${ms(nav.connectEnd - nav.connectStart)}`,
    nav.secureConnectionStart ? `TLS ${ms(nav.connectEnd - nav.secureConnectionStart)}` : "",
    `TTFB ${ms(nav.responseStart)} ${grade("TTFB", nav.responseStart)} (server ${ms(nav.responseStart - nav.requestStart)})`,
    `HTML download ${ms(nav.responseEnd - nav.responseStart)}`,
  ].filter(Boolean);
  return [
    `Navigation (${nav.type}, ${nav.nextHopProtocol || "?"}, ${age}; SPA: this data is from the initial load):`,
    `  ${parts.join(" · ")}`,
    `  domInteractive ${ms(nav.domInteractive)} · DOMContentLoaded ${ms(nav.domContentLoadedEventEnd)} · load ${ms(nav.loadEventEnd)}`,
    `  HTML ${formatBytes(nav.transferSize || nav.encodedBodySize || 0)}${nav.transferSize === 0 && nav.decodedBodySize ? " (cache)" : ""}`,
  ];
}

function vitals(): string[] {
  const fcp = performance.getEntriesByName("first-contentful-paint")[0]?.startTime;
  const cls = clsValue();
  const inp = data.interactions.values().reduce<Interaction | undefined>((max, i) => (!max || i.duration > max.duration ? i : max), undefined);
  const lines = [
    "Web Vitals:",
    `  FCP ${fcp !== undefined ? `${ms(fcp)} ${grade("FCP", fcp)}` : "?"}`,
    `  LCP ${data.lcp ? `${ms(data.lcp.time)} ${grade("LCP", data.lcp.time)} · ${data.lcp.element ?? "?"}${data.lcp.url ? ` ${shortPath(data.lcp.url)}` : ""}` : "? (not measured yet or not supported)"}`,
    `  CLS ${cls.value.toFixed(3)} ${grade("CLS", cls.value)}${cls.sources.length ? ` · caused by ${cls.sources.slice(0, CLS_SOURCES_SHOWN).join(", ")}` : ""}`,
    `  INP ~${inp ? `${ms(inp.duration)} ${grade("INP", inp.duration)} (${inp.name} on ${inp.target})` : "? (no interactions recorded)"}`,
  ];
  const slow = [...data.interactions.values()].sort((a, b) => b.duration - a.duration).slice(0, SLOW_INTERACTIONS_SHOWN);
  if (slow.length) {
    lines.push("  Slowest interactions:");
    for (const i of slow)
      lines.push(`    ${i.name} ${i.target} +${seconds(i.time)}: ${ms(i.duration)} (wait ${ms(i.delay)}, handlers ${ms(i.processing)}, render ${ms(i.duration - i.delay - i.processing)})`);
  }
  return lines;
}

/** CLS by session windows (max 5s, 1s gap), as in web-vitals. */
function clsValue(): { value: number; sources: string[] } {
  let best = { value: 0, sources: [] as string[] };
  let current = { value: 0, sources: [] as string[], start: 0, last: 0 };
  for (const s of data.shifts.values()) {
    if (current.value && (s.time - current.last > CLS_SESSION_GAP_MS || s.time - current.start > CLS_SESSION_MAX_MS))
      current = { value: 0, sources: [], start: s.time, last: s.time };
    if (!current.value) current.start = s.time;
    current.value += s.value;
    current.last = s.time;
    current.sources.push(...s.sources);
    if (current.value > best.value) best = { value: current.value, sources: [...new Set(current.sources)] };
  }
  return best;
}

function resourceEntries(): PerformanceResourceTiming[] {
  return performance.getEntriesByType("resource") as PerformanceResourceTiming[];
}

function resourceTotals(resources: PerformanceResourceTiming[]): string[] {
  const byType = new Map<string, { count: number; bytes: number }>();
  let total = 0;
  for (const r of resources) {
    const type = r.initiatorType || "other";
    const agg = byType.get(type) ?? { count: 0, bytes: 0 };
    agg.count++;
    agg.bytes += r.transferSize;
    total += r.transferSize;
    byType.set(type, agg);
  }
  const parts = [...byType.entries()]
    .sort((a, b) => b[1].bytes - a[1].bytes)
    .map(([type, { count, bytes }]) => `${type} ${count}${bytes ? ` / ${formatBytes(bytes)}` : ""}`);
  return [`Resources: ${resources.length} · transferred ${formatBytes(total)} · ${parts.join(" · ")}`];
}

function slowest(resources: PerformanceResourceTiming[], n: number): PerformanceResourceTiming[] {
  return [...resources].sort((a, b) => b.duration - a.duration).slice(0, n);
}

function resourceLine(r: PerformanceResourceTiming): string {
  const cached = r.transferSize === 0 && r.decodedBodySize > 0 ? " (cache)" : "";
  const blocking = isRenderBlocking(r) ? " [blocks render]" : "";
  const ttfb = r.responseStart > 0 ? ` · wait ${ms(r.responseStart - r.requestStart)}` : "";
  return `  ${ms(r.duration)} ${r.initiatorType} ${shortUrl(r.name)} ${formatBytes(r.transferSize || r.encodedBodySize)}${cached}${ttfb} @+${ms(r.startTime)}${blocking}`;
}

function renderBlocking(resources: PerformanceResourceTiming[]): string[] {
  const blocking = resources.filter(isRenderBlocking);
  if (!blocking.length) return [];
  return ["Blocking render:", ...blocking.slice(0, BLOCKING_SHOWN).map(resourceLine)];
}

function resourcesTable(type?: string): string[] {
  const resources = resourceEntries().filter((r) => !type || r.initiatorType === type);
  return [
    `${resources.length} resource(s)${type ? ` of type ${type}` : ""}, sorted by duration:`,
    ...slowest(resources, TABLE_ROWS).map(resourceLine),
  ];
}

function longTasksReport(n: number): string[] {
  const total = data.longTasks.values().reduce((s, t) => s + t.duration, 0);
  const lines = [
    data.longTasks.values().length
      ? `Long tasks: ${data.longTasks.values().length} · total ${ms(total)} · max ${ms(Math.max(...data.longTasks.values().map((t) => t.duration)))}`
      : "Long tasks: none recorded (or not supported)",
  ];
  const loafs = [...data.loafs.values()].sort((a, b) => b.blocking - a.blocking).slice(0, n);
  if (loafs.length) {
    lines.push("Long animation frames (LoAF) with the most blocking:");
    for (const l of loafs) {
      lines.push(`  +${seconds(l.time)}: ${ms(l.duration)} (blocking ${ms(l.blocking)})`);
      for (const s of l.scripts) lines.push(`    ${s}`);
    }
    return lines;
  }
  if (n > SUMMARY_LONG_TASKS) {
    for (const t of [...data.longTasks.values()].sort((a, b) => b.duration - a.duration).slice(0, n))
      lines.push(`  +${seconds(t.time)}: ${ms(t.duration)}`);
  }
  return lines;
}

function memory(): string[] {
  const mem = (performance as Performance & { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
  return mem ? [`JS memory: ${formatBytes(mem.usedJSHeapSize)} of ${formatBytes(mem.jsHeapSizeLimit)}`] : [];
}

/** Quick diagnostic heuristics. */
function hints(resources: PerformanceResourceTiming[]): string[] {
  const out: string[] = [];
  const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  if (nav && nav.responseStart > THRESHOLDS.TTFB![0]) out.push("High TTFB: the server/CDN is slow to respond with the HTML.");
  const js = resources.filter((r) => r.initiatorType === "script").reduce((s, r) => s + r.transferSize, 0);
  if (js > LARGE_JS_BYTES) out.push(`JS transferred ${formatBytes(js)}: consider code splitting / lazy loading.`);
  const blocking = resources.filter(isRenderBlocking);
  if (blocking.length > MAX_HINT_BLOCKING) out.push(`${blocking.length} resources block rendering.`);
  const bigImages = resources.filter((r) => r.initiatorType === "img" && r.transferSize > LARGE_IMAGE_BYTES);
  if (bigImages.length) out.push(`${bigImages.length} image(s) > 300KB.`);
  const slowApi = resources.filter((r) => ["fetch", "xmlhttprequest"].includes(r.initiatorType) && r.duration > SLOW_API_MS);
  if (slowApi.length) out.push(`${slowApi.length} API call(s) > 1s (see network_requests).`);
  if (data.longTasks.values().some((t) => t.duration > LONG_TASK_WARN_MS)) out.push("Long tasks > 200ms: JS is blocking the main thread.");
  if (location.hostname === "localhost" || location.hostname === "127.0.0.1")
    out.push("Note: in dev (unminified, HMR) timings do not represent production.");
  return out.length ? ["Observations:", ...out.map((h) => `  - ${h}`)] : [];
}

function isRenderBlocking(r: PerformanceResourceTiming): boolean {
  return (r as PerformanceResourceTiming & { renderBlockingStatus?: string }).renderBlockingStatus === "blocking";
}

function grade(metric: string, value: number): string {
  const [good, poor] = THRESHOLDS[metric] ?? [Infinity, Infinity];
  return value <= good ? "(good)" : value <= poor ? "(needs improvement)" : "(poor)";
}

function ms(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(2)}s` : `${Math.round(value)}ms`;
}

function seconds(value: number): string {
  return `${(value / 1000).toFixed(1)}s`;
}

function shortUrl(url: string): string {
  const path = shortPath(url);
  return path.length > MAX_URL_TAIL ? `…${path.slice(-MAX_URL_TAIL)}` : path;
}
