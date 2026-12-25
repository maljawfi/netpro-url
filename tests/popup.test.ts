// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import "fake-indexeddb/auto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { HostRecord } from "../src/shared/types";
import { DEFAULT_SETTINGS } from "../src/shared/types";
import { listZipEntries } from "../scripts/package.mjs";

const popupMocks = vi.hoisted(() => ({
  sendMessage: vi.fn(async () => ({ ok: true })),
}));

type PopupModule = typeof import("../src/popup/popup");
type StorageModule = typeof import("../src/shared/storage");
let popup: PopupModule;
let storage: StorageModule;

function buildPopupDom(): void {
  document.body.innerHTML = `
    <main id="popup-app">
      <input id="search-input" type="search" value="" />
      <div id="quick-filters">
        <button type="button" class="filter-chip active" data-quick-filter="all" aria-pressed="true">الكل</button>
        <button type="button" class="filter-chip" data-quick-filter="multi-port" aria-pressed="false">منافذ متعددة</button>
        <button type="button" class="filter-chip" data-quick-filter="private" aria-pressed="false">شبكات خاصة</button>
      </div>
      <input id="ignore-private-toggle" type="checkbox" checked />
      <div class="actions" role="group" aria-label="أدوات البيانات">
        <button id="export-button" type="button" class="action-button" aria-label="تصدير JSON" title="تصدير البيانات الحالية كملف JSON">
          <span class="button-text">JSON</span>
        </button>
        <button id="export-csv-button" type="button" class="action-button" aria-label="تصدير CSV" title="تصدير البيانات الحالية كملف CSV">
          <span class="button-text">CSV</span>
        </button>
        <button id="import-button" type="button" class="action-button" aria-label="استيراد JSON" title="استيراد بيانات من ملف JSON">
          <span class="button-text">JSON</span>
        </button>
        <span class="separator" role="separator"></span>
        <button id="clear-button" type="button" class="danger-ghost">مسح السجل</button>
      </div>
      <input id="import-input" type="file" accept="application/json,.json" style="display:none" />
      <p id="status-message"></p>
      <section id="visit-count"></section>
      <p id="results-count"></p>
      <ul id="results-list"></ul>
    </main>
  `;
}

beforeAll(async () => {
  (globalThis as Record<string, unknown>).__IP_TRACKER_POPUP_DISABLE_AUTO_INIT__ = true;
  (globalThis as Record<string, unknown>).chrome = {
    runtime: { sendMessage: popupMocks.sendMessage },
  };
  storage = await import("../src/shared/storage");
  popup = await import("../src/popup/popup");
  buildPopupDom();
  await popup.initPopup(document);
});

beforeEach(async () => {
  popupMocks.sendMessage.mockClear();
  await storage.clearAllRecords();
  await storage.setSettings({ ...DEFAULT_SETTINGS });
  const input = document.getElementById("search-input") as HTMLInputElement;
  input.value = "";
  const toggle = document.getElementById("ignore-private-toggle") as HTMLInputElement;
  toggle.checked = true;
  const status = document.getElementById("status-message");
  if (status) status.textContent = "";
  popup.setQuickFilter(document, "all");
  await popup.refreshPopup(document);
});

function rec(partial: Partial<HostRecord> & { hostname: string }): HostRecord {
  return {
    lastVisited: 1000,
    visitCount: 1,
    ports: [80],
    paths: [],
    ...partial,
  };
}

describe("filterRecords", () => {
  const records = [
    rec({ hostname: "15.161.185.20", ports: [84, 8787], paths: ["/", "/v1"], visitCount: 4 }),
    rec({ hostname: "example.com", ports: [443], paths: ["/docs"], visitCount: 2 }),
  ];

  it("matches by IP fragment", () => {
    expect(popup.filterRecords(records, "15.161").map((r) => r.hostname)).toEqual([
      "15.161.185.20",
    ]);
  });

  it("matches by exact port with or without colon", () => {
    expect(popup.filterRecords(records, "8787").map((r) => r.hostname)).toEqual([
      "15.161.185.20",
    ]);
    expect(popup.filterRecords(records, ":84").map((r) => r.hostname)).toEqual([
      "15.161.185.20",
    ]);
    expect(popup.filterRecords(records, "443").map((r) => r.hostname)).toEqual(["example.com"]);
  });

  it("matches by URL path fragment", () => {
    expect(popup.filterRecords(records, "/v1").map((r) => r.hostname)).toEqual([
      "15.161.185.20",
    ]);
    expect(popup.filterRecords(records, "docs").map((r) => r.hostname)).toEqual(["example.com"]);
  });

  it("returns all records sorted by lastVisited for empty query", () => {
    const sorted = popup.filterRecords(
      [
        rec({ hostname: "old.example", lastVisited: 1 }),
        rec({ hostname: "new.example", lastVisited: 2 }),
      ],
      "  "
    );
    expect(sorted.map((r) => r.hostname)).toEqual(["new.example", "old.example"]);
  });

  it("returns empty for no match", () => {
    expect(popup.filterRecords(records, "does-not-exist")).toEqual([]);
  });

  it("supports explicit ports (:84, port:84, 84)", () => {
    expect(popup.filterRecords(records, ":84").map((r) => r.hostname)).toEqual([
      "15.161.185.20",
    ]);
    expect(popup.filterRecords(records, "port:84").map((r) => r.hostname)).toEqual([
      "15.161.185.20",
    ]);
    expect(popup.filterRecords(records, "port: 8787").map((r) => r.hostname)).toEqual([
      "15.161.185.20",
    ]);
    expect(popup.filterRecords(records, "443").map((r) => r.hostname)).toEqual(["example.com"]);
    expect(popup.filterRecords(records, "port:99999")).toEqual([]);
  });

  it("supports explicit IPv4 and IPv6 host queries", () => {
    const withV6 = [
      ...records,
      rec({ hostname: "2001:db8::1", ports: [8080], paths: ["/ipv6"] }),
    ];
    expect(popup.filterRecords(withV6, "15.161.185.20").map((r) => r.hostname)).toEqual([
      "15.161.185.20",
    ]);
    expect(popup.filterRecords(withV6, "[2001:db8::1]").map((r) => r.hostname)).toEqual([
      "2001:db8::1",
    ]);
    expect(popup.filterRecords(withV6, "2001:db8::1").map((r) => r.hostname)).toEqual([
      "2001:db8::1",
    ]);
    expect(popup.filterRecords(withV6, "2001:DB8::1").map((r) => r.hostname)).toEqual([
      "2001:db8::1",
    ]);
  });

  it("supports full URL and path queries after safe normalization", () => {
    const withPaths = [
      rec({ hostname: "15.161.185.20", ports: [84, 8787], paths: ["/", "/v1"] }),
      rec({ hostname: "example.com", ports: [443], paths: ["/docs/start"] }),
    ];
    expect(
      popup.filterRecords(withPaths, "http://15.161.185.20:84/").map((r) => r.hostname)
    ).toEqual(["15.161.185.20"]);
    expect(
      popup
        .filterRecords(withPaths, "https://example.com:443/docs/start?utm_source=x")
        .map((r) => r.hostname)
    ).toEqual(["example.com"]);
    expect(popup.filterRecords(withPaths, "/v1").map((r) => r.hostname)).toEqual([
      "15.161.185.20",
    ]);
    expect(popup.filterRecords(withPaths, "https://example.com:80/docs/start")).toEqual([]);
    expect(popup.filterRecords(withPaths, "http://[bad")).toEqual([]);
  });
});

describe("popup rendering and search", () => {
  it("renders visit counter, host, ports and paths after visits", async () => {
    await storage.upsertVisit("15.161.185.20", 84, 1000, "/");
    await storage.upsertVisit("15.161.185.20", 8787, 2000, "/v1");
    await popup.refreshPopup(document);

    const stats = document.getElementById("visit-count")?.textContent ?? "";
    expect(stats).toContain("عدد الزيارات: 2");
    expect(stats).toContain("المضيفون: 1");

    const items = document.querySelectorAll("#results-list .result-item");
    expect(items).toHaveLength(1);
    expect(items[0].querySelector(".result-host")?.textContent).toBe("15.161.185.20");
    const portTexts = Array.from(items[0].querySelectorAll(".port-badge")).map(
      (el) => el.textContent
    );
    expect(portTexts).toEqual([":84", ":8787"]);
    expect(items[0].querySelector(".result-paths")?.textContent).toContain("/v1");
    expect(document.getElementById("results-count")?.textContent).toBe("عدد نتائج البحث: 1");
  });

  it("updates the visible results counter with filtering", async () => {
    await storage.upsertVisit("15.161.185.20", 84, 1000, "/");
    await storage.upsertVisit("other.example", 443, 2000, "/");
    await popup.refreshPopup(document);
    expect(document.getElementById("results-count")?.textContent).toBe("عدد نتائج البحث: 2");

    const input = document.getElementById("search-input") as HTMLInputElement;
    input.value = "port:84";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => {
      expect(document.getElementById("results-count")?.textContent).toBe(
        "عدد نتائج البحث: 1"
      );
    });
  });

  it("filters results live as user types in search input", async () => {
    await storage.upsertVisit("15.161.185.20", 84, 1000, "/");
    await storage.upsertVisit("15.161.185.20", 8787, 2000, "/v1");
    await storage.upsertVisit("other.example", 443, 3000, "/docs");
    await popup.refreshPopup(document);

    const input = document.getElementById("search-input") as HTMLInputElement;
    input.value = "8787";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => {
      expect(document.querySelectorAll("#results-list .result-item")).toHaveLength(1);
    });
    expect(document.querySelector(".result-host")?.textContent).toBe("15.161.185.20");

    input.value = "no-such-host";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => {
      expect(document.querySelector("#results-list .empty")).not.toBeNull();
    });

    input.value = "";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.waitFor(() => {
      expect(document.querySelectorAll("#results-list .result-item")).toHaveLength(2);
    });
  });

  it("renders malicious path text without creating HTML elements", async () => {
    const payload = `<img src=x onerror="window.__popupXss=1"><script>alert(1)</script>`;
    await storage.importRecords([
      rec({ hostname: "safe.example", ports: [80], paths: [payload] }),
    ]);
    await popup.refreshPopup(document);

    const list = document.getElementById("results-list") as HTMLElement;
    expect(list.querySelector("img")).toBeNull();
    expect(list.querySelector("script")).toBeNull();
    expect(list.querySelector("[onerror]")).toBeNull();
    expect((window as unknown as Record<string, unknown>).__popupXss).toBeUndefined();
    expect(list.querySelector(".result-paths")?.textContent).toContain(payload);
  });
});

describe("settings toggle", () => {
  it("persists ignorePrivateNetworks through existing settings interface", async () => {
    const toggle = document.getElementById("ignore-private-toggle") as HTMLInputElement;
    expect(toggle.checked).toBe(true);

    toggle.checked = false;
    toggle.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(async () => {
      expect((await storage.getSettings()).ignorePrivateNetworks).toBe(false);
    });

    toggle.checked = true;
    toggle.dispatchEvent(new Event("change", { bubbles: true }));
    await vi.waitFor(async () => {
      expect((await storage.getSettings()).ignorePrivateNetworks).toBe(true);
    });
    expect(document.getElementById("status-message")?.textContent).toContain("تجاهل الشبكات الخاصة");
    expect(popupMocks.sendMessage).toHaveBeenCalledWith({ type: "INVALIDATE_CACHE" });
  });
});

describe("local fonts, build artifacts and release safety", () => {
  function walkFiles(dir: string, out: string[] = []): string[] {
    if (!existsSync(dir)) return out;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walkFiles(full, out);
      else out.push(full);
    }
    return out;
  }

  it("uses only local @font-face paths and bundles fonts into both dist targets", () => {
    const root = resolve(".");
    const css = readFileSync(resolve(root, "src/popup/popup.css"), "utf8");
    expect(css).toContain("@font-face");
    expect(css).toContain('url("../fonts/cairo-arabic.woff2")');
    expect(css).toContain('url("../fonts/cairo-latin.woff2")');
    expect(css).not.toMatch(/url\(\s*["']?https?:\/\//i);
    expect(css).not.toContain("@import");

    for (const target of ["chromium", "firefox"]) {
      const distDir = resolve(root, "dist", target);
      expect(existsSync(join(distDir, "fonts", "cairo-arabic.woff2"))).toBe(true);
      expect(existsSync(join(distDir, "fonts", "cairo-latin.woff2"))).toBe(true);
      const builtCss = readFileSync(join(distDir, "popup", "popup.css"), "utf8");
      expect(builtCss).toContain("url(\"../fonts/cairo-arabic.woff2\")");
      expect(builtCss).toContain("url(\"../fonts/cairo-latin.woff2\")");
    }
  });

  it("packages local fonts into zip/xpi and keeps dist/releases free of pem files", () => {
    const root = resolve(".");
    const zipEntries = listZipEntries(join(root, "releases", "netpro-url-chromium.zip"));
    const xpiEntries = listZipEntries(join(root, "releases", "netpro-url-firefox.xpi"));
    for (const entries of [zipEntries, xpiEntries]) {
      expect(entries).toContain("fonts/cairo-arabic.woff2");
      expect(entries).toContain("fonts/cairo-latin.woff2");
      expect(entries).toContain("popup/popup.css");
      expect(entries.some((name) => name.toLowerCase().endsWith(".pem"))).toBe(false);
    }

    const pemFiles = [
      ...walkFiles(resolve(root, "dist")),
      ...walkFiles(resolve(root, "releases")),
    ].filter((file) => file.toLowerCase().endsWith(".pem"));
    expect(pemFiles).toEqual([]);
  });

  it("never uses innerHTML/outerHTML/insertAdjacentHTML in source files", () => {
    const root = resolve(".");
    const sourceFiles = walkFiles(resolve(root, "src")).filter((f) => f.endsWith(".ts"));
    expect(sourceFiles.length).toBeGreaterThan(0);
    for (const file of sourceFiles) {
      const content = readFileSync(file, "utf8");
      expect(content).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/);
    }
  });
});

describe("JSON export and strict import validation", () => {
  it("serializes records as valid JSON array", () => {
    const records = [rec({ hostname: "export.example", ports: [8080], paths: ["/api"] })];
    const text = popup.exportBackupJson(records);
    expect(JSON.parse(text)).toEqual(records);
  });

  it("rejects malformed JSON and non-array payloads without throwing", async () => {
    const badJson = await popup.importJsonText("{not json");
    expect(badJson.error).toBeDefined();
    expect(badJson.imported).toBe(0);

    const nonArray = await popup.importJsonText(JSON.stringify({ hostname: "x.example" }));
    expect(nonArray.error).toBeDefined();
    expect(nonArray.imported).toBe(0);
  });

  it("imports valid records and rejects schema/type/bound violations", async () => {
    const hugePaths = Array.from({ length: storage.MAX_PATHS_PER_RECORD + 1 }, () => "/x");
    const payload = [
      rec({ hostname: "valid.example", ports: [80], paths: ["/ok"] }),
      { hostname: "short-path.example", ports: [80], lastVisited: 1000, visitCount: 1, paths: hugePaths },
      {
        hostname: "long-path.example",
        ports: [80],
        lastVisited: 1000,
        visitCount: 1,
        paths: ["/" + "a".repeat(storage.MAX_PATH_LENGTH)],
      },
      { hostname: "<script>alert(1)</script>", ports: [80], lastVisited: 1000, visitCount: 1 },
      { hostname: "bad-port.example", ports: [70000], lastVisited: 1000, visitCount: 1 },
      { hostname: "bad-count.example", ports: [80], lastVisited: 1000, visitCount: -5 },
      { hostname: "bad-time.example", ports: [80], lastVisited: "not-a-number", visitCount: 1 },
      { hostname: "x".repeat(storage.MAX_HOSTNAME_LENGTH + 1), ports: [80], lastVisited: 1, visitCount: 1 },
      { hostname: "non-string-path.example", ports: [80], lastVisited: 1, visitCount: 1, paths: [123] },
    ];

    const outcome = await popup.importJsonText(JSON.stringify(payload));
    expect(outcome.error).toBeUndefined();
    expect(outcome.imported).toBe(1);
    expect(outcome.rejected).toBe(payload.length - 1);

    const matches = await storage.getMatchesForHosts(["valid.example", "bad-port.example"]);
    expect(matches[0].status).toBe("exact-port");
    expect(matches[1].status).toBe("none");
  });

  it("rejects oversized import batches with a bounded error instead of throwing", async () => {
    const oversized = Array.from({ length: storage.MAX_IMPORT_RECORDS + 1 }, (_, i) =>
      rec({ hostname: `h${i}.example` })
    );
    const outcome = await popup.importJsonText(JSON.stringify(oversized));
    expect(outcome.error).toBeDefined();
    expect(outcome.imported).toBe(0);
  });

  it("sanitizes imported records to known fields and normalizes hostname", async () => {
    const outcome = await popup.importJsonText(
      JSON.stringify([
        {
          hostname: "MIXED.example",
          ports: [443, 80, 443],
          lastVisited: 1234,
          visitCount: 2,
          paths: ["/a"],
          extra: "ignored",
        },
      ])
    );
    expect(outcome.imported).toBe(1);
    const records = await storage.exportRecords();
    const imported = records.find((r) => r.hostname === "mixed.example");
    expect(imported).toBeDefined();
    expect(imported?.ports).toEqual([80, 443]);
    expect("extra" in (imported as unknown as Record<string, unknown>)).toBe(false);
  });
});

describe("export and clear buttons", () => {
  it("exports via button and triggers download of JSON backup", async () => {
    await storage.upsertVisit("15.161.185.20", 84, 1000, "/");
    await popup.refreshPopup(document);

    const createObjectURL = vi.fn(() => "blob:mock");
    const revokeObjectURL = vi.fn();
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    Object.defineProperty(URL, "createObjectURL", { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, "revokeObjectURL", { value: revokeObjectURL, configurable: true });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);

    try {
      const button = document.getElementById("export-button") as HTMLButtonElement;
      button.click();
      await vi.waitFor(() => {
        expect(document.getElementById("status-message")?.textContent).toContain("تم تصدير 1");
      });
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
    } finally {
      clickSpy.mockRestore();
      Object.defineProperty(URL, "createObjectURL", { value: originalCreate, configurable: true });
      Object.defineProperty(URL, "revokeObjectURL", { value: originalRevoke, configurable: true });
    }
  });

  it("requires confirmation before clearing and cancels when declined", async () => {
    await storage.upsertVisit("keep.example", 80, 1000, "/");
    await popup.refreshPopup(document);

    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    const clearButton = document.getElementById("clear-button") as HTMLButtonElement;
    clearButton.click();
    await vi.waitFor(() => {
      expect(document.getElementById("status-message")?.textContent).toContain("إلغاء المسح");
    });
    expect(await storage.exportRecords()).toHaveLength(1);

    confirmSpy.mockReturnValue(true);
    clearButton.click();
    await vi.waitFor(() => {
      expect(document.getElementById("status-message")?.textContent).toContain("تم مسح جميع السجلات");
    });
    expect(await storage.exportRecords()).toHaveLength(0);
    await vi.waitFor(() => {
      expect(document.querySelectorAll("#results-list .result-item")).toHaveLength(0);
    });
    expect(popupMocks.sendMessage).toHaveBeenCalledWith({ type: "INVALIDATE_CACHE" });
    confirmSpy.mockRestore();
  });
});

describe("CSV export and copy button", () => {
  it("escapes CSV values and neutralizes formula injection prefixes", () => {
    expect(popup.escapeCsvCell("=1+1")).toBe("'=1+1");
    expect(popup.escapeCsvCell("+cmd")).toBe("'+cmd");
    expect(popup.escapeCsvCell("-2+3")).toBe("'-2+3");
    expect(popup.escapeCsvCell("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(popup.escapeCsvCell('a,b "quoted"')).toBe('"a,b ""quoted"""');

    const records = [
      rec({
        hostname: '=HYPERLINK("http://evil.example")',
        ports: [84],
        visitCount: 2,
        lastVisited: 1234,
        paths: ["+cmd", "-1+1", "@SUM(A1)"],
      }),
      rec({
        hostname: "plain.example",
        ports: [80, 443],
        paths: ["/a,b", '/quote"x'],
      }),
    ];
    const csv = popup.exportBackupCsv(records);
    const lines = csv.split("\r\n");
    expect(lines[0]).toBe("hostname,ports,visitCount,lastVisited,paths");
    expect(lines[1]).toContain(`"'=HYPERLINK(""http://evil.example"")"`);
    expect(lines[1]).toContain("'+cmd | -1+1 | @SUM(A1)");
    expect(lines[2]).toContain("plain.example,80|443,1,1000");
    expect(lines[2]).toContain(`"/a,b | /quote""x"`);
    expect(csv).not.toContain(`\n=HYPERLINK`);
  });

  it("exports CSV via the dedicated button and triggers a .csv download", async () => {
    await storage.upsertVisit("csv.example", 8080, 1000, "/api");
    await popup.refreshPopup(document);

    const createObjectURL = vi.fn(() => "blob:csv");
    const revokeObjectURL = vi.fn();
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    Object.defineProperty(URL, "createObjectURL", { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, "revokeObjectURL", { value: revokeObjectURL, configurable: true });
    const downloads: string[] = [];
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(function (this: HTMLAnchorElement) {
        downloads.push(this.download);
      });

    try {
      const button = document.getElementById("export-csv-button") as HTMLButtonElement;
      button.click();
      await vi.waitFor(() => {
        expect(document.getElementById("status-message")?.textContent).toContain("CSV");
      });
      expect(createObjectURL).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
      expect(downloads).toHaveLength(1);
      expect(downloads[0]).toMatch(/^netpro-url-\d{4}-\d{2}-\d{2}\.csv$/);
    } finally {
      clickSpy.mockRestore();
      Object.defineProperty(URL, "createObjectURL", { value: originalCreate, configurable: true });
      Object.defineProperty(URL, "revokeObjectURL", { value: originalRevoke, configurable: true });
    }
  });

  it("renders a copy button per record that copies hostname:port and shows brief feedback", async () => {
    await storage.upsertVisit("15.161.185.20", 84, 1000, "/");
    await popup.refreshPopup(document);

    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    try {
      const copyButton = document.querySelector(".copy-button") as HTMLButtonElement;
      expect(copyButton).not.toBeNull();
      expect(copyButton.textContent).toBe("نسخ");
      copyButton.click();

      await vi.waitFor(() => {
        expect(copyButton.textContent).toBe("تم النسخ");
      });
      expect(writeText).toHaveBeenCalledWith("15.161.185.20:84");
      expect(document.getElementById("status-message")?.textContent).toContain(
        "تم نسخ 15.161.185.20:84"
      );
      expect(copyButton.classList.contains("copied")).toBe(true);
    } finally {
      Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    }

    const multi = rec({ hostname: "multi.example", ports: [80, 443] });
    expect(popup.formatCopyTarget(multi)).toBe("multi.example");
    const single = rec({ hostname: "single.example", ports: [8080] });
    expect(popup.formatCopyTarget(single)).toBe("single.example:8080");
    const ipv6 = rec({ hostname: "2001:db8::1", ports: [8080] });
    expect(popup.formatCopyTarget(ipv6)).toBe("[2001:db8::1]:8080");
  });
});

describe("quick filters, ports summary and explicit confirmation UX", () => {
  it("filters records with multi-port and private quick filters", () => {
    const records = [
      rec({ hostname: "15.161.185.20", ports: [84, 8787], paths: ["/v1"] }),
      rec({ hostname: "single.example", ports: [443] }),
      rec({ hostname: "192.168.1.5", ports: [80] }),
    ];
    expect(popup.filterRecords(records, "", "multi-port").map((r) => r.hostname)).toEqual([
      "15.161.185.20",
    ]);
    expect(popup.filterRecords(records, "", "private").map((r) => r.hostname)).toEqual([
      "192.168.1.5",
    ]);
    expect(popup.filterRecords(records, "single", "multi-port")).toEqual([]);
    expect(popup.filterRecords(records, "single", "all").map((r) => r.hostname)).toEqual([
      "single.example",
    ]);
  });

  it("applies quick filter chips to the rendered list and updates aria-pressed", async () => {
    await storage.upsertVisit("15.161.185.20", 84, 1000, "/");
    await storage.upsertVisit("15.161.185.20", 8787, 2000, "/v1");
    await storage.upsertVisit("single.example", 443, 3000, "/");
    await storage.upsertVisit("192.168.1.5", 80, 4000, "/admin");
    await popup.refreshPopup(document);

    const allChip = document.querySelector('[data-quick-filter="all"]') as HTMLButtonElement;
    const multiChip = document.querySelector(
      '[data-quick-filter="multi-port"]'
    ) as HTMLButtonElement;
    const privateChip = document.querySelector(
      '[data-quick-filter="private"]'
    ) as HTMLButtonElement;

    multiChip.click();
    await vi.waitFor(() => {
      expect(document.querySelectorAll("#results-list .result-item")).toHaveLength(1);
    });
    expect(document.querySelector(".result-host")?.textContent).toBe("15.161.185.20");
    expect(multiChip.getAttribute("aria-pressed")).toBe("true");
    expect(allChip.getAttribute("aria-pressed")).toBe("false");
    expect(popup.getQuickFilter(document)).toBe("multi-port");

    privateChip.click();
    await vi.waitFor(() => {
      expect(document.querySelector(".result-host")?.textContent).toBe("192.168.1.5");
    });
    expect(privateChip.getAttribute("aria-pressed")).toBe("true");
    expect(popup.getQuickFilter(document)).toBe("private");

    allChip.click();
    await vi.waitFor(() => {
      expect(document.querySelectorAll("#results-list .result-item")).toHaveLength(3);
    });
    expect(popup.getQuickFilter(document)).toBe("all");
  });

  it("renders a compact visited-ports summary alongside port badges", async () => {
    await storage.upsertVisit("15.161.185.20", 84, 1000, "/");
    await storage.upsertVisit("15.161.185.20", 8787, 2000, "/v1");
    await popup.refreshPopup(document);
    const summary = document.querySelector(".result-ports-summary");
    expect(summary?.textContent).toBe("المنافذ المزارة (2): :84, :8787");
  });

  it("uses an explicit confirmation message including record and visit counts before clearing", async () => {
    await storage.upsertVisit("clear-a.example", 80, 1000, "/");
    await storage.upsertVisit("clear-a.example", 80, 2000, "/");
    await storage.upsertVisit("clear-b.example", 443, 3000, "/");
    await popup.refreshPopup(document);

    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    const clearButton = document.getElementById("clear-button") as HTMLButtonElement;
    clearButton.click();
    await vi.waitFor(() => {
      expect(document.getElementById("status-message")?.textContent).toContain("إلغاء المسح");
    });
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    const message = confirmSpy.mock.calls[0]?.[0] as string;
    expect(message).toContain("تأكيد المسح");
    expect(message).toContain("2 مضيف");
    expect(message).toContain("3 زيارة");
    expect(await storage.exportRecords()).toHaveLength(2);
    confirmSpy.mockRestore();
  });

  it("imports via the file input and sends INVALIDATE_CACHE afterwards", async () => {
    const importInput = document.getElementById("import-input") as HTMLInputElement;
    const payload = JSON.stringify([
      rec({ hostname: "ui-import.example", ports: [8080], visitCount: 2, paths: ["/api"] }),
    ]);
    const fakeFile = {
      size: payload.length,
      text: async () => payload,
    } as unknown as File;
    Object.defineProperty(importInput, "files", { configurable: true, value: [fakeFile] });
    try {
      importInput.dispatchEvent(new Event("change", { bubbles: true }));
      await vi.waitFor(() => {
        expect(document.getElementById("status-message")?.textContent).toContain(
          "تم استيراد 1 سجل"
        );
      });
      expect(popupMocks.sendMessage).toHaveBeenCalledWith({ type: "INVALIDATE_CACHE" });
      expect(await storage.exportRecords()).toHaveLength(1);
    } finally {
      Object.defineProperty(importInput, "files", { configurable: true, value: null });
    }
  });
});

describe("filter chips and action buttons with SVG icons", () => {
  it("renders compact filter chip SVGs with aria-pressed", async () => {
    await storage.upsertVisit("15.161.185.20", 84, 1000, "/");
    await popup.refreshPopup(document);

    const allChip = document.querySelector('[data-quick-filter="all"]') as HTMLButtonElement;
    const multiChip = document.querySelector(
      '[data-quick-filter="multi-port"]'
    ) as HTMLButtonElement;
    const privateChip = document.querySelector(
      '[data-quick-filter="private"]'
    ) as HTMLButtonElement;

    expect(allChip.getAttribute("aria-pressed")).toBe("true");
    expect(multiChip.getAttribute("aria-pressed")).toBe("false");
    expect(privateChip.getAttribute("aria-pressed")).toBe("false");

    expect(allChip.querySelectorAll<SVGSVGElement>("svg").length).toBeGreaterThan(0);
    expect(multiChip.querySelectorAll<SVGSVGElement>("svg").length).toBeGreaterThan(0);
    expect(privateChip.querySelectorAll<SVGSVGElement>("svg").length).toBeGreaterThan(0);
  });

  it("creates icon SVGs on action buttons (export JSON / CSV / import JSON)", async () => {
    await storage.upsertVisit("15.161.185.20", 84, 1000, "/");
    await popup.refreshPopup(document);

    const exportBtn = document.getElementById("export-button") as HTMLButtonElement;
    const csvBtn = document.getElementById("export-csv-button") as HTMLButtonElement;
    const importBtn = document.getElementById("import-button") as HTMLButtonElement;

    expect(exportBtn.querySelector<SVGSVGElement>("svg")).not.toBeNull();
    expect(csvBtn.querySelector<SVGSVGElement>("svg")).not.toBeNull();
    expect(importBtn.querySelector<SVGSVGElement>("svg")).not.toBeNull();

    expect(exportBtn.getAttribute("aria-label")).toBe("تصدير JSON");
    expect(exportBtn.title).toBe("تصدير البيانات الحالية كملف JSON");
    expect(csvBtn.getAttribute("aria-label")).toBe("تصدير CSV");
    expect(csvBtn.title).toBe("تصدير البيانات الحالية كملف CSV");
    expect(importBtn.getAttribute("aria-label")).toBe("استيراد JSON");
    expect(importBtn.title).toBe("استيراد بيانات من ملف JSON");
  });

  it("adds separator element before clear button", async () => {
    await storage.upsertVisit("keep.example", 80, 1000, "/");
    await popup.refreshPopup(document);

    expect(document.querySelectorAll(".separator").length).toBeGreaterThanOrEqual(1);
    const clearButton = document.getElementById("clear-button") as HTMLButtonElement;
    expect(clearButton.classList.contains("danger-ghost")).toBe(true);
  });

  it("makes clear button a quiet danger-ghost with integrated confirmation", async () => {
    await storage.upsertVisit("clear-a.example", 80, 1000, "/");
    await storage.upsertVisit("clear-b.example", 443, 3000, "/");
    await popup.refreshPopup(document);

    const clearButton = document.getElementById("clear-button") as HTMLButtonElement;
    expect(clearButton.classList.contains("danger-ghost")).toBe(true);

    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    clearButton.click();
    await vi.waitFor(() => {
      expect(document.getElementById("status-message")?.textContent).toContain("إلغاء المسح");
    });
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    confirmSpy.mockRestore();
  });

  it("import button triggers hidden file input", async () => {
    const payloadJson = JSON.stringify([
      rec({ hostname: "import-trigger.example", ports: [8080], visitCount: 1, paths: ["/api"] }),
    ]);
    const fakeFile = {
      size: payloadJson.length,
      text: async () => payloadJson,
    } as unknown as File;
    const importInput = document.getElementById("import-input") as HTMLInputElement;
    Object.defineProperty(importInput, "files", { configurable: true, value: [fakeFile] });
    try {
      importInput.dispatchEvent(new Event("change", { bubbles: true }));
      await vi.waitFor(() => {
        expect(document.getElementById("status-message")?.textContent).toContain(
          "تم استيراد 1 سجل"
        );
      });
    } finally {
      Object.defineProperty(importInput, "files", { configurable: true, value: null });
    }
  });
});