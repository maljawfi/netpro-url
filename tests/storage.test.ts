import { describe, it, expect, beforeEach } from "vitest";
import "fake-indexeddb/auto";
import {
  upsertVisit,
  getRecord,
  exportRecords,
  clearAllRecords,
  getMatchesForHosts,
  isValidRecord,
  importRecords,
  MAX_PATHS_PER_RECORD,
  MAX_PATH_LENGTH,
} from "../src/shared/storage";

beforeEach(async () => {
  await clearAllRecords();
});

describe("upsertVisit per-hostname lock", () => {
  it("serializes concurrent upserts for the same hostname without losing increments", async () => {
    const host = "concurrent-lock.example";
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => upsertVisit(host, 8080, 1000 + i, `/p${i}`))
    );
    const record = await getRecord(host);
    expect(record?.visitCount).toBe(20);
    expect(record?.ports).toEqual([8080]);
    expect(record?.paths).toHaveLength(20);
  });

  it("serializes concurrent upserts across different ports for the same hostname", async () => {
    const host = "concurrent-ports.example";
    const ports = Array.from({ length: 12 }, (_, i) => 8000 + i);
    await Promise.all(ports.map((port, i) => upsertVisit(host, port, 1000 + i)));
    const record = await getRecord(host);
    expect(record?.visitCount).toBe(12);
    expect(record?.ports).toEqual(ports.sort((a, b) => a - b));
  });

  it("keeps paths capped at the configured bound", async () => {
    const host = "many-paths.example";
    for (let i = 0; i < MAX_PATHS_PER_RECORD + 10; i++) {
      await upsertVisit(host, 80, 1000 + i, `/path-${i}`);
    }
    const record = await getRecord(host);
    expect(record?.paths).toHaveLength(MAX_PATHS_PER_RECORD);
    expect(record?.paths[0]).toBe("/path-10");
    expect(record?.paths[record.paths.length - 1]).toBe(
      `/path-${MAX_PATHS_PER_RECORD + 9}`
    );
  });
});

describe("match metadata for tooltips", () => {
  it("returns all recorded ports and paths alongside match status", async () => {
    await upsertVisit("15.161.185.20", 84, 1000, "/");
    await upsertVisit("15.161.185.20", 8787, 2000, "/v1");
    const matches = await getMatchesForHosts([{ hostname: "15.161.185.20", port: 8787 }]);
    expect(matches[0].status).toBe("exact-port");
    expect(matches[0].ports).toEqual([84, 8787]);
    expect(matches[0].paths).toEqual(["/", "/v1"]);
  });
});

describe("isValidRecord bounds", () => {
  const base = { hostname: "good.example", lastVisited: 1000, visitCount: 1, ports: [80], paths: [] };

  it("accepts a well-formed record", () => {
    expect(isValidRecord(base)).toBe(true);
  });

  it("rejects bad hostnames", () => {
    expect(isValidRecord({ ...base, hostname: "" })).toBe(false);
    expect(isValidRecord({ ...base, hostname: "has space.example" })).toBe(false);
    expect(isValidRecord({ ...base, hostname: "evil<script>.example" })).toBe(false);
    expect(isValidRecord({ ...base, hostname: "[::1]" })).toBe(false);
    expect(isValidRecord({ ...base, hostname: "a".repeat(256) })).toBe(false);
  });

  it("rejects bad timestamps", () => {
    expect(isValidRecord({ ...base, lastVisited: -1 })).toBe(false);
    expect(isValidRecord({ ...base, lastVisited: Number.NaN })).toBe(false);
    expect(isValidRecord({ ...base, lastVisited: Number.POSITIVE_INFINITY })).toBe(false);
    expect(isValidRecord({ ...base, lastVisited: "1000" })).toBe(false);
  });

  it("rejects bad visit counts", () => {
    expect(isValidRecord({ ...base, visitCount: -1 })).toBe(false);
    expect(isValidRecord({ ...base, visitCount: 1.5 })).toBe(false);
    expect(isValidRecord({ ...base, visitCount: 2_000_000_000 })).toBe(false);
  });

  it("rejects bad port arrays", () => {
    expect(isValidRecord({ ...base, ports: "80" })).toBe(false);
    expect(isValidRecord({ ...base, ports: [65536] })).toBe(false);
    expect(isValidRecord({ ...base, ports: [-1] })).toBe(false);
    expect(isValidRecord({ ...base, ports: [80.5] })).toBe(false);
    expect(
      isValidRecord({ ...base, ports: Array.from({ length: 257 }, () => 80) })
    ).toBe(false);
  });

  it("rejects bad paths arrays and oversized paths", () => {
    expect(isValidRecord({ ...base, paths: "not-array" })).toBe(false);
    expect(
      isValidRecord({ ...base, paths: Array.from({ length: MAX_PATHS_PER_RECORD + 1 }, () => "/") })
    ).toBe(false);
    expect(isValidRecord({ ...base, paths: ["/" + "a".repeat(MAX_PATH_LENGTH)] })).toBe(false);
    expect(isValidRecord({ ...base, paths: [123] })).toBe(false);
    expect(isValidRecord({ ...base, paths: null })).toBe(false);
  });
});

describe("import sanitization and clearAllRecords", () => {
  it("sanitizes ports/paths and rejects extras when storing", async () => {
    const result = await importRecords([
      {
        hostname: "SANITIZE.example",
        lastVisited: 5000,
        visitCount: 3,
        ports: [443, 80, 443],
        paths: ["/a", "/b"],
        extra: "drop-me",
      },
    ]);
    expect(result).toEqual({ imported: 1, rejected: 0 });
    const records = await exportRecords();
    expect(records).toHaveLength(1);
    expect(records[0].hostname).toBe("sanitize.example");
    expect(records[0].ports).toEqual([80, 443]);
    expect("extra" in (records[0] as unknown as Record<string, unknown>)).toBe(false);
  });

  it("clears all stored records", async () => {
    await upsertVisit("a.example", 80, 1);
    await upsertVisit("b.example", 80, 2);
    expect(await exportRecords()).toHaveLength(2);
    await clearAllRecords();
    expect(await exportRecords()).toHaveLength(0);
  });
});