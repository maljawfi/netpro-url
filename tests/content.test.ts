// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, beforeAll, afterEach } from "vitest";
import "fake-indexeddb/auto";
import { matchLookupKey, type MatchResult } from "../src/shared/types";
import { normalizeUrl } from "../src/shared/normalize";
import {
  clearAllRecords,
  clearMatchCache,
  getMatchesForHosts,
  upsertVisit,
} from "../src/shared/storage";

const mocks = vi.hoisted(() => ({
  sendMessage: vi.fn(),
}));

vi.mock("webextension-polyfill", () => ({
  default: { runtime: { sendMessage: mocks.sendMessage } },
}));

type ContentModule = typeof import("../src/content/search-injector");
let mod: ContentModule;

beforeAll(async () => {
  (globalThis as Record<string, unknown>).__IP_TRACKER_DISABLE_AUTO_INIT__ = true;
  mod = await import("../src/content/search-injector");
});

beforeEach(() => {
  document.body.innerHTML = "";
  mocks.sendMessage.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

const flushIdle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function result(partial: Partial<MatchResult> & { hostname: string }): MatchResult {
  return {
    status: "none",
    matchedPort: null,
    otherPorts: [],
    visitCount: 0,
    lastVisited: null,
    ports: [],
    paths: [],
    ...partial,
  };
}

function expectGoogleIconBadge(
  badge: HTMLElement | null,
  kind: "exact" | "warn",
  portText?: string
): void {
  expect(badge).not.toBeNull();
  if (!badge) return;
  expect(badge.hasAttribute(mod.BADGE_ATTR)).toBe(true);
  expect(badge.getAttribute("data-ip-tracker-kind")).toBe(kind);
  expect(badge.getAttribute("data-ip-tracker-icon")).toBe("1");
  expect(badge.getAttribute("role")).toBe("button");
  expect(badge.getAttribute("tabindex")).toBe("0");
  expect(badge.querySelector("svg")).not.toBeNull();
  expect(badge.textContent).toBe("");
  const summary = badge.getAttribute("aria-label") ?? "";
  expect(summary).toContain("آخر زيارة");
  expect(summary).toContain("عدد الزيارات");
  if (portText) {
    expect(summary).toContain(portText);
    expect(badge.title).toContain(portText);
  }
}

function buildSearchDom(): void {
  document.body.innerHTML = `
    <div id="search">
      <a id="a84" href="http://15.161.185.20:84/">84 result</a>
      <a id="a8787" href="http://15.161.185.20:8787/v1">8787 result</a>
      <a id="aipv6" href="http://[2001:db8::1]:8080/ipv6">ipv6 result</a>
      <a id="ainternal" href="https://www.google.com/search?q=internal">internal</a>
      <a id="aredirect" href="https://www.google.com/url?q=http://15.161.185.20:84/&sa=U">redirect</a>
      <a id="ajs" href="javascript:alert(1)">js</a>
    </div>
  `;
}

describe("extractTargetUrl", () => {
  it("extracts hostname and explicit port for IPv4 URL", () => {
    expect(mod.extractTargetUrl("http://15.161.185.20:8787/v1", "www.google.com")).toEqual({
      hostname: "15.161.185.20",
      port: 8787,
    });
  });

  it("extracts IPv6 hostname without brackets and keeps port", () => {
    expect(mod.extractTargetUrl("http://[2001:db8::1]:8080/ipv6", "www.google.com")).toEqual({
      hostname: "2001:db8::1",
      port: 8080,
    });
  });

  it("uses default ports for http/https", () => {
    expect(mod.extractTargetUrl("https://example.com/path", "www.bing.com")).toEqual({
      hostname: "example.com",
      port: 443,
    });
    expect(mod.extractTargetUrl("http://example.com/path", "www.bing.com")).toEqual({
      hostname: "example.com",
      port: 80,
    });
  });

  it("resolves google redirect q parameter to target URL", () => {
    expect(
      mod.extractTargetUrl(
        "https://www.google.com/url?q=http://15.161.185.20:84/&sa=U",
        "www.google.com"
      )
    ).toEqual({ hostname: "15.161.185.20", port: 84 });
  });

  it("rejects internal search engine links and non-http schemes", () => {
    expect(mod.extractTargetUrl("https://www.google.com/search?q=foo", "www.google.com")).toBeNull();
    expect(mod.extractTargetUrl("javascript:alert(1)", "www.google.com")).toBeNull();
    expect(mod.extractTargetUrl("mailto:test@example.com", "www.google.com")).toBeNull();
    expect(mod.extractTargetUrl("not a url", "www.google.com")).toBeNull();
  });
});

describe("collectLinkTargets", () => {
  it("collects result links, decodes redirects, skips internal and javascript links", () => {
    buildSearchDom();
    const targets = mod.collectLinkTargets(document, "www.google.com");
    const values = targets.map((t) => `${t.hostname}:${t.port}`);
    expect(values).toContain("15.161.185.20:84");
    expect(values).toContain("15.161.185.20:8787");
    expect(values).toContain("2001:db8::1:8080");
    // a84 + aredirect both resolve to the same host/port pair
    expect(values.filter((v) => v === "15.161.185.20:84")).toHaveLength(2);
    const ids = targets.map((t) => t.anchor.id);
    expect(ids).not.toContain("ainternal");
    expect(ids).not.toContain("ajs");
  });
});

describe("scanAndAnnotate badge injection", () => {
  it("injects exact-port and different-port badges with tooltips and markers", async () => {
    buildSearchDom();
    const send = vi.fn(async (entries: Array<{ hostname: string; port?: number }>) =>
      entries.map((entry) => {
        if (entry.hostname === "15.161.185.20" && entry.port === 84) {
          return result({
            hostname: entry.hostname,
            status: "exact-port",
            matchedPort: 84,
            visitCount: 2,
            lastVisited: 1710000000000,
            ports: [84],
            paths: ["/", "/v1"],
          });
        }
        if (entry.hostname === "15.161.185.20" && entry.port === 8787) {
          return result({
            hostname: entry.hostname,
            status: "same-host-diff-port",
            matchedPort: 84,
            visitCount: 2,
            lastVisited: 1710000000000,
            ports: [84],
            paths: ["/", "/v1"],
          });
        }
        if (entry.hostname === "2001:db8::1") {
          return result({
            hostname: entry.hostname,
            status: "exact-port",
            matchedPort: 8080,
            visitCount: 1,
            lastVisited: 1710000000001,
            ports: [8080],
            paths: ["/ipv6"],
          });
        }
        return result({ hostname: entry.hostname, status: "none" });
      })
    );

    const annotated = await mod.scanAndAnnotate(document, "www.google.com", send);
    expect(annotated).toBe(4);
    expect(send).toHaveBeenCalledTimes(1);

    const a84 = document.getElementById("a84") as HTMLAnchorElement;
    const a8787 = document.getElementById("a8787") as HTMLAnchorElement;
    const aipv6 = document.getElementById("aipv6") as HTMLAnchorElement;
    const aredirect = document.getElementById("aredirect") as HTMLAnchorElement;
    const ainternal = document.getElementById("ainternal") as HTMLAnchorElement;

    expect(a84.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
    expect(a8787.getAttribute(mod.MARKER_ATTR)).toBe("same-host-diff-port");
    expect(aipv6.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
    expect(aredirect.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
    expect(ainternal.hasAttribute(mod.MARKER_ATTR)).toBe(false);

    const badge84 = a84.nextElementSibling as HTMLElement;
    expectGoogleIconBadge(badge84, "exact", ":84");
    expect(badge84.getAttribute("aria-label")).toContain("15.161.185.20");

    const badge8787 = a8787.nextElementSibling as HTMLElement;
    expectGoogleIconBadge(badge8787, "warn", ":8787");

    const badgeIpv6 = aipv6.nextElementSibling as HTMLElement;
    expectGoogleIconBadge(badgeIpv6, "exact", ":8080");

    expect(a84.title).toContain("آخر زيارة");
    expect(a84.title).toContain("عدد الزيارات: 2");
    expect(a84.title).toContain(":84");
    expect(a84.title).toContain("/v1");
    expect(badge84.title).toBe(a84.title);
  });

  it("is idempotent and does not duplicate badges or re-send processed links", async () => {
    buildSearchDom();
    const send = vi.fn(async (entries: Array<{ hostname: string; port?: number }>) =>
      entries.map((entry) =>
        result({
          hostname: entry.hostname,
          status: "exact-port",
          matchedPort: entry.port ?? 80,
          visitCount: 1,
          lastVisited: 1000,
          ports: [entry.port ?? 80],
          paths: ["/"],
        })
      )
    );
    await mod.scanAndAnnotate(document, "www.google.com", send);
    const badgeCount = document.querySelectorAll(`[${mod.BADGE_ATTR}]`).length;
    expect(badgeCount).toBe(4);

    const secondSend = vi.fn(async () => []);
    const annotated = await mod.scanAndAnnotate(document, "www.google.com", secondSend);
    expect(annotated).toBe(0);
    expect(secondSend).not.toHaveBeenCalled();
    expect(document.querySelectorAll(`[${mod.BADGE_ATTR}]`).length).toBe(badgeCount);
  });

  it("marks links with status none but injects no badge", async () => {
    document.body.innerHTML = `<div id="search"><a id="none" href="http://none.example:8080/">none</a></div>`;
    const send = vi.fn(async (entries: Array<{ hostname: string }>) =>
      entries.map((entry) => result({ hostname: entry.hostname, status: "none" }))
    );
    await mod.scanAndAnnotate(document, "www.google.com", send);
    const anchor = document.getElementById("none") as HTMLAnchorElement;
    expect(anchor.getAttribute(mod.MARKER_ATTR)).toBe("none");
    expect(anchor.nextElementSibling).toBeNull();
    expect(document.querySelectorAll(`[${mod.BADGE_ATTR}]`).length).toBe(0);
  });

  it("leaves links unmarked when messaging fails so a later scan can retry", async () => {
    document.body.innerHTML = `<div id="search"><a id="retry" href="http://retry.example:8080/">retry</a></div>`;
    const send = vi.fn(async () => {
      throw new Error("extension context invalidated");
    });
    const annotated = await mod.scanAndAnnotate(document, "www.google.com", send);
    expect(annotated).toBe(0);
    expect(document.getElementById("retry")?.hasAttribute(mod.MARKER_ATTR)).toBe(false);
  });
});

describe("XSS safety", () => {
  it("renders hostile paths and hostnames strictly as text, never as HTML", async () => {
    const payload = `<img src=x onerror="window.__ipTrackerXss=1"><script>window.__ipTrackerXss=2</script>`;
    document.body.innerHTML = `<div id="search"><a id="xss" href="http://xss.example:8080/path">xss</a></div>`;
    const send = vi.fn(async (entries: Array<{ hostname: string }>) =>
      entries.map((entry) =>
        result({
          hostname: entry.hostname,
          status: "exact-port",
          matchedPort: 8080,
          visitCount: 1,
          lastVisited: 1710000000000,
          ports: [8080],
          paths: [payload, `"><svg onload="window.__ipTrackerXss=3">`],
        })
      )
    );
    await mod.scanAndAnnotate(document, "www.google.com", send);

    expect(document.querySelector("img")).toBeNull();
    const svgs = document.querySelectorAll("svg");
    expect(svgs).toHaveLength(1);
    expect((svgs[0] as Element).closest(`[${mod.BADGE_ATTR}]`)).not.toBeNull();
    expect(document.querySelector("svg [onload]")).toBeNull();
    expect(document.querySelector("script")).toBeNull();
    expect(document.querySelector("[onerror]")).toBeNull();
    expect(document.querySelector("[onload]")).toBeNull();
    expect((window as unknown as Record<string, unknown>).__ipTrackerXss).toBeUndefined();

    const anchor = document.getElementById("xss") as HTMLAnchorElement;
    const badge = anchor.nextElementSibling as HTMLElement;
    expectGoogleIconBadge(badge, "exact", ":8080");
    expect(anchor.title).toContain(payload);
    expect(badge.title).toContain("<script>");
  });

  it("createBadge returns null for status none and never uses innerHTML", () => {
    expect(mod.createBadge(result({ hostname: "a.example", status: "none" }))).toBeNull();
    const hostile = result({
      hostname: "xss.example",
      status: "exact-port",
      matchedPort: 84,
      visitCount: 1,
      lastVisited: 1000,
      ports: [84],
      paths: ["<iframe src=javascript:alert(1)>"],
    });
    const badge = mod.createBadge(hostile);
    expect(badge).not.toBeNull();
    expect(badge?.querySelector("iframe")).toBeNull();
    expect(badge?.textContent).toBe("✓ تمت الزيارة (:84)");
  });
});

describe("MutationObserver debounce", () => {
  it("rescans dynamically added results after ~250ms and stops cleanly", async () => {
    vi.useFakeTimers();
    mocks.sendMessage.mockImplementation(async (request: { entries: Array<{ hostname: string; port?: number }> }) =>
      request.entries.map((entry) =>
        result({
          hostname: entry.hostname,
          status: "exact-port",
          matchedPort: entry.port ?? 80,
          visitCount: 1,
          lastVisited: 1000,
          ports: [entry.port ?? 80],
          paths: ["/"],
        })
      )
    );

    const controller = mod.initSearchInjector();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.sendMessage).not.toHaveBeenCalled();

    const search = document.createElement("div");
    search.id = "search";
    const anchor = document.createElement("a");
    anchor.id = "dynamic";
    anchor.href = "http://dynamic.example:9090/";
    search.appendChild(anchor);
    document.body.appendChild(search);
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(100);
    expect(anchor.hasAttribute(mod.MARKER_ATTR)).toBe(false);
    expect(mocks.sendMessage).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(200);
    await Promise.resolve();
    expect(anchor.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
    expect(anchor.nextElementSibling?.textContent).toBe("✓ تمت الزيارة (:9090)");
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);

    controller.stop();
    const later = document.createElement("a");
    later.id = "later";
    later.href = "http://later.example:7070/";
    search.appendChild(later);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(500);
    expect(later.hasAttribute(mod.MARKER_ATTR)).toBe(false);
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe("buildBadgeLabel and buildTooltip helpers", () => {
  it("returns null labels for none status", () => {
    expect(mod.buildBadgeLabel(result({ hostname: "a.example" }))).toBeNull();
    expect(mod.buildBadgeLabel(result({ hostname: "a.example", status: "same-host-diff-port", matchedPort: null }))).toBeNull();
  });

  it("includes visit metadata in tooltip", () => {
    const tooltip = mod.buildTooltip(
      result({
        hostname: "15.161.185.20",
        status: "same-host-diff-port",
        matchedPort: 84,
        otherPorts: [8787],
        visitCount: 5,
        lastVisited: 1710000000000,
        ports: [84, 8787],
        paths: ["/", "/v1", "/v2"],
      })
    );
    expect(tooltip).toContain("عدد الزيارات: 5");
    expect(tooltip).toContain(":84, :8787");
    expect(tooltip).toContain("/v1");
  });
});

describe("Shodan and ZoomEye host extraction", () => {
  it("extracts IPv4:Port, bare IPv4 and [IPv6]:Port from plain text", () => {
    expect(mod.extractHostPortFromText("15.161.185.20:8787")).toEqual({
      hostname: "15.161.185.20",
      port: 8787,
    });
    expect(mod.extractHostPortFromText("host [2001:db8::1]:8080 open")).toEqual({
      hostname: "2001:db8::1",
      port: 8080,
    });
    expect(mod.extractHostPortFromText("15.161.185.20")).toEqual({
      hostname: "15.161.185.20",
      port: 80,
    });
    expect(mod.extractHostPortFromText("no ip here")).toBeNull();
    expect(mod.extractHostPortFromText("999.1.1.1:80")).toBeNull();
    expect(mod.extractHostPortFromText("15.161.185.20:99999")).toBeNull();
    expect(mod.extractHostPortFromText("1.2.3.4.example.com")).toBeNull();
  });

  it("extracts targets from Shodan/ZoomEye internal links and data-href", () => {
    expect(mod.extractTargetUrl("/host/15.161.185.20:84", "www.shodan.io")).toEqual({
      hostname: "15.161.185.20",
      port: 84,
    });
    expect(mod.extractTargetUrl("https://www.shodan.io/host/15.161.185.20", "www.shodan.io")).toEqual({
      hostname: "15.161.185.20",
      port: 80,
    });
    expect(mod.extractTargetUrl("/host/[2001:db8::1]:8080", "www.shodan.io")).toEqual({
      hostname: "2001:db8::1",
      port: 8080,
    });
    expect(mod.extractTargetUrl("/search?q=15.161.185.20:8787", "www.zoomeye.ai")).toEqual({
      hostname: "15.161.185.20",
      port: 8787,
    });
    expect(mod.extractTargetUrl("javascript:alert(1)", "www.shodan.io")).toBeNull();
    expect(mod.extractTargetUrl("https://www.shodan.io/search?query=test", "www.shodan.io")).toBeNull();
  });

  it("collects a[href], [data-href], and plain-text IP:Port cards separately", () => {
    document.body.innerHTML = `
      <div class="result" id="r1">
        <a id="s84" href="/host/15.161.185.20:84">15.161.185.20:84</a>
      </div>
      <div class="result" id="r2">
        <span id="datah" data-href="/host/15.161.185.20:84">data</span>
      </div>
      <div class="result" id="card-diff">15.161.185.20:8787</div>
      <div class="result" id="card-v6">[2001:db8::1]:8080</div>
      <a id="js" href="javascript:alert(1)">js</a>
    `;
    const links = mod.collectLinkTargets(document, "www.shodan.io");
    expect(links.map((t) => `${t.anchor.id}:${t.hostname}:${t.port}:${t.source}`)).toEqual([
      "s84:15.161.185.20:84:link",
      "datah:15.161.185.20:84:data-href",
    ]);
    const texts = mod.collectTextTargets(document, "www.shodan.io");
    expect(texts.map((t) => `${t.anchor.id}:${t.hostname}:${t.port}:${t.source}`)).toEqual([
      "card-diff:15.161.185.20:8787:text",
      "card-v6:2001:db8::1:8080:text",
    ]);
  });
});

describe("Shodan and ZoomEye badge injection", () => {
  function matchByPort(entries: Array<{ hostname: string; port?: number }>): MatchResult[] {
    return entries.map((entry) => {
      if (entry.hostname === "2001:db8::1") {
        return result({
          hostname: entry.hostname,
          status: "exact-port",
          matchedPort: 8080,
          visitCount: 1,
          lastVisited: 1710000000002,
          ports: [8080],
          paths: ["/ipv6"],
        });
      }
      if (entry.port === 84) {
        return result({
          hostname: entry.hostname,
          status: "exact-port",
          matchedPort: 84,
          visitCount: 1,
          lastVisited: 1710000000000,
          ports: [84],
          paths: ["/"],
        });
      }
      return result({
        hostname: entry.hostname,
        status: "same-host-diff-port",
        matchedPort: 84,
        otherPorts: [],
        visitCount: 1,
        lastVisited: 1710000000000,
        ports: [84],
        paths: ["/"],
      });
    });
  }

  it("marks Shodan links, data-href and text cards with exact/diff-port badges", async () => {
    document.body.innerHTML = `
      <div class="result" id="r1">
        <a id="s84" href="/host/15.161.185.20:84">15.161.185.20:84</a>
      </div>
      <div class="result" id="r2">
        <span id="datah" data-href="/host/15.161.185.20:84">data</span>
      </div>
      <div class="result" id="card-diff">15.161.185.20:8787</div>
      <div class="result" id="card-v6">[2001:db8::1]:8080</div>
      <a id="js" href="javascript:alert(1)">js</a>
    `;
    const send = vi.fn(async (entries: Array<{ hostname: string; port?: number }>) =>
      matchByPort(entries)
    );
    const annotated = await mod.scanAndAnnotate(document, "www.shodan.io", send);
    await flushIdle();
    expect(annotated).toBe(4);
    expect(send).toHaveBeenCalledTimes(1);
    const sentEntries = (send.mock.calls[0] as unknown as [Array<{ hostname: string; port?: number }>])[0];
    expect(sentEntries).toEqual(
      expect.arrayContaining([
        { hostname: "15.161.185.20", port: 84 },
        { hostname: "15.161.185.20", port: 8787 },
        { hostname: "2001:db8::1", port: 8080 },
      ])
    );

    const s84 = document.getElementById("s84") as HTMLElement;
    expect(s84.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
    expect(s84.nextElementSibling?.textContent).toBe("✓ تمت الزيارة (:84)");

    const datah = document.getElementById("datah") as HTMLElement;
    expect(datah.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
    expect(datah.nextElementSibling?.textContent).toBe("✓ تمت الزيارة (:84)");

    const cardDiff = document.getElementById("card-diff") as HTMLElement;
    expect(cardDiff.getAttribute(mod.MARKER_ATTR)).toBe("same-host-diff-port");
    const diffBadge = cardDiff.querySelector(`[${mod.BADGE_ATTR}]`);
    expect(diffBadge?.textContent).toBe("⚠ نفس الـ IP (زُرت سابقاً: :84)");
    expect(cardDiff.title).toContain(":84");
    expect(cardDiff.title).toContain("عدد الزيارات: 1");

    const cardV6 = document.getElementById("card-v6") as HTMLElement;
    expect(cardV6.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
    expect(cardV6.querySelector(`[${mod.BADGE_ATTR}]`)?.textContent).toBe(
      "✓ تمت الزيارة (:8080)"
    );

    const js = document.getElementById("js") as HTMLElement;
    expect(js.hasAttribute(mod.MARKER_ATTR)).toBe(false);
    expect(document.querySelectorAll(`[${mod.BADGE_ATTR}]`).length).toBe(4);

    const secondSend = vi.fn(async () => []);
    expect(await mod.scanAndAnnotate(document, "www.shodan.io", secondSend)).toBe(0);
    expect(secondSend).not.toHaveBeenCalled();
    expect(document.querySelectorAll(`[${mod.BADGE_ATTR}]`).length).toBe(4);
  });

  it("supports ZoomEye search links and text cards", async () => {
    document.body.innerHTML = `
      <div class="search-result" id="zoom-card">15.161.185.20:8787</div>
      <div class="search-result">
        <a id="zoom-link" href="/search?q=15.161.185.20:84">15.161.185.20:84</a>
      </div>
    `;
    const send = vi.fn(async (entries: Array<{ hostname: string; port?: number }>) =>
      matchByPort(entries)
    );
    const annotated = await mod.scanAndAnnotate(document, "www.zoomeye.ai", send);
    await flushIdle();
    expect(annotated).toBe(2);

    const link = document.getElementById("zoom-link") as HTMLElement;
    expect(link.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
    expect(link.nextElementSibling?.textContent).toBe("✓ تمت الزيارة (:84)");

    const card = document.getElementById("zoom-card") as HTMLElement;
    expect(card.getAttribute(mod.MARKER_ATTR)).toBe("same-host-diff-port");
    expect(card.querySelector(`[${mod.BADGE_ATTR}]`)?.textContent).toBe(
      "⚠ نفس الـ IP (زُرت سابقاً: :84)"
    );
  });

  it("keeps XSS payloads as inert text in Shodan text cards and tooltips", async () => {
    document.body.innerHTML = `
      <div id="xss-card">15.161.185.20:84 &lt;img src=x onerror="window.__ipTrackerXss=9"&gt;</div>
    `;
    const payload = `<img src=x onerror="window.__ipTrackerXss=10"><script>window.__ipTrackerXss=11</script>`;
    const send = vi.fn(async (entries: Array<{ hostname: string; port?: number }>) =>
      entries.map((entry) =>
        result({
          hostname: entry.hostname,
          status: "exact-port",
          matchedPort: 84,
          visitCount: 1,
          lastVisited: 1710000000000,
          ports: [84],
          paths: [payload],
        })
      )
    );
    const annotated = await mod.scanAndAnnotate(document, "www.shodan.io", send);
    await flushIdle();
    expect(annotated).toBe(1);

    expect(document.querySelector("img")).toBeNull();
    expect(document.querySelector("script")).toBeNull();
    expect(document.querySelector("[onerror]")).toBeNull();
    expect((window as unknown as Record<string, unknown>).__ipTrackerXss).toBeUndefined();

    const card = document.getElementById("xss-card") as HTMLElement;
    expect(card.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
    expect(card.textContent).toContain("<img src=x onerror=");
    const badge = card.querySelector(`[${mod.BADGE_ATTR}]`) as HTMLElement;
    expect(badge).not.toBeNull();
    expect(badge.textContent).toBe("✓ تمت الزيارة (:84)");
    expect(badge.children.length).toBe(0);
    expect(card.title).toContain(payload);
    expect(card.querySelectorAll("*").length).toBe(1);
  });
});

describe("performance optimizations in content script", () => {
  it("ignores mailto, tel, data and blob protocols before URL parsing", () => {
    expect(mod.isIgnoredProtocol("mailto:user@example.com")).toBe(true);
    expect(mod.isIgnoredProtocol("TEL:+123456")).toBe(true);
    expect(mod.isIgnoredProtocol("data:text/html,<b>x</b>")).toBe(true);
    expect(mod.isIgnoredProtocol("blob:https://example.com/123")).toBe(true);
    expect(mod.isIgnoredProtocol("http://15.161.185.20:84/")).toBe(false);

    for (const href of [
      "mailto:user@example.com",
      "tel:+123456",
      "data:text/html,<b>x</b>",
      "blob:https://example.com/123",
    ]) {
      expect(mod.extractTargetUrl(href, "www.google.com")).toBeNull();
    }

    document.body.innerHTML = `
      <div id="search">
        <a id="mailto" href="mailto:user@example.com">mail</a>
        <a id="tel" href="tel:+123456">phone</a>
        <a id="data" href="data:text/html,<b>x</b>">data</a>
        <a id="blob" href="blob:https://example.com/123">blob</a>
        <a id="http" href="http://15.161.185.20:84/">http</a>
      </div>
    `;
    const targets = mod.collectLinkTargets(document, "www.google.com");
    expect(targets.map((t) => t.anchor.id)).toEqual(["http"]);
  });

  it("collects all result targets in one pass and sends a single batch request beyond 50 links", async () => {
    const links = Array.from({ length: 60 }, (_, i) =>
      `<a id="link-${i}" href="http://h${i}.example:${8000 + i}/">r${i}</a>`
    ).join("");
    document.body.innerHTML = `<div id="search">${links}</div>`;
    const send = vi.fn(async (entries: Array<{ hostname: string; port?: number }>) =>
      entries.map((entry) =>
        result({
          hostname: entry.hostname,
          status: "exact-port",
          matchedPort: entry.port ?? 80,
          visitCount: 1,
          lastVisited: 1000,
          ports: [entry.port ?? 80],
          paths: ["/"],
        })
      )
    );
    const targets = mod.collectAllTargets(document, "www.google.com");
    expect(targets).toHaveLength(60);
    const annotated = await mod.scanAndAnnotate(document, "www.google.com", send);
    expect(send).toHaveBeenCalledTimes(1);
    const sentEntries = (send.mock.calls[0] as unknown as [Array<{ hostname: string }>])[0];
    expect(sentEntries).toHaveLength(60);
    expect(annotated).toBe(60);
    expect(document.querySelectorAll(`[${mod.BADGE_ATTR}]`).length).toBe(60);
  });

  it("scans Shodan links and text cards in one collect pass and accepts a MatchMap response", async () => {
    document.body.innerHTML = `
      <a id="map-link" href="/host/15.161.185.20:84">15.161.185.20:84</a>
      <div id="map-card">15.161.185.20:8787</div>
    `;
    const responses = new Map<string, MatchResult>([
      [
        matchLookupKey("15.161.185.20", 84),
        result({
          hostname: "15.161.185.20",
          status: "exact-port",
          matchedPort: 84,
          visitCount: 1,
          lastVisited: 1000,
          ports: [84],
          paths: ["/"],
        }),
      ],
      [
        matchLookupKey("15.161.185.20", 8787),
        result({
          hostname: "15.161.185.20",
          status: "same-host-diff-port",
          matchedPort: 84,
          visitCount: 1,
          lastVisited: 1000,
          ports: [84],
          paths: ["/"],
        }),
      ],
    ]);
    const send = vi.fn(async () => Object.fromEntries(responses));
    const annotated = await mod.scanAndAnnotate(document, "www.shodan.io", send);
    await flushIdle();
    expect(annotated).toBe(2);
    expect(send).toHaveBeenCalledTimes(1);
    expect(document.getElementById("map-link")?.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
    expect(
      document.getElementById("map-card")?.querySelector(`[${mod.BADGE_ATTR}]`)?.textContent
    ).toBe("⚠ نفس الـ IP (زُرت سابقاً: :84)");
  });

  it("sends MATCH_HOSTS_BATCH through sendMatchRequest and normalizes map responses", async () => {
    const map = {
      [matchLookupKey("15.161.185.20", 84)]: result({
        hostname: "15.161.185.20",
        status: "exact-port",
        matchedPort: 84,
        visitCount: 1,
        lastVisited: 1000,
        ports: [84],
        paths: ["/"],
      }),
    };
    mocks.sendMessage.mockResolvedValue(map);
    const response = await mod.sendMatchRequest([
      { hostname: "15.161.185.20", port: 84 },
      { hostname: "15.161.185.20", port: 84 },
    ]);
    expect(mocks.sendMessage).toHaveBeenCalledTimes(1);
    const request = mocks.sendMessage.mock.calls[0][0] as {
      type: string;
      hostnames: string[];
      entries: Array<{ hostname: string; port?: number }>;
    };
    expect(request.type).toBe("MATCH_HOSTS_BATCH");
    expect(request.hostnames).toEqual(["15.161.185.20"]);
    expect(request.entries).toEqual([{ hostname: "15.161.185.20", port: 84 }]);
    expect(response[matchLookupKey("15.161.185.20", 84)].status).toBe("exact-port");
  });

  it("schedules text card injection with requestIdleCallback while injecting link badges immediately", async () => {
    const originalRic = (globalThis as Record<string, unknown>).requestIdleCallback;
    const originalCic = (globalThis as Record<string, unknown>).cancelIdleCallback;
    const callbacks: Array<() => void> = [];
    const cancel = vi.fn();
    (globalThis as Record<string, unknown>).requestIdleCallback = (cb: () => void) => {
      callbacks.push(cb);
      return 7;
    };
    (globalThis as Record<string, unknown>).cancelIdleCallback = cancel;

    try {
      document.body.innerHTML = `
        <a id="idle-link" href="/host/15.161.185.20:84">15.161.185.20:84</a>
        <div id="idle-card">15.161.185.20:8787</div>
      `;
      const send = vi.fn(async (entries: Array<{ hostname: string; port?: number }>) =>
        entries.map((entry) =>
          result({
            hostname: entry.hostname,
            status: entry.port === 84 ? "exact-port" : "same-host-diff-port",
            matchedPort: 84,
            visitCount: 1,
            lastVisited: 1000,
            ports: [84],
            paths: ["/"],
          })
        )
      );
      const annotated = await mod.scanAndAnnotate(document, "www.shodan.io", send);
      expect(annotated).toBe(2);
      const link = document.getElementById("idle-link") as HTMLElement;
      const card = document.getElementById("idle-card") as HTMLElement;
      expect(link.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
      expect(card.hasAttribute(mod.MARKER_ATTR)).toBe(false);
      expect(callbacks).toHaveLength(1);

      callbacks[0]();
      expect(card.getAttribute(mod.MARKER_ATTR)).toBe("same-host-diff-port");
      expect(card.querySelector(`[${mod.BADGE_ATTR}]`)?.textContent).toBe(
        "⚠ نفس الـ IP (زُرت سابقاً: :84)"
      );
      expect(cancel).not.toHaveBeenCalled();
    } finally {
      if (originalRic === undefined) {
        delete (globalThis as Record<string, unknown>).requestIdleCallback;
      } else {
        (globalThis as Record<string, unknown>).requestIdleCallback = originalRic;
      }
      if (originalCic === undefined) {
        delete (globalThis as Record<string, unknown>).cancelIdleCallback;
      } else {
        (globalThis as Record<string, unknown>).cancelIdleCallback = originalCic;
      }
    }
  });

  it("falls back to setTimeout when requestIdleCallback is unavailable", () => {
    const originalRic = (globalThis as Record<string, unknown>).requestIdleCallback;
    delete (globalThis as Record<string, unknown>).requestIdleCallback;
    vi.useFakeTimers();
    try {
      const task = vi.fn();
      mod.scheduleIdleTask(task);
      expect(task).not.toHaveBeenCalled();
      vi.advanceTimersByTime(0);
      expect(task).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      if (originalRic !== undefined) {
        (globalThis as Record<string, unknown>).requestIdleCallback = originalRic;
      }
    }
  });

  it("narrows MutationObserver root to the engine results container with body fallback", () => {
    document.body.innerHTML = `<div id="search">results</div><div id="results">brave</div>`;
    expect(mod.observerRootForHost("www.google.com", document)?.id).toBe("search");
    expect(mod.observerRootForHost("search.brave.com", document)?.id).toBe("results");
    expect(mod.observerRootForHost("www.shodan.io", document)?.id).toBe("results");
    expect(mod.observerRootForHost("www.bing.com", document)).toBe(document.body);
  });
});

describe("Censys and FOFA support plus large batch scheduling", () => {
  function matchByPort(entries: Array<{ hostname: string; port?: number }>): MatchResult[] {
    return entries.map((entry) => {
      if (entry.hostname === "2001:db8::1") {
        return result({
          hostname: entry.hostname,
          status: "exact-port",
          matchedPort: 8080,
          visitCount: 1,
          lastVisited: 1710000000000,
          ports: [8080],
          paths: ["/"],
        });
      }
      if (entry.port === 84) {
        return result({
          hostname: entry.hostname,
          status: "exact-port",
          matchedPort: 84,
          visitCount: 1,
          lastVisited: 1710000000000,
          ports: [84],
          paths: ["/"],
        });
      }
      return result({
        hostname: entry.hostname,
        status: "same-host-diff-port",
        matchedPort: 84,
        otherPorts: [],
        visitCount: 1,
        lastVisited: 1710000000000,
        ports: [84],
        paths: ["/"],
      });
    });
  }

  it("detects Censys and FOFA engines and their observer roots", () => {
    expect(mod.engineKind("search.censys.io")).toBe("censys");
    expect(mod.engineKind("www.fofa.info")).toBe("fofa");
    document.body.innerHTML = `
      <div id="search-results">censys</div>
      <div class="result-list">fofa</div>
    `;
    expect(mod.observerRootForHost("search.censys.io", document)?.id).toBe("search-results");
    expect(mod.observerRootForHost("www.fofa.info", document)?.className).toBe("result-list");
  });

  it("annotates Censys links and text cards with exact and diff-port badges", async () => {
    document.body.innerHTML = `
      <div id="search-results">
        <a id="c84" href="/hosts/15.161.185.20:84">15.161.185.20:84</a>
        <div id="c-card">15.161.185.20:8787</div>
      </div>
    `;
    const send = vi.fn(async (entries: Array<{ hostname: string; port?: number }>) =>
      matchByPort(entries)
    );
    const annotated = await mod.scanAndAnnotate(document, "search.censys.io", send);
    await flushIdle();
    expect(annotated).toBe(2);
    expect(send).toHaveBeenCalledTimes(1);

    const link = document.getElementById("c84") as HTMLElement;
    expect(link.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
    expect(link.nextElementSibling?.textContent).toBe("✓ تمت الزيارة (:84)");

    const card = document.getElementById("c-card") as HTMLElement;
    expect(card.getAttribute(mod.MARKER_ATTR)).toBe("same-host-diff-port");
    expect(card.querySelector(`[${mod.BADGE_ATTR}]`)?.textContent).toBe(
      "⚠ نفس الـ IP (زُرت سابقاً: :84)"
    );
  });

  it("annotates FOFA data-href links and IPv6 text cards safely", async () => {
    document.body.innerHTML = `
      <div class="result-list">
        <div class="search-result">
          <span id="f-data" data-href="/result?q=ip%3D%2215.161.185.20%3A8787%22">target</span>
        </div>
        <div class="search-result" id="f-v6">[2001:db8::1]:8080</div>
      </div>
    `;
    const send = vi.fn(async (entries: Array<{ hostname: string; port?: number }>) =>
      matchByPort(entries)
    );
    const annotated = await mod.scanAndAnnotate(document, "www.fofa.info", send);
    await flushIdle();
    expect(annotated).toBe(2);

    const data = document.getElementById("f-data") as HTMLElement;
    expect(data.getAttribute(mod.MARKER_ATTR)).toBe("same-host-diff-port");
    expect(data.nextElementSibling?.textContent).toBe("⚠ نفس الـ IP (زُرت سابقاً: :84)");

    const card = document.getElementById("f-v6") as HTMLElement;
    expect(card.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
    expect(card.querySelector(`[${mod.BADGE_ATTR}]`)?.textContent).toBe(
      "✓ تمت الزيارة (:8080)"
    );
  });

  it("injects accessible dir=rtl high-contrast badge styles and enriched tooltip", () => {
    const exact = mod.createBadge(
      result({
        hostname: "15.161.185.20",
        status: "exact-port",
        matchedPort: 84,
        visitCount: 2,
        lastVisited: 1710000000000,
        ports: [84, 8787],
        paths: ["/", "/v1"],
      })
    );
    expect(exact).not.toBeNull();
    expect(exact?.getAttribute("dir")).toBe("rtl");
    expect(exact?.style.direction).toBe("rtl");
    expect(exact?.style.unicodeBidi).toBe("isolate");
    expect(exact?.style.transform).toBe("none");
    expect(exact?.style.display).toBe("inline-flex");
    expect(exact?.style.alignItems).toBe("center");
    expect(exact?.style.whiteSpace).toBe("nowrap");
    expect(exact?.getAttribute("data-ip-tracker-kind")).toBe("exact");
    expect(exact?.className).toContain("ip-tracker-badge--exact");
    expect(exact?.title).toContain("ملخص المنافذ: :84, :8787");
    expect(exact?.title).toContain("آخر زيارة");

    const warm = mod.createBadge(
      result({
        hostname: "15.161.185.20",
        status: "same-host-diff-port",
        matchedPort: 84,
        visitCount: 1,
        lastVisited: 1000,
        ports: [84],
        paths: [],
      })
    );
    expect(warm?.getAttribute("data-ip-tracker-kind")).toBe("warn");
    expect(warm?.getAttribute("dir")).toBe("rtl");

    const style = document.querySelector(`[${mod.BADGE_STYLE_ATTR}]`);
    expect(style).not.toBeNull();
    expect(style?.textContent).toContain("prefers-color-scheme: dark");
    expect(style?.textContent).toContain("!important");
    expect(document.querySelectorAll(`[${mod.BADGE_STYLE_ATTR}]`)).toHaveLength(1);
  });

  it("schedules batches beyond 500 unique hosts in later idle cycles without losing elements", async () => {
    const links = Array.from(
      { length: 505 },
      (_, i) => `<a id="bulk-${i}" href="http://bulk-${i}.example:${8000 + i}/">b${i}</a>`
    ).join("");
    document.body.innerHTML = `<div id="search">${links}</div>`;

    const send = vi.fn(async (entries: Array<{ hostname: string; port?: number }>) =>
      entries.map((entry) =>
        result({
          hostname: entry.hostname,
          status: "exact-port",
          matchedPort: entry.port ?? 80,
          visitCount: 1,
          lastVisited: 1000,
          ports: [entry.port ?? 80],
          paths: ["/"],
        })
      )
    );

    const firstCount = await mod.scanAndAnnotate(document, "www.google.com", send);
    expect(firstCount).toBe(500);
    expect(send).toHaveBeenCalledTimes(1);
    const firstEntries = (send.mock.calls[0] as unknown as [Array<{ hostname: string }>])[0];
    expect(firstEntries).toHaveLength(500);
    expect(document.querySelectorAll(`[${mod.BADGE_ATTR}]`).length).toBe(500);

    await vi.waitFor(() => {
      expect(send).toHaveBeenCalledTimes(2);
      expect(document.querySelectorAll(`[${mod.BADGE_ATTR}]`).length).toBe(505);
    });
    const secondEntries = (send.mock.calls[1] as unknown as [Array<{ hostname: string }>])[0];
    expect(secondEntries).toHaveLength(5);
    expect(document.getElementById("bulk-504")?.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
    expect(document.getElementById("bulk-0")?.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
  });
});

describe("Google wrapped /url results", () => {
  it("unwraps q and url params from relative and absolute google /url links", () => {
    expect(
      mod.extractTargetUrl("/url?q=http%3A%2F%2F15.161.185.20%3A84%2F&sa=U", "www.google.com")
    ).toEqual({ hostname: "15.161.185.20", port: 84 });
    expect(
      mod.extractTargetUrl(
        "/url?sa=t&url=http%3A%2F%2F15.161.185.20%3A8787%2Fv1&ved=abc",
        "www.google.com"
      )
    ).toEqual({ hostname: "15.161.185.20", port: 8787 });
    expect(
      mod.extractTargetUrl(
        "https://www.google.com/url?q=https://example.com/path&sa=U",
        "www.google.com"
      )
    ).toEqual({ hostname: "example.com", port: 443 });
    expect(
      mod.extractTargetUrl("http://15.161.185.20:8787/v1", "www.google.com")
    ).toEqual({ hostname: "15.161.185.20", port: 8787 });
  });

  it("rejects javascript, data, ftp and invalid wrapped targets", () => {
    expect(mod.extractTargetUrl("/url?q=javascript%3Aalert(1)", "www.google.com")).toBeNull();
    expect(
      mod.extractTargetUrl("/url?url=javascript%3Aalert(1)", "www.google.com")
    ).toBeNull();
    expect(
      mod.extractTargetUrl("/url?q=data%3Atext%2Fhtml%2C%3Cb%3Ex%3C%2Fb%3E", "www.google.com")
    ).toBeNull();
    expect(mod.extractTargetUrl("/url?q=ftp%3A%2F%2Fexample.com", "www.google.com")).toBeNull();
    expect(mod.extractTargetUrl("/url?q=not-a-url", "www.google.com")).toBeNull();
    expect(mod.extractTargetUrl("/url?q=", "www.google.com")).toBeNull();
    expect(
      mod.extractTargetUrl("/url?q=http%3A%2F%2F15.161.185.20%3A99999%2F", "www.google.com")
    ).toBeNull();
  });

  it("does not mark invalid wrapped links and injects badges on valid google results", async () => {
    document.body.innerHTML = `
      <div id="search">
        <a id="g84" href="/url?q=http%3A%2F%2F15.161.185.20%3A84%2F&sa=U">result 84</a>
        <a id="g8787" href="/url?url=http%3A%2F%2F15.161.185.20%3A8787%2Fv1&sa=U">result 8787</a>
        <a id="gbad" href="/url?q=javascript%3Aalert(1)">bad js</a>
        <a id="gbad2" href="/url?q=not-a-url">bad url</a>
        <a id="gbad3" href="/url?q=http%3A%2F%2F15.161.185.20%3A99999%2F">bad port</a>
      </div>
    `;

    const targets = mod.collectLinkTargets(document, "www.google.com");
    expect(targets.map((t) => `${t.anchor.id}:${t.hostname}:${t.port}`)).toEqual([
      "g84:15.161.185.20:84",
      "g8787:15.161.185.20:8787",
    ]);
    expect(document.getElementById("gbad")?.hasAttribute(mod.MARKER_ATTR)).toBe(false);
    expect(document.getElementById("gbad2")?.hasAttribute(mod.MARKER_ATTR)).toBe(false);
    expect(document.getElementById("gbad3")?.hasAttribute(mod.MARKER_ATTR)).toBe(false);

    const send = vi.fn(async (entries: Array<{ hostname: string; port?: number }>) =>
      entries.map((entry) =>
        entry.port === 84
          ? result({
              hostname: entry.hostname,
              status: "exact-port",
              matchedPort: 84,
              visitCount: 1,
              lastVisited: 1000,
              ports: [84],
              paths: ["/"],
            })
          : result({
              hostname: entry.hostname,
              status: "same-host-diff-port",
              matchedPort: 84,
              otherPorts: [],
              visitCount: 1,
              lastVisited: 1000,
              ports: [84],
              paths: ["/"],
            })
      )
    );

    const annotated = await mod.scanAndAnnotate(document, "www.google.com", send);
    expect(annotated).toBe(2);
    expect(send).toHaveBeenCalledTimes(1);
    const sentEntries = (send.mock.calls[0] as unknown as [Array<{ hostname: string; port?: number }>])[0];
    expect(sentEntries).toEqual([
      { hostname: "15.161.185.20", port: 84 },
      { hostname: "15.161.185.20", port: 8787 },
    ]);

    const g84 = document.getElementById("g84") as HTMLElement;
    expect(g84.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
    expectGoogleIconBadge(g84.nextElementSibling as HTMLElement, "exact", ":84");

    const g8787 = document.getElementById("g8787") as HTMLElement;
    expect(g8787.getAttribute(mod.MARKER_ATTR)).toBe("same-host-diff-port");
    expectGoogleIconBadge(g8787.nextElementSibling as HTMLElement, "warn", ":8787");

    for (const id of ["gbad", "gbad2", "gbad3"]) {
      const bad = document.getElementById(id) as HTMLElement;
      expect(bad.hasAttribute(mod.MARKER_ATTR)).toBe(false);
      expect(
        (bad.nextElementSibling as HTMLElement | null)?.hasAttribute(mod.BADGE_ATTR) ?? false
      ).toBe(false);
    }
    expect(document.querySelectorAll(`[${mod.BADGE_ATTR}]`).length).toBe(2);
  });
});

describe("visit registration then Google result badges (IndexedDB + matching)", () => {
  beforeEach(async () => {
    await clearAllRecords();
    clearMatchCache();
  });

  afterEach(async () => {
    await clearAllRecords();
    clearMatchCache();
  });

  it("shows ✓ تمت الزيارة (:84) for visited http://15.161.185.20:84/ via /url?q= and direct links", async () => {
    const visited = normalizeUrl("http://15.161.185.20:84/", true);
    expect(visited).not.toBeNull();
    await upsertVisit(visited!.hostname, visited!.port, 1710000000000, visited!.pathname);

    document.body.innerHTML = `
      <div id="search">
        <a id="g-wrapped" href="/url?q=http%3A%2F%2F15.161.185.20%3A84%2F&sa=U">wrapped</a>
        <a id="g-direct" href="http://15.161.185.20:84/">direct</a>
      </div>
    `;
    const send = vi.fn((entries: Array<{ hostname: string; port?: number }>) =>
      getMatchesForHosts(entries)
    );
    const annotated = await mod.scanAndAnnotate(document, "www.google.com", send);
    expect(annotated).toBe(2);
    expect(send).toHaveBeenCalledTimes(1);
    const sentEntries = (send.mock.calls[0] as unknown as [Array<{ hostname: string; port?: number }>])[0];
    expect(sentEntries).toEqual([{ hostname: "15.161.185.20", port: 84 }]);

    for (const id of ["g-wrapped", "g-direct"]) {
      const link = document.getElementById(id) as HTMLElement;
      expect(link.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
      expectGoogleIconBadge(link.nextElementSibling as HTMLElement, "exact", ":84");
    }
  });

  it("matches default ports 80 for http and 443 for https", async () => {
    const httpVisited = normalizeUrl("http://default80-visit.example/some/path", true);
    const httpsVisited = normalizeUrl("https://default443-visit.example/secure", true);
    expect(httpVisited?.port).toBe(80);
    expect(httpsVisited?.port).toBe(443);
    await upsertVisit(httpVisited!.hostname, httpVisited!.port, 2000, httpVisited!.pathname);
    await upsertVisit(httpsVisited!.hostname, httpsVisited!.port, 3000, httpsVisited!.pathname);

    document.body.innerHTML = `
      <div id="search">
        <a id="h80" href="/url?q=http%3A%2F%2Fdefault80-visit.example%2Fsome%2Fpath">http wrapped</a>
        <a id="h443" href="https://default443-visit.example/secure">https direct</a>
      </div>
    `;
    const send = vi.fn((entries: Array<{ hostname: string; port?: number }>) =>
      getMatchesForHosts(entries)
    );
    const annotated = await mod.scanAndAnnotate(document, "www.google.com", send);
    expect(annotated).toBe(2);
    expect(send).toHaveBeenCalledTimes(1);

    const httpLink = document.getElementById("h80") as HTMLElement;
    expect(httpLink.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
    expectGoogleIconBadge(httpLink.nextElementSibling as HTMLElement, "exact", ":80");

    const httpsLink = document.getElementById("h443") as HTMLElement;
    expect(httpsLink.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
    expectGoogleIconBadge(httpsLink.nextElementSibling as HTMLElement, "exact", ":443");
  });

  it("does not keep an old negative LRU result after recording a new visit", async () => {
    const host = "fresh-lru-google.example";
    document.body.innerHTML = `
      <div id="search">
        <a id="before-visit" href="http://${host}:84/">before</a>
      </div>
    `;
    const send = vi.fn((entries: Array<{ hostname: string; port?: number }>) =>
      getMatchesForHosts(entries)
    );
    const before = await mod.scanAndAnnotate(document, "www.google.com", send);
    expect(before).toBe(0);
    expect(document.getElementById("before-visit")?.getAttribute(mod.MARKER_ATTR)).toBe("none");
    expect((await getMatchesForHosts([{ hostname: host, port: 84 }]))[0].status).toBe("none");

    await upsertVisit(host, 84, 5000, "/");

    document.body.innerHTML = `
      <div id="search">
        <a id="after-wrapped" href="/url?q=${encodeURIComponent(`http://${host}:84/`)}">after wrapped</a>
        <a id="after-direct" href="http://${host}:84/">after direct</a>
      </div>
    `;
    const afterSend = vi.fn((entries: Array<{ hostname: string; port?: number }>) =>
      getMatchesForHosts(entries)
    );
    const after = await mod.scanAndAnnotate(document, "www.google.com", afterSend);
    expect(after).toBe(2);
    expect(afterSend).toHaveBeenCalledTimes(1);

    for (const id of ["after-wrapped", "after-direct"]) {
      const link = document.getElementById(id) as HTMLElement;
      expect(link.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
      expectGoogleIconBadge(link.nextElementSibling as HTMLElement, "exact", ":84");
    }
  });
});

describe("Google RTL cards, sitelinks and safe alternative URL attributes", () => {
  it("captures main and sitelink anchors under #rso/#search in RTL and badges same host", async () => {
    document.body.innerHTML = `
      <div id="search" dir="rtl">
        <div id="rso">
          <div class="g" dir="rtl">
            <a id="g-main" href="/url?q=https%3A%2F%2Fdeepmind.google%2F&sa=U&ved=abc">DeepMind</a>
            <div class="sitelinks" dir="rtl">
              <a id="g-sub-about" href="/url?q=https%3A%2F%2Fdeepmind.google%2Fabout%2F">About</a>
              <a id="g-sub-research" href="https://www.google.com/url?url=https%3A%2F%2Fdeepmind.google%2Fresearch%2F&sa=U">Research</a>
              <a id="g-sub-blog" href="https://deepmind.google/blog/">Blog</a>
            </div>
          </div>
        </div>
      </div>
    `;

    const targets = mod.collectLinkTargets(document, "www.google.com");
    expect(targets.map((t) => `${t.anchor.id}:${t.hostname}:${t.port}`)).toEqual([
      "g-main:deepmind.google:443",
      "g-sub-about:deepmind.google:443",
      "g-sub-research:deepmind.google:443",
      "g-sub-blog:deepmind.google:443",
    ]);

    const send = vi.fn(async (entries: Array<{ hostname: string; port?: number }>) =>
      entries.map((entry) =>
        result({
          hostname: entry.hostname,
          status: "exact-port",
          matchedPort: 443,
          visitCount: 1,
          lastVisited: 1000,
          ports: [443],
          paths: ["/"],
        })
      )
    );
    const annotated = await mod.scanAndAnnotate(document, "www.google.com", send);
    expect(annotated).toBe(4);
    expect(send).toHaveBeenCalledTimes(1);
    const sentEntries = (send.mock.calls[0] as unknown as [Array<{ hostname: string; port?: number }>])[0];
    expect(sentEntries).toEqual([{ hostname: "deepmind.google", port: 443 }]);

    for (const id of ["g-main", "g-sub-about", "g-sub-research", "g-sub-blog"]) {
      const link = document.getElementById(id) as HTMLElement;
      expect(link.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
      expectGoogleIconBadge(link.nextElementSibling as HTMLElement, "exact", ":443");
    }
  });

  it("extracts Google card cite targets for encrypted /goto links without decoding params", async () => {
    document.body.innerHTML = `
      <div id="search">
        <div class="g">
          <a id="enc-cite" href="/goto?url=ENCRYPTED_SECRET_abc123&ved=xyz">Result 84</a>
          <cite>https://15.161.185.20:84/ › path</cite>
        </div>
        <div data-hveid="card-2">
          <a id="enc-cite-domain" href="https://www.google.com/goto?url=SECRET_DEF456">Result domain</a>
          <cite>deepmind.google › about</cite>
        </div>
        <div class="g">
          <a id="enc-visible" href="/goto?url=SECRET_GHI789">Result visible</a>
          <span>https://visible.example:8080/path</span>
        </div>
        <div class="g">
          <a id="enc-no-cite" href="/goto?url=https%3A%2F%2Fdecoded.example%2F">Result only</a>
        </div>
      </div>
    `;

    const targets = mod.collectLinkTargets(document, "www.google.com");
    expect(targets.map((t) => `${t.anchor.id}:${t.hostname}:${t.port}`)).toEqual([
      "enc-cite:15.161.185.20:84",
      "enc-cite-domain:deepmind.google:443",
      "enc-visible:visible.example:8080",
    ]);
    expect(targets.some((t) => t.hostname === "decoded.example")).toBe(false);
    expect(document.getElementById("enc-no-cite")?.hasAttribute(mod.MARKER_ATTR)).toBe(false);

    const send = vi.fn(async (entries: Array<{ hostname: string; port?: number }>) =>
      entries.map((entry) =>
        result({
          hostname: entry.hostname,
          status: "exact-port",
          matchedPort: entry.port ?? 443,
          visitCount: 1,
          lastVisited: 1000,
          ports: [entry.port ?? 443],
          paths: ["/"],
        })
      )
    );
    const annotated = await mod.scanAndAnnotate(document, "www.google.com", send);
    expect(annotated).toBe(3);
    expect(send).toHaveBeenCalledTimes(1);
    const sentEntries = (send.mock.calls[0] as unknown as [Array<{ hostname: string; port?: number }>])[0];
    expect(sentEntries).toEqual([
      { hostname: "15.161.185.20", port: 84 },
      { hostname: "deepmind.google", port: 443 },
      { hostname: "visible.example", port: 8080 },
    ]);

    for (const [id, portText] of [
      ["enc-cite", ":84"],
      ["enc-cite-domain", ":443"],
      ["enc-visible", ":8080"],
    ] as const) {
      const link = document.getElementById(id) as HTMLElement;
      expect(link.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
      expectGoogleIconBadge(link.nextElementSibling as HTMLElement, "exact", portText);
    }
    expect(document.getElementById("enc-no-cite")?.hasAttribute(mod.MARKER_ATTR)).toBe(false);
  });

  it("falls back to data-href/data-url for unwrappable google hrefs and ignores encrypted /goto", async () => {
    document.body.innerHTML = `
      <div id="search">
        <div id="rso">
          <a id="g-data-href" href="https://www.google.com/goto?encrypted=abc" data-href="https://deepmind.google/">data href</a>
          <a id="g-data-url" href="https://www.google.com/goto?encrypted=def" data-url="https://deepmind.google/research/">data url</a>
          <a id="g-goto-only" href="https://www.google.com/goto?encrypted=ghi">goto only</a>
          <a id="g-bad-alt" href="https://www.google.com/search?q=test" data-url="javascript:alert(1)">bad alt</a>
        </div>
      </div>
    `;

    expect(
      mod.extractTargetUrl("https://www.google.com/goto?encrypted=abc", "www.google.com")
    ).toBeNull();
    const targets = mod.collectLinkTargets(document, "www.google.com");
    expect(targets.map((t) => `${t.anchor.id}:${t.hostname}:${t.port}:${t.source}`)).toEqual([
      "g-data-href:deepmind.google:443:data-href",
      "g-data-url:deepmind.google:443:data-url",
    ]);
    expect(document.getElementById("g-goto-only")?.hasAttribute(mod.MARKER_ATTR)).toBe(false);
    expect(document.getElementById("g-bad-alt")?.hasAttribute(mod.MARKER_ATTR)).toBe(false);

    const send = vi.fn(async (entries: Array<{ hostname: string; port?: number }>) =>
      entries.map((entry) =>
        result({
          hostname: entry.hostname,
          status: "exact-port",
          matchedPort: 443,
          visitCount: 1,
          lastVisited: 1000,
          ports: [443],
          paths: ["/"],
        })
      )
    );
    const annotated = await mod.scanAndAnnotate(document, "www.google.com", send);
    expect(annotated).toBe(2);
    expect(send).toHaveBeenCalledTimes(1);

    for (const id of ["g-data-href", "g-data-url"]) {
      const link = document.getElementById(id) as HTMLElement;
      expect(link.getAttribute(mod.MARKER_ATTR)).toBe("exact-port");
      expectGoogleIconBadge(link.nextElementSibling as HTMLElement, "exact", ":443");
    }
    for (const id of ["g-goto-only", "g-bad-alt"]) {
      const link = document.getElementById(id) as HTMLElement;
      expect(link.hasAttribute(mod.MARKER_ATTR)).toBe(false);
      expect(
        (link.nextElementSibling as HTMLElement | null)?.hasAttribute(mod.BADGE_ATTR) ?? false
      ).toBe(false);
    }
  });

  it("injects badges outside RTL cite containers with explicit rtl and isolated bidi styles", async () => {
    document.body.innerHTML = `
      <div id="search" dir="rtl">
        <div class="g" dir="rtl">
          <h3 id="rtl-title">نتيجة عربية</h3>
          <cite id="rtl-cite" style="transform: scaleX(-1)">
            <a id="rtl-cited-link" href="https://example.com/">https://example.com</a>
          </cite>
        </div>
      </div>
    `;
    const send = vi.fn(async (entries: Array<{ hostname: string; port?: number }>) =>
      entries.map((entry) =>
        result({
          hostname: entry.hostname,
          status: "exact-port",
          matchedPort: 443,
          visitCount: 1,
          lastVisited: 1000,
          ports: [443],
          paths: ["/"],
        })
      )
    );
    const annotated = await mod.scanAndAnnotate(document, "www.google.com", send);
    expect(annotated).toBe(1);

    const cite = document.getElementById("rtl-cite") as HTMLElement;
    const linked = document.getElementById("rtl-cited-link") as HTMLElement;
    const title = document.getElementById("rtl-title") as HTMLElement;
    const badge = document.querySelector(`[${mod.BADGE_ATTR}]`) as HTMLElement;
    expect(badge).not.toBeNull();
    expect(cite.contains(badge)).toBe(false);
    expect(linked.nextElementSibling?.hasAttribute(mod.BADGE_ATTR) ?? false).toBe(false);
    expect(title.nextElementSibling).toBe(badge);
    expect(badge.getAttribute("dir")).toBe("rtl");
    expect(badge.style.direction).toBe("rtl");
    expect(badge.style.unicodeBidi).toBe("isolate");
    expect(badge.style.transform).toBe("none");
    expect(badge.style.display).toBe("inline-flex");
    expect(badge.style.alignItems).toBe("center");
    expect(badge.style.whiteSpace).toBe("nowrap");
    expectGoogleIconBadge(badge, "exact", ":443");
  });
});
describe("Google SVG icon interaction and engine compatibility", () => {
  it("renders colored SVG icons instead of full labels for exact and same-IP matches", async () => {
    document.body.innerHTML = `
      <div id="search">
        <a id="icon-exact" href="http://15.161.185.20:84/">exact</a>
        <a id="icon-warn" href="http://15.161.185.20:8787/">warn</a>
      </div>
    `;
    const send = vi.fn(async (entries: Array<{ hostname: string; port?: number }>) =>
      entries.map((entry) =>
        entry.port === 84
          ? result({
              hostname: entry.hostname,
              status: "exact-port",
              matchedPort: 84,
              visitCount: 3,
              lastVisited: 1710000000000,
              ports: [84],
              paths: ["/"],
            })
          : result({
              hostname: entry.hostname,
              status: "same-host-diff-port",
              matchedPort: 84,
              visitCount: 3,
              lastVisited: 1710000000000,
              ports: [84],
              paths: ["/"],
            })
      )
    );
    await mod.scanAndAnnotate(document, "www.google.com", send);

    const exactBadge = document
      .getElementById("icon-exact")
      ?.nextElementSibling as HTMLElement;
    const warnBadge = document.getElementById("icon-warn")?.nextElementSibling as HTMLElement;
    expectGoogleIconBadge(exactBadge, "exact", ":84");
    expectGoogleIconBadge(warnBadge, "warn", ":8787");
    expect(exactBadge.style.color).toBe("rgb(22, 101, 52)");
    expect(warnBadge.style.color).toBe("rgb(146, 64, 14)");
    expect(exactBadge.querySelector("svg")?.querySelector("path")).not.toBeNull();
    expect(warnBadge.querySelector("svg")?.querySelector("path")).not.toBeNull();
    expect(exactBadge.textContent).not.toContain("تمت الزيارة");
    expect(warnBadge.textContent).not.toContain("نفس الـ IP");
  });

  it("opens a fixed details panel on click and closes on Escape or outside click", async () => {
    document.body.innerHTML = `
      <div id="search" dir="rtl">
        <div class="g" dir="rtl">
          <h3 id="panel-title">نتيجة</h3>
          <cite id="panel-cite" style="transform: scaleX(-1)">
            <a id="panel-link" href="http://15.161.185.20:84/">result</a>
          </cite>
        </div>
      </div>
    `;
    const send = vi.fn(async (entries: Array<{ hostname: string; port?: number }>) =>
      entries.map((entry) =>
        result({
          hostname: entry.hostname,
          status: "exact-port",
          matchedPort: 84,
          visitCount: 4,
          lastVisited: 1710000000000,
          ports: [84],
          paths: ["/"],
        })
      )
    );
    await mod.scanAndAnnotate(document, "www.google.com", send);

    const cite = document.getElementById("panel-cite") as HTMLElement;
    const badge = document.querySelector(`[${mod.BADGE_ATTR}]`) as HTMLElement;
    expectGoogleIconBadge(badge, "exact", ":84");
    expect(badge.getAttribute("aria-expanded")).toBe("false");

    badge.click();
    const panel = document.querySelector(`[${mod.PANEL_ATTR}]`) as HTMLElement;
    expect(panel).not.toBeNull();
    expect(badge.getAttribute("aria-expanded")).toBe("true");
    expect(cite.contains(panel)).toBe(false);
    expect(panel.style.position).toBe("fixed");
    expect(panel.style.transform).toBe("none");
    expect(panel.getAttribute("dir")).toBe("rtl");
    expect(panel.style.unicodeBidi).toBe("isolate");
    expect(panel.textContent).toContain("15.161.185.20");
    expect(panel.textContent).toContain(":84");
    expect(panel.textContent).toContain("آخر زيارة");
    expect(panel.textContent).toContain("عدد الزيارات");
    expect(panel.querySelector(`[${mod.PANEL_COPY_ATTR}]`)).not.toBeNull();

    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(document.querySelector(`[${mod.PANEL_ATTR}]`)).toBeNull();
    expect(badge.getAttribute("aria-expanded")).toBe("false");

    badge.click();
    expect(document.querySelector(`[${mod.PANEL_ATTR}]`)).not.toBeNull();
    document.body.click();
    expect(document.querySelector(`[${mod.PANEL_ATTR}]`)).toBeNull();
    mod.closeDetailsPanel();
  });

  it("keeps non-Google engines such as ZoomEye on text badges without SVG icons", async () => {
    document.body.innerHTML = `
      <div class="search-result">
        <a id="zoom-still-text" href="/search?q=15.161.185.20:84">15.161.185.20:84</a>
      </div>
    `;
    const send = vi.fn(async (entries: Array<{ hostname: string; port?: number }>) =>
      entries.map((entry) =>
        result({
          hostname: entry.hostname,
          status: "exact-port",
          matchedPort: 84,
          visitCount: 1,
          lastVisited: 1000,
          ports: [84],
          paths: ["/"],
        })
      )
    );
    const annotated = await mod.scanAndAnnotate(document, "www.zoomeye.ai", send);
    expect(annotated).toBe(1);
    const link = document.getElementById("zoom-still-text") as HTMLElement;
    const badge = link.nextElementSibling as HTMLElement;
    expect(badge.hasAttribute(mod.BADGE_ATTR)).toBe(true);
    expect(badge.getAttribute("data-ip-tracker-icon")).toBeNull();
    expect(badge.querySelector("svg")).toBeNull();
    expect(badge.textContent).toBe("✓ تمت الزيارة (:84)");
  });
});
