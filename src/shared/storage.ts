import type { HostRecord, TrackerSettings, MatchResult, MatchStatus, MatchQuery } from "./types";
import { DEFAULT_SETTINGS } from "./types";
import { LruCache } from "./lru";

const DB_NAME = "ip-visit-tracker";
const DB_VERSION = 1;
const HOSTS_STORE = "hosts";
const SETTINGS_STORE = "settings";

export const MAX_IMPORT_RECORDS = 10_000;
export const MAX_HOSTNAME_LENGTH = 255;
export const MAX_PORTS_PER_RECORD = 256;
export const MAX_PATHS_PER_RECORD = 100;
export const MAX_PATH_LENGTH = 2048;
export const MAX_VISIT_COUNT = 1_000_000_000;
export const MAX_TIMESTAMP = 8.64e15;
const HOSTNAME_PATTERN = /^[a-z0-9._:-]+$/i;

export const MATCH_CACHE_MAX_ENTRIES = 1000;
const hostRecordCache = new LruCache<string, HostRecord | null>(MATCH_CACHE_MAX_ENTRIES);

export function getMatchCacheSize(): number {
  return hostRecordCache.size;
}

let cacheVersion = 0;

function cacheSet(hostname: string, value: HostRecord | null): void {
  cacheVersion += 1;
  hostRecordCache.set(hostname, value);
}

function cacheClear(): void {
  cacheVersion += 1;
  hostRecordCache.clear();
}

export function clearMatchCache(): void {
  cacheClear();
}

export function isHostCached(hostname: string): boolean {
  return hostRecordCache.has(hostname);
}

let dbPromise: Promise<IDBDatabase> | null = null;

export function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(HOSTS_STORE)) {
        const store = db.createObjectStore(HOSTS_STORE, { keyPath: "hostname" });
        store.createIndex("lastVisited", "lastVisited", { unique: false });
      }
      if (!db.objectStoreNames.contains(SETTINGS_STORE)) {
        db.createObjectStore(SETTINGS_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return dbPromise;
}

function tx<T>(
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(storeName, mode);
        const request = fn(transaction.objectStore(storeName));
        transaction.oncomplete = () => resolve(request.result);
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
      })
  );
}

export async function getRecord(hostname: string): Promise<HostRecord | undefined> {
  return tx<HostRecord | undefined>(HOSTS_STORE, "readonly", (store) =>
    store.get(hostname) as IDBRequest<HostRecord | undefined>
  );
}

export async function getRecordCached(hostname: string): Promise<HostRecord | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (hostRecordCache.has(hostname)) {
      return hostRecordCache.get(hostname) ?? undefined;
    }
    const versionBeforeRead = cacheVersion;
    const record = await getRecord(hostname);
    if (hostRecordCache.has(hostname)) {
      return hostRecordCache.get(hostname) ?? undefined;
    }
    if (versionBeforeRead === cacheVersion) {
      cacheSet(hostname, record ?? null);
      return record;
    }
  }
  return getRecord(hostname);
}

const hostLocks = new Map<string, Promise<void>>();

function withHostLock<T>(hostname: string, task: () => Promise<T>): Promise<T> {
  const previous = hostLocks.get(hostname) ?? Promise.resolve();
  const result = previous.catch(() => undefined).then(task);
  const settled = result.then(
    () => undefined,
    () => undefined
  );
  hostLocks.set(hostname, settled);
  void settled.then(() => {
    if (hostLocks.get(hostname) === settled) hostLocks.delete(hostname);
  });
  return result;
}

export async function upsertVisit(
  hostname: string,
  port: number,
  now: number = Date.now(),
  path?: string
): Promise<void> {
  await withHostLock(hostname, async () => {
    const existing = await getRecord(hostname);
    const record: HostRecord = existing
      ? {
          ...existing,
          lastVisited: now,
          visitCount: existing.visitCount + 1,
          ports: existing.ports.includes(port)
            ? existing.ports
            : [...existing.ports, port].sort((a, b) => a - b),
          paths:
            path && !(existing.paths ?? []).includes(path)
              ? [...(existing.paths ?? []), path].slice(-MAX_PATHS_PER_RECORD)
              : existing.paths ?? [],
        }
      : { hostname, lastVisited: now, visitCount: 1, ports: [port], paths: path ? [path] : [] };
    await tx(HOSTS_STORE, "readwrite", (store) => store.put(record));
    cacheSet(hostname, record);
  });
}

export function deriveStatus(
  record: HostRecord | undefined,
  queryPort?: number
): {
  status: MatchStatus;
  matchedPort: number | null;
  otherPorts: number[];
} {
  if (!record || record.ports.length === 0) {
    return { status: "none", matchedPort: null, otherPorts: [] };
  }
  const ports = record.ports;
  if (typeof queryPort === "number" && Number.isFinite(queryPort)) {
    if (ports.includes(queryPort)) {
      return {
        status: "exact-port",
        matchedPort: queryPort,
        otherPorts: ports.filter((p) => p !== queryPort),
      };
    }
    return {
      status: "same-host-diff-port",
      matchedPort: ports[0],
      otherPorts: ports.filter((p) => p !== ports[0]),
    };
  }
  if (ports.length === 1) {
    return { status: "exact-port", matchedPort: ports[0], otherPorts: [] };
  }
  return { status: "same-host-diff-port", matchedPort: ports[0], otherPorts: ports.slice(1) };
}

