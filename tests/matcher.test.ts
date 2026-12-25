import { describe, it, expect, beforeEach } from "vitest";
import "fake-indexeddb/auto";
import { isPrivateHost, shouldTrackHost } from "../src/shared/private-ip";
import { normalizeUrl } from "../src/shared/normalize";
import { upsertVisit, getMatchesForHosts, exportRecords, importRecords } from "../src/shared/storage";
import type { HostRecord } from "../src/shared/types";

describe("isPrivateHost - IPv4", () => {
  it("detects loopback 127.0.0.0/8", () => {
    expect(isPrivateHost("127.0.0.1")).toBe(true);
    expect(isPrivateHost("127.1.2.3")).toBe(true);
    expect(isPrivateHost("128.0.0.1")).toBe(false);
  });

  it("detects RFC1918 10.0.0.0/8", () => {
    expect(isPrivateHost("10.0.0.1")).toBe(true);
    expect(isPrivateHost("10.255.255.255")).toBe(true);
    expect(isPrivateHost("11.0.0.1")).toBe(false);
  });

  it("detects RFC1918 172.16.0.0/12", () => {
    expect(isPrivateHost("172.16.0.1")).toBe(true);
    expect(isPrivateHost("172.31.255.255")).toBe(true);
    expect(isPrivateHost("172.15.0.1")).toBe(false);
    expect(isPrivateHost("172.32.0.1")).toBe(false);
  });

  it("detects RFC1918 192.168.0.0/16", () => {
    expect(isPrivateHost("192.168.0.1")).toBe(true);
    expect(isPrivateHost("192.168.255.255")).toBe(true);
    expect(isPrivateHost("192.169.0.1")).toBe(false);
  });

  it("detects link-local 169.254.0.0/16", () => {
    expect(isPrivateHost("169.254.0.1")).toBe(true);
    expect(isPrivateHost("169.254.255.255")).toBe(true);
    expect(isPrivateHost("169.253.0.1")).toBe(false);
  });

  it("allows public IPs", () => {
    expect(isPrivateHost("8.8.8.8")).toBe(false);
    expect(isPrivateHost("15.161.185.20")).toBe(false);
  });

  it("rejects malformed IPv4", () => {
    expect(isPrivateHost("1.2.3")).toBe(false);
    expect(isPrivateHost("1.2.3.4.5")).toBe(false);
    expect(isPrivateHost("256.1.1.1")).toBe(false);
  });
});

describe("isPrivateHost - IPv6", () => {
  it("detects loopback ::1", () => {
    expect(isPrivateHost("::1")).toBe(true);
    expect(isPrivateHost("0:0:0:0:0:0:0:1")).toBe(true);
  });

  it("detects unspecified ::", () => {
    expect(isPrivateHost("::")).toBe(true);
    expect(isPrivateHost("0:0:0:0:0:0:0:0")).toBe(true);
  });

  it("detects link-local fe80::/10", () => {
    expect(isPrivateHost("fe80::1")).toBe(true);
    expect(isPrivateHost("febf::1")).toBe(true);
    expect(isPrivateHost("fec0::1")).toBe(false);
    expect(isPrivateHost("ff00::1")).toBe(false);
  });

  it("detects v4-mapped addresses", () => {
    expect(isPrivateHost("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateHost("::ffff:10.0.0.1")).toBe(true);
    expect(isPrivateHost("::ffff:8.8.8.8")).toBe(false);
  });

  it("allows global IPv6", () => {
    expect(isPrivateHost("2001:db8::1")).toBe(false);
    expect(isPrivateHost("2606:4700:4700::1111")).toBe(false);
  });
});

describe("shouldTrackHost", () => {
  it("filters private hosts when ignorePrivateNetworks is true", () => {
    expect(shouldTrackHost("127.0.0.1", true)).toBe(false);
    expect(shouldTrackHost("10.0.0.1", true)).toBe(false);
    expect(shouldTrackHost("15.161.185.20", true)).toBe(true);
  });

  it("includes all hosts when ignorePrivateNetworks is false", () => {
    expect(shouldTrackHost("127.0.0.1", false)).toBe(true);
    expect(shouldTrackHost("10.0.0.1", false)).toBe(true);
    expect(shouldTrackHost("15.161.185.20", false)).toBe(true);
  });
});

describe("storage and matching integration", () => {
  let testCounter = 0;

  beforeEach(() => {
    testCounter++;
  });

  it("tracks visits and matches exact port", async () => {
    const host = `test-${testCounter}.example`;
    await upsertVisit(host, 84, 1000, "/");
    const matches = await getMatchesForHosts([host]);
    expect(matches).toHaveLength(1);
    expect(matches[0].hostname).toBe(host);
    expect(matches[0].status).toBe("exact-port");
    expect(matches[0].matchedPort).toBe(84);
    expect(matches[0].otherPorts).toEqual([]);
    expect(matches[0].visitCount).toBe(1);
  });

  it("tracks different ports on same host", async () => {
    const host = `multiport-${testCounter}.example`;
    await upsertVisit(host, 84, 1000, "/");
    await upsertVisit(host, 8787, 2000, "/v1");
    const matches = await getMatchesForHosts([host]);
    expect(matches).toHaveLength(1);
    expect(matches[0].status).toBe("same-host-diff-port");
    expect(matches[0].matchedPort).toBe(84);
    expect(matches[0].otherPorts).toEqual([8787]);
    expect(matches[0].visitCount).toBe(2);
  });

  it("returns none for unknown hosts", async () => {
    const matches = await getMatchesForHosts([`unknown-${testCounter}.example`]);
    expect(matches).toHaveLength(1);
    expect(matches[0].status).toBe("none");
    expect(matches[0].visitCount).toBe(0);
  });

  it("handles empty and duplicate hostnames", async () => {
    const host = `dedupe-${testCounter}.example`;
    await upsertVisit(host, 80, 1000);
    const matches = await getMatchesForHosts([host, host, ""]);
    expect(matches).toHaveLength(1);
  });

  it("exports and imports records", async () => {
    const host = `import-${testCounter}.example`;
    await upsertVisit(host, 8080, 1000, "/api");
    const allExported = await exportRecords();
    const record = allExported.find((r: HostRecord) => r.hostname === host);
    expect(record).toBeDefined();
    expect(record?.hostname).toBe(host);

    const result = await importRecords([record!]);
    expect(result.imported).toBe(1);
    expect(result.rejected).toBe(0);
  });

  it("rejects malformed imports", async () => {
    const invalid = [
      { hostname: "good.local", ports: [80], lastVisited: 1000, visitCount: 1 },
      { hostname: "", ports: [80], lastVisited: 1000, visitCount: 1 },
      { ports: [80], lastVisited: 1000, visitCount: 1 },
      { hostname: "bad.local", ports: "not-array", lastVisited: 1000, visitCount: 1 },
    ];
    const result = await importRecords(invalid);
    expect(result.imported).toBe(1);
    expect(result.rejected).toBe(3);
  });

  it("rejects non-array import", async () => {
    await expect(() => importRecords(null as unknown as HostRecord[])).rejects.toThrow(TypeError);
  });
});

describe("integration: normalize + match scenario from AGENTS.md", () => {
  it("matches http://15.161.185.20:84/ vs http://15.161.185.20:8787/v1", async () => {
    const url1 = normalizeUrl("http://15.161.185.20:84/", true);
    const url2 = normalizeUrl("http://15.161.185.20:8787/v1", true);

    expect(url1?.hostname).toBe("15.161.185.20");
    expect(url1?.port).toBe(84);
    expect(url2?.hostname).toBe("15.161.185.20");
    expect(url2?.port).toBe(8787);

    await upsertVisit(url1!.hostname, url1!.port, 1000, url1!.pathname);
    const matches = await getMatchesForHosts([{ hostname: url2!.hostname, port: url2!.port }]);
    expect(matches).toHaveLength(1);
    expect(matches[0].status).toBe("same-host-diff-port");
    expect(matches[0].matchedPort).toBe(84);
    expect(matches[0].otherPorts).toEqual([]);
  });

  it("returns exact-port when querying the visited port", async () => {
    const url1 = normalizeUrl("http://15.161.185.20:84/", true);
    const matches = await getMatchesForHosts([{ hostname: url1!.hostname, port: 84 }]);
    expect(matches[0].status).toBe("exact-port");
    expect(matches[0].matchedPort).toBe(84);
    expect(matches[0].otherPorts).toEqual([]);
  });

  it("returns exact-port with otherPorts when host has multiple ports", async () => {
    await upsertVisit("multi.example", 84, 1000);
    await upsertVisit("multi.example", 8787, 2000);
    const matches = await getMatchesForHosts([{ hostname: "multi.example", port: 84 }]);
    expect(matches[0].status).toBe("exact-port");
    expect(matches[0].matchedPort).toBe(84);
    expect(matches[0].otherPorts).toEqual([8787]);
  });
});