import { describe, it, expect, vi } from "vitest";
import "fake-indexeddb/auto";

const mocks = vi.hoisted(() => ({
  committed: [] as Array<(details: { frameId: number; url: string; timeStamp: number }) => void>,
  messages: [] as Array<(request: unknown) => unknown>,
}));

vi.mock("webextension-polyfill", () => ({
  default: {
    webNavigation: {
      onCommitted: {
        addListener: (fn: (details: { frameId: number; url: string; timeStamp: number }) => void) =>
          mocks.committed.push(fn),
      },
    },
    runtime: {
      onMessage: {
        addListener: (fn: (request: unknown) => unknown) => mocks.messages.push(fn),
      },
    },
  },
}));

import "../src/background/index";
import {
  setSettings,
  getMatchesForHosts,
  clearAllRecords,
  importRecords,
  clearMatchCache,
  getMatchCacheSize,
  isHostCached,
  upsertVisit,
  MATCH_CACHE_MAX_ENTRIES,
} from "../src/shared/storage";
import { LruCache } from "../src/shared/lru";
import { DEFAULT_SETTINGS, MAX_BATCH_LOOKUP, type MatchResult } from "../src/shared/types";


const flush = () => new Promise((resolve) => setTimeout(resolve, 25));

async function commit(details: { frameId: number; url: string; timeStamp: number }) {
  for (const listener of mocks.committed) listener(details);
  await flush();
}

async function send(request: unknown) {
  return (await mocks.messages[0](request)) as unknown;
}

describe("background navigation tracking", () => {
  it("registers listeners on load", () => {
    expect(mocks.committed.length).toBeGreaterThan(0);
    expect(mocks.messages.length).toBeGreaterThan(0);
  });

  it("ignores subframes (frameId !== 0)", async () => {
    await commit({ frameId: 3, url: "http://subframe-ignore.example:9000/", timeStamp: 100 });
    const stored = await getMatchesForHosts(["subframe-ignore.example"]);
    expect(stored[0].status).toBe("none");
  });

  it("ignores non-http(s) schemes", async () => {
    await commit({ frameId: 0, url: "ftp://ftp-ignore.example/file", timeStamp: 100 });
    const stored = await getMatchesForHosts(["ftp-ignore.example"]);
    expect(stored[0].status).toBe("none");
  });

  it("records public http/https visits on main frame", async () => {
    await commit({ frameId: 0, url: "http://15.161.185.20:84/", timeStamp: 1000 });
    const stored = await getMatchesForHosts(["15.161.185.20"]);
    expect(stored[0].status).toBe("exact-port");
    expect(stored[0].matchedPort).toBe(84);
    expect(stored[0].visitCount).toBe(1);
    expect(stored[0].lastVisited).toBe(1000);
  });

  it("filters private networks by default setting", async () => {
    await commit({ frameId: 0, url: "http://127.0.0.1:8080/admin", timeStamp: 2000 });
    const stored = await getMatchesForHosts(["127.0.0.1"]);
    expect(stored[0].status).toBe("none");
    expect(stored[0].visitCount).toBe(0);
  });

  it("records private networks when toggle enabled", async () => {
    await setSettings({ ...DEFAULT_SETTINGS, ignorePrivateNetworks: false });
    await commit({ frameId: 0, url: "http://127.0.0.1:8080/admin", timeStamp: 3000 });
    const stored = await getMatchesForHosts([{ hostname: "127.0.0.1", port: 8080 }]);
    expect(stored[0].status).toBe("exact-port");
    expect(stored[0].matchedPort).toBe(8080);
    expect(stored[0].visitCount).toBe(1);
    await setSettings(DEFAULT_SETTINGS);
  });

  it("records https default port 443", async () => {
    await commit({ frameId: 0, url: "https://background-port.example/secure", timeStamp: 4000 });
    const stored = await getMatchesForHosts(["background-port.example"]);
    expect(stored[0].status).toBe("exact-port");
    expect(stored[0].matchedPort).toBe(443);
  });
});

describe("background MATCH_HOSTS messages", () => {
  it("returns matches for batch hostnames", async () => {
    await commit({ frameId: 0, url: "http://15.161.185.20:84/", timeStamp: 1000 });
    const result = (await send({
      type: "MATCH_HOSTS",
      hostnames: ["15.161.185.20", "never-visited.example"],
    })) as Array<{ hostname: string; status: string }>;
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ hostname: "15.161.185.20", status: "exact-port" });
    expect(result[1]).toMatchObject({ hostname: "never-visited.example", status: "none" });
  });

  it("returns port-aware results for entries", async () => {
    const result = (await send({
      type: "MATCH_HOSTS",
      hostnames: [],
      entries: [{ hostname: "15.161.185.20", port: 8787 }],
    })) as Array<{ status: string; matchedPort: number | null }>;
    expect(result[0].status).toBe("same-host-diff-port");
    expect(result[0].matchedPort).toBe(84);
  });

  it("returns empty array for unrelated messages", async () => {
    const result = await send({ type: "UNKNOWN" });
    expect(result).toEqual([]);
    const invalid = await send(null);
    expect(invalid).toEqual([]);
  });
});

