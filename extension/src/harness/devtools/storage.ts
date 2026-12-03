// Reads the data the page stores: localStorage, sessionStorage,
// cookies, IndexedDB, Cache Storage and service workers. All redacted.

import { lookup } from "../../shared/dispatch";
import { REDACTED, isSensitiveKey, redactDeep, redactEntry, safeDecode } from "./redact";
import { clampLimit, clip, formatBytes, limitOutput, safeJson, toSafe } from "./serialize";

export type StorageArea = "local" | "session" | "cookies" | "indexeddb" | "cache" | "serviceworkers" | "all";

export type StorageQuery = {
  area?: StorageArea;
  key?: string;
  db?: string;
  store?: string;
  limit?: number;
};

const PREVIEW = 160;
const FULL_VALUE_MAX = 6000;
const COOKIE_FULL_VALUE_MAX = 4000;
const DEFAULT_LIMIT = 20;
const SUMMARY_KEYS_SHOWN = 15;
const RECORD_VALUE_MAX = 800;
const RECORD_STRING_MAX = 500;
/** UTF-16: two bytes per character. */
const BYTES_PER_CHAR = 2;

interface ResolvedQuery extends StorageQuery {
  area: StorageArea;
  limit: number;
}

interface WebStorageParams {
  name: string;
  storage: Storage | null;
  key?: string;
}

interface IndexedDbParams {
  db?: string;
  store?: string;
  limit: number;
}

interface ReadStoreParams {
  db: IDBDatabase;
  name: string;
  limit: number;
}

export async function readStorage(q: StorageQuery = {}): Promise<string> {
  return limitOutput(await readArea({ ...q, area: q.area ?? "all", limit: clampLimit(q.limit, DEFAULT_LIMIT) }));
}

const AREA_READERS: Record<StorageArea, (q: ResolvedQuery) => string | Promise<string>> = {
  local: ({ key }) => webStorage({ name: "localStorage", storage: safeStorage("localStorage"), key }),
  session: ({ key }) => webStorage({ name: "sessionStorage", storage: safeStorage("sessionStorage"), key }),
  cookies: ({ key }) => cookies(key),
  indexeddb: ({ db, store, limit }) => indexedDb({ db, store, limit }),
  cache: ({ limit }) => cacheStorage(limit),
  serviceworkers: () => serviceWorkers(),
  all: () => overview(),
};

function readArea(q: ResolvedQuery): string | Promise<string> {
  const reader = lookup(AREA_READERS, q.area);
  if (!reader) throw new Error(`Unknown area: ${String(q.area)}`);
  return reader(q);
}

// ---------- Web Storage ----------

export function safeStorage(name: "localStorage" | "sessionStorage"): Storage | null {
  try {
    return window[name];
  } catch {
    return null;
  }
}

function webStorage({ name, storage, key }: WebStorageParams): string {
  if (!storage) return `${name}: not accessible (blocked by the browser or a sandboxed iframe).`;
  if (key !== undefined) {
    const value = storage.getItem(key);
    if (value === null) return `${name}["${key}"] does not exist.`;
    return `${name}["${key}"] (${formatBytes(value.length * BYTES_PER_CHAR)}):\n${pretty(key, value)}`;
  }
  const keys = storageKeys(storage);
  if (!keys.length) return `${name}: empty.`;
  const lines = keys.map((k) => {
    const value = storage.getItem(k) ?? "";
    return `  ${k} (${formatBytes(value.length * BYTES_PER_CHAR)}): ${clip(redactEntry(k, value), PREVIEW)}`;
  });
  return [`${name}: ${keys.length} key(s). Full value with {key}.`, ...lines].join("\n");
}

function storageKeys(storage: Storage): string[] {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i);
    if (k !== null) keys.push(k);
  }
  return keys.sort();
}

/** Formatted, redacted JSON if the value is JSON; redacted text otherwise. */
function pretty(key: string, value: string): string {
  if (isSensitiveKey(key)) return REDACTED;
  try {
    return clip(JSON.stringify(redactDeep(JSON.parse(value)), null, 1), FULL_VALUE_MAX);
  } catch {
    return clip(redactEntry(key, value), FULL_VALUE_MAX);
  }
}

// ---------- Cookies ----------

function cookies(key?: string): string {
  const pairs = document.cookie
    .split(";")
    .map((c) => c.trim())
    .filter(Boolean)
    .map((c) => {
      const eq = c.indexOf("=");
      return eq < 0 ? [c, ""] : [c.slice(0, eq), c.slice(eq + 1)];
    }) as [string, string][];
  const note = "(HttpOnly cookies are not visible from JS)";
  const selected = key ? pairs.filter(([k]) => k === key) : pairs;
  if (!selected.length) return key ? `Cookie "${key}" not visible. ${note}` : `No visible cookies. ${note}`;
  const lines = selected.map(([k, v]) => `  ${k}: ${clip(redactEntry(k, safeDecode(v)), key ? COOKIE_FULL_VALUE_MAX : PREVIEW)}`);
  return [`Cookies: ${selected.length} ${note}`, ...lines].join("\n");
}

// ---------- IndexedDB ----------

async function indexedDb({ db: dbName, store: storeName, limit }: IndexedDbParams): Promise<string> {
  if (typeof indexedDB === "undefined") return "IndexedDB not available.";
  if (!dbName) return listDatabases();

  const db = await openExisting(dbName);
  try {
    if (!storeName) return describeDb(db);
    if (!db.objectStoreNames.contains(storeName))
      return `DB "${dbName}" has no store "${storeName}". Stores: ${[...db.objectStoreNames].join(", ")}`;
    return await readStore({ db, name: storeName, limit });
  } finally {
    db.close();
  }
}

async function listDatabases(): Promise<string> {
  if (!indexedDB.databases) return "This browser does not allow listing DBs; pass {db} with the name.";
  const dbs = await indexedDB.databases();
  if (!dbs.length) return "IndexedDB: no databases.";
  const lines = await Promise.all(
    dbs.map(async ({ name, version }) => {
      if (!name) return "  (unnamed)";
      try {
        const db = await openExisting(name);
        try {
          return `  ${name} v${version}: ${await storeSummary(db)}`;
        } finally {
          db.close();
        }
      } catch (err) {
        return `  ${name} v${version}: could not open (${String(err)})`;
      }
    }),
  );
  return [`IndexedDB: ${dbs.length} DB(s). Details with {db}, records with {db, store}.`, ...lines].join("\n");
}

/** Opens an existing DB without creating or migrating it (aborts if it would trigger an upgrade). */
function openExisting(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name);
    req.onupgradeneeded = () => {
      req.transaction?.abort();
      reject(new Error(`DB "${name}" does not exist`));
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error(`Could not open "${name}"`));
    req.onblocked = () => reject(new Error(`"${name}" is blocked by another connection`));
  });
}

async function storeSummary(db: IDBDatabase): Promise<string> {
  const names = [...db.objectStoreNames];
  if (!names.length) return "no stores";
  const counts = await Promise.all(names.map((n) => countStore(db, n).catch(() => "?")));
  return names.map((n, i) => `${n} (${counts[i]})`).join(", ");
}

async function describeDb(db: IDBDatabase): Promise<string> {
  const names = [...db.objectStoreNames];
  if (!names.length) return `DB "${db.name}" v${db.version}: no stores.`;
  const tx = db.transaction(names, "readonly");
  const lines = await Promise.all(
    names.map(async (n) => {
      const store = tx.objectStore(n);
      const count = await requestPromise(store.count());
      const indexes = [...store.indexNames].map((i) => {
        const idx = store.index(i);
        return `${i}(${String(idx.keyPath)}${idx.unique ? ", unique" : ""})`;
      });
      return `  ${n}: ${count} record(s) · keyPath=${JSON.stringify(store.keyPath)}${store.autoIncrement ? " autoIncrement" : ""}${indexes.length ? ` · indexes: ${indexes.join(", ")}` : ""}`;
    }),
  );
  return [`DB "${db.name}" v${db.version}:`, ...lines].join("\n");
}

function countStore(db: IDBDatabase, name: string): Promise<number> {
  return requestPromise(db.transaction(name, "readonly").objectStore(name).count());
}

function readStore({ db, name, limit }: ReadStoreParams): Promise<string> {
  return new Promise((resolve, reject) => {
    const store = db.transaction(name, "readonly").objectStore(name);
    const rows: string[] = [];
    let total = 0;
    const countReq = store.count();
    countReq.onsuccess = () => (total = countReq.result);
    const cursorReq = store.openCursor();
    cursorReq.onerror = () => reject(cursorReq.error);
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (cursor && rows.length < limit) {
        const value = safeJson(cursor.value, { maxDepth: 4, maxString: RECORD_STRING_MAX, maxOutput: RECORD_VALUE_MAX });
        rows.push(`  [${JSON.stringify(toSafe(cursor.primaryKey))}] ${value}`);
        cursor.continue();
        return;
      }
      const more = total > rows.length ? ` (showing ${rows.length}; use limit for more)` : "";
      resolve([`${db.name}/${name}: ${total} record(s)${more}`, ...rows].join("\n"));
    };
  });
}

function requestPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// ---------- Cache Storage / Service Workers ----------

async function cacheStorage(limit: number): Promise<string> {
  if (typeof caches === "undefined") return "Cache Storage not available (requires a secure context).";
  const names = await caches.keys();
  if (!names.length) return "Cache Storage: empty.";
  const lines = await Promise.all(
    names.map(async (n) => {
      const keys = await (await caches.open(n)).keys();
      const urls = keys.slice(0, limit).map((r) => `    ${r.method} ${r.url}`);
      return [`  ${n}: ${keys.length} entr(ies)`, ...urls].join("\n");
    }),
  );
  return ["Cache Storage:", ...lines].join("\n");
}

async function serviceWorkers(): Promise<string> {
  if (!("serviceWorker" in navigator)) return "Service workers not available.";
  const regs = await navigator.serviceWorker.getRegistrations();
  if (!regs.length) return "No registered service workers.";
  const lines = regs.map((r) => {
    const sw = r.active ?? r.waiting ?? r.installing;
    const pending = r.waiting ? " · a new version is waiting" : "";
    return `  scope=${r.scope} · ${sw?.state ?? "?"} · ${sw?.scriptURL ?? "?"}${pending}`;
  });
  const controller = navigator.serviceWorker.controller ? "the page is controlled by a SW" : "the page is NOT controlled by a SW";
  return [`Service workers (${controller}):`, ...lines].join("\n");
}

// ---------- Summary ----------

async function overview(): Promise<string> {
  const cookieCount = document.cookie.split(";").filter((c) => c.trim()).length;
  const asyncSections = await Promise.all([
    indexedDb({ limit: 0 }).catch((e) => `IndexedDB: ${String(e)}`),
    cacheStorage(0).catch((e) => `Cache Storage: ${String(e)}`),
    serviceWorkers().catch((e) => `Service workers: ${String(e)}`),
    quota(),
  ]);
  const sections = [
    webStorageSummary("localStorage"),
    webStorageSummary("sessionStorage"),
    `visible cookies: ${cookieCount}`,
    ...asyncSections,
    "",
    "Details: storage {area: local|session|cookies|indexeddb|cache|serviceworkers, key?, db?, store?}",
  ];
  return sections.join("\n");
}

function webStorageSummary(name: "localStorage" | "sessionStorage"): string {
  const storage = safeStorage(name);
  if (!storage) return `${name}: not accessible`;
  const keys = storage.length ? ` (${storageKeys(storage).slice(0, SUMMARY_KEYS_SHOWN).join(", ")})` : "";
  return `${name}: ${storage.length} key(s)${keys}`;
}

async function quota(): Promise<string> {
  if (!navigator.storage?.estimate) return "";
  const { usage = 0, quota: total = 0 } = await navigator.storage.estimate();
  return `Storage usage: ${formatBytes(usage)} of ${formatBytes(total)}`;
}