export async function getMatchesForHosts(queries: MatchQuery[] | string[]): Promise<MatchResult[]> {
  const normalized: MatchQuery[] = [];
  const seen = new Set<string>();
  for (const q of queries) {
    const query: MatchQuery = typeof q === "string" ? { hostname: q } : q;
    if (!query || typeof query.hostname !== "string" || query.hostname.length === 0) continue;
    const key = `${query.hostname}\u0000${query.port ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(query);
  }
  const results: MatchResult[] = [];
  for (const query of normalized) {
    const record = await getRecordCached(query.hostname);
    const derived = deriveStatus(record, query.port);
    results.push({
      hostname: query.hostname,
      status: derived.status,
      matchedPort: derived.matchedPort,
      otherPorts: derived.otherPorts,
      visitCount: record?.visitCount ?? 0,
      lastVisited: record?.lastVisited ?? null,
      ports: record?.ports ?? [],
      paths: record?.paths ?? [],
    });
  }
  return results;
}

export async function exportRecords(): Promise<HostRecord[]> {
  return tx<HostRecord[]>(HOSTS_STORE, "readonly", (store) =>
    store.getAll() as IDBRequest<HostRecord[]>
  );
}

function isBoundedString(value: unknown, maxLength: number): value is string {
  return typeof value === "string" && value.length <= maxLength;
}

export function isValidRecord(raw: unknown): raw is HostRecord {
  if (typeof raw !== "object" || raw === null) return false;
  const r = raw as Record<string, unknown>;
  if (!isBoundedString(r.hostname, MAX_HOSTNAME_LENGTH)) return false;
  if (r.hostname.length === 0) return false;
  if (!HOSTNAME_PATTERN.test(r.hostname)) return false;
  if (
    typeof r.lastVisited !== "number" ||
    !Number.isFinite(r.lastVisited) ||
    r.lastVisited < 0 ||
    r.lastVisited > MAX_TIMESTAMP
  )
    return false;
  if (
    typeof r.visitCount !== "number" ||
    !Number.isInteger(r.visitCount) ||
    r.visitCount < 0 ||
    r.visitCount > MAX_VISIT_COUNT
  )
    return false;
  if (!Array.isArray(r.ports) || r.ports.length > MAX_PORTS_PER_RECORD) return false;
  if (
    !r.ports.every(
      (p: unknown) => typeof p === "number" && Number.isInteger(p) && p >= 0 && p <= 65535
    )
  )
    return false;
  if (r.paths !== undefined) {
    if (!Array.isArray(r.paths) || r.paths.length > MAX_PATHS_PER_RECORD) return false;
    if (!r.paths.every((p: unknown) => isBoundedString(p, MAX_PATH_LENGTH))) return false;
  }
  return true;
}

function sanitizeRecord(raw: HostRecord): HostRecord {
  return {
    hostname: raw.hostname.toLowerCase(),
    lastVisited: raw.lastVisited,
    visitCount: raw.visitCount,
    ports: [...new Set(raw.ports)].sort((a, b) => a - b),
    paths: Array.isArray(raw.paths) ? raw.paths.slice(-MAX_PATHS_PER_RECORD) : [],
  };
}

export async function importRecords(
  records: unknown
): Promise<{ imported: number; rejected: number }> {
  if (!Array.isArray(records)) {
    throw new TypeError("Invalid import: expected an array of host records");
  }
  if (records.length > MAX_IMPORT_RECORDS) {
    throw new RangeError(`Invalid import: at most ${MAX_IMPORT_RECORDS} records allowed`);
  }
  let imported = 0;
  let rejected = 0;
  const db = await openDb();
  for (const raw of records) {
    if (isValidRecord(raw)) {
      const clean = sanitizeRecord(raw);
      await new Promise<void>((resolve, reject) => {
        const transaction = db.transaction(HOSTS_STORE, "readwrite");
        transaction.objectStore(HOSTS_STORE).put(clean);
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
      });
      cacheSet(clean.hostname, clean);
      imported++;
    } else {
      rejected++;
    }
  }
  return { imported, rejected };
}

export async function clearAllRecords(): Promise<void> {
  await tx(HOSTS_STORE, "readwrite", (store) => store.clear());
  cacheClear();
}

export async function getSettings(): Promise<TrackerSettings> {
  try {
    const db = await openDb();
    return await new Promise<TrackerSettings>((resolve) => {
      const transaction = db.transaction(SETTINGS_STORE, "readonly");
      const request = transaction.objectStore(SETTINGS_STORE).get("current");
      request.onsuccess = () => {
        const value = request.result;
        if (value && typeof value === "object") {
          const merged = { ...DEFAULT_SETTINGS, ...(value as Partial<TrackerSettings>) };
          if (merged.theme !== "auto" && merged.theme !== "dark" && merged.theme !== "light") {
            merged.theme = DEFAULT_SETTINGS.theme;
          }
          resolve(merged);
        } else {
          resolve(DEFAULT_SETTINGS);
        }
      };
      request.onerror = () => resolve(DEFAULT_SETTINGS);
    });
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export async function setSettings(settings: TrackerSettings): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction(SETTINGS_STORE, "readwrite");
    transaction.objectStore(SETTINGS_STORE).put(settings, "current");
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
  cacheClear();
}