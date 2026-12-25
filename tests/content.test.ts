// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, beforeAll, afterEach } from "vitest";
import type { MatchResult } from "../src/shared/types";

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
    expect(badge84.hasAttribute(mod.BADGE_ATTR)).toBe(true);
    expect(badge84.textContent).toBe("✓ تمت الزيارة (:84)");

    const badge8787 = a8787.nextElementSibling as HTMLElement;
    expect(badge8787.textContent).toBe("⚠ نفس الـ IP (زُرت سابقاً: :84)");

    const badgeIpv6 = aipv6.nextElementSibling as HTMLElement;
    expect(badgeIpv6.textContent).toBe("✓ تمت الزيارة (:8080)");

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
    expect(document.querySelector("svg")).toBeNull();
    expect(document.querySelector("script")).toBeNull();
    expect(document.querySelector("[onerror]")).toBeNull();
    expect(document.querySelector("[onload]")).toBeNull();
    expect((window as unknown as Record<string, unknown>).__ipTrackerXss).toBeUndefined();

    const anchor = document.getElementById("xss") as HTMLAnchorElement;
    const badge = anchor.nextElementSibling as HTMLElement;
    expect(badge.textContent).toBe("✓ تمت الزيارة (:8080)");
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