describe("LRU match cache", () => {
  it("evicts the least recently used entry when exceeding capacity", () => {
    const cache = new LruCache<string, number>(3);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.set("c", 3);
    expect(cache.get("a")).toBe(1); // a becomes most recently used
    cache.set("d", 4); // evicts b
    expect(cache.size).toBe(3);
    expect(cache.has("a")).toBe(true);
    expect(cache.has("b")).toBe(false);
    expect(cache.has("c")).toBe(true);
    expect(cache.has("d")).toBe(true);
    expect(cache.keys()).toEqual(["c", "a", "d"]);
    cache.set("a", 10); // refresh existing without growing
    expect(cache.size).toBe(3);
    expect(cache.get("a")).toBe(10);
  });

  it("rejects non-positive capacities", () => {
    expect(() => new LruCache<string, number>(0)).toThrow(RangeError);
    expect(() => new LruCache<string, number>(-1)).toThrow(RangeError);
    expect(() => new LruCache<string, number>(1.5)).toThrow(RangeError);
  });

  it("uses the bounded 1000-entry capacity and evicts oldest host records", async () => {
    expect(MATCH_CACHE_MAX_ENTRIES).toBe(1000);
    await clearAllRecords();
    clearMatchCache();
    const hostnames = Array.from(
      { length: MATCH_CACHE_MAX_ENTRIES + 1 },
      (_, i) => `lru-limit-${i}.example`
    );
    await getMatchesForHosts(hostnames);
    expect(getMatchCacheSize()).toBe(MATCH_CACHE_MAX_ENTRIES);
    expect(isHostCached(hostnames[0])).toBe(false);
    expect(isHostCached(hostnames[MATCH_CACHE_MAX_ENTRIES])).toBe(true);
    await clearAllRecords();
  });

  it("updates the cache on upsertVisit instead of serving stale none results", async () => {
    const host = "cache-upsert.example";
    await clearAllRecords();
    clearMatchCache();
    expect((await getMatchesForHosts([host]))[0].status).toBe("none");
    expect(isHostCached(host)).toBe(true);

    await upsertVisit(host, 84, 1000, "/");
    const matched = await getMatchesForHosts([{ hostname: host, port: 84 }]);
    expect(matched[0].status).toBe("exact-port");
    expect(matched[0].matchedPort).toBe(84);
    expect(matched[0].visitCount).toBe(1);
    expect(getMatchCacheSize()).toBeGreaterThan(0);
  });

  it("invalidates the cache on clearAllRecords, importRecords and settings changes", async () => {
    const host = "cache-invalidate.example";
    await clearAllRecords();
    clearMatchCache();

    await upsertVisit(host, 84, 1000, "/");
    await getMatchesForHosts([host]);
    expect(isHostCached(host)).toBe(true);

    await clearAllRecords();
    expect(getMatchCacheSize()).toBe(0);
    expect(isHostCached(host)).toBe(false);
    expect((await getMatchesForHosts([host]))[0].status).toBe("none");
    expect(isHostCached(host)).toBe(true); // negative entry cached again

    await importRecords([
      { hostname: host, ports: [8787], lastVisited: 2000, visitCount: 2, paths: ["/v1"] },
    ]);
    expect(isHostCached(host)).toBe(true);
    const imported = await getMatchesForHosts([{ hostname: host, port: 8787 }]);
    expect(imported[0].status).toBe("exact-port");
    expect(imported[0].matchedPort).toBe(8787);
    expect(imported[0].visitCount).toBe(2);

    await upsertVisit("settings-cache.example", 80, 1000, "/");
    await getMatchesForHosts(["settings-cache.example"]);
    expect(getMatchCacheSize()).toBeGreaterThan(0);
    await setSettings({ ...DEFAULT_SETTINGS, ignorePrivateNetworks: false });
    expect(getMatchCacheSize()).toBe(0);
    await setSettings(DEFAULT_SETTINGS);
    expect(getMatchCacheSize()).toBe(0);
  });

  it("handles INVALIDATE_CACHE messages from other extension contexts", async () => {
    await clearAllRecords();
    clearMatchCache();
    await upsertVisit("cache-message.example", 80, 1000, "/");
    await getMatchesForHosts(["cache-message.example"]);
    expect(getMatchCacheSize()).toBe(1);
    const response = await send({ type: "INVALIDATE_CACHE" });
    expect(response).toEqual({ ok: true });
    expect(getMatchCacheSize()).toBe(0);
  });
});

describe("Batch Lookup message (MATCH_HOSTS_BATCH)", () => {
  it("returns a map keyed by hostname and deduplicates hostnames", async () => {
    await clearAllRecords();
    clearMatchCache();
    await upsertVisit("15.161.185.20", 84, 1000, "/");
    await upsertVisit("15.161.185.20", 8787, 2000, "/v1");

    const map = (await send({
      type: "MATCH_HOSTS_BATCH",
      hostnames: [
        "15.161.185.20",
        "15.161.185.20",
        "NEVER.example",
        "  ",
        "",
      ],
    })) as Record<string, MatchResult>;

    expect(Object.keys(map).sort()).toEqual(["15.161.185.20", "never.example"]);
    expect(map["15.161.185.20"].status).toBe("same-host-diff-port");
    expect(map["15.161.185.20"].matchedPort).toBe(84);
    expect(map["15.161.185.20"].otherPorts).toEqual([8787]);
    expect(map["never.example"].status).toBe("none");
  });

  it("returns port-aware results keyed by hostname#port and matches direct IndexedDB results", async () => {
    await clearAllRecords();
    clearMatchCache();
    await upsertVisit("15.161.185.20", 84, 1000, "/");
    await upsertVisit("15.161.185.20", 8787, 2000, "/v1");

    const entries = [
      { hostname: "15.161.185.20", port: 84 },
      { hostname: "15.161.185.20", port: 8787 },
      { hostname: "15.161.185.20", port: 84 },
      { hostname: "missing.example", port: 443 },
    ];
    const map = (await send({
      type: "MATCH_HOSTS_BATCH",
      entries,
    })) as Record<string, MatchResult>;

    expect(Object.keys(map).sort()).toEqual([
      "15.161.185.20#84",
      "15.161.185.20#8787",
      "missing.example#443",
    ]);
    expect(map["15.161.185.20#84"].status).toBe("exact-port");
    expect(map["15.161.185.20#84"].matchedPort).toBe(84);
    expect(map["15.161.185.20#8787"].status).toBe("exact-port");
    expect(map["15.161.185.20#8787"].matchedPort).toBe(8787);
    expect(map["missing.example#443"].status).toBe("none");

    const direct = await getMatchesForHosts([
      { hostname: "15.161.185.20", port: 84 },
      { hostname: "15.161.185.20", port: 8787 },
    ]);
    expect(map["15.161.185.20#84"]).toEqual(direct[0]);
    expect(map["15.161.185.20#8787"]).toEqual(direct[1]);
  });

  it("caps batch lookups at MAX_BATCH_LOOKUP and supports BATCH_LOOKUP alias", async () => {
    await clearAllRecords();
    clearMatchCache();
    const hostnames = Array.from(
      { length: MAX_BATCH_LOOKUP + 5 },
      (_, i) => `batch-cap-${i}.example`
    );
    const map = (await send({
      type: "BATCH_LOOKUP",
      hostnames,
    })) as Record<string, MatchResult>;
    expect(Object.keys(map)).toHaveLength(MAX_BATCH_LOOKUP);
    expect(map[hostnames[0]]).toBeDefined();
    expect(map[hostnames[MAX_BATCH_LOOKUP]]).toBeUndefined();
  });

  it("keeps backward compatibility for single MATCH_HOSTS array responses", async () => {
    await clearAllRecords();
    clearMatchCache();
    await upsertVisit("legacy.example", 8080, 1000, "/");

    const arrayResult = (await send({
      type: "MATCH_HOSTS",
      hostnames: ["legacy.example"],
    })) as MatchResult[];
    expect(Array.isArray(arrayResult)).toBe(true);
    expect(arrayResult[0]).toMatchObject({ hostname: "legacy.example", status: "exact-port" });

    const singlePort = (await send({
      type: "MATCH_HOSTS",
      hostnames: [],
      entries: [{ hostname: "legacy.example", port: 8080 }],
    })) as MatchResult[];
    expect(Array.isArray(singlePort)).toBe(true);
    expect(singlePort[0]).toMatchObject({ hostname: "legacy.example", status: "exact-port" });
  });
});

describe("default ports and cache race behavior", () => {
  it("records http default port 80 and matches through MATCH_HOSTS_BATCH", async () => {
    await clearAllRecords();
    clearMatchCache();
    await commit({ frameId: 0, url: "http://bg-default80.example/path", timeStamp: 5000 });
    const map = (await send({
      type: "MATCH_HOSTS_BATCH",
      entries: [{ hostname: "bg-default80.example", port: 80 }],
    })) as Record<string, MatchResult>;
    expect(map["bg-default80.example#80"]).toMatchObject({
      status: "exact-port",
      matchedPort: 80,
      lastVisited: 5000,
    });
  });

  it("does not let an in-flight negative cache read overwrite a fresh upsert", async () => {
    await clearAllRecords();
    clearMatchCache();
    const host = "cache-race.example";
    const readPromise = getMatchesForHosts([{ hostname: host, port: 84 }]);
    await upsertVisit(host, 84, 1000, "/");
    await readPromise;
    const after = await getMatchesForHosts([{ hostname: host, port: 84 }]);
    expect(after[0].status).toBe("exact-port");
    expect(after[0].matchedPort).toBe(84);
  });
});