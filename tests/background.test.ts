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
import { setSettings, getMatchesForHosts } from "../src/shared/storage";
import { DEFAULT_SETTINGS } from "../src/shared/types";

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
    await setSettings({ ignorePrivateNetworks: false, stripTrackingParams: true });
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