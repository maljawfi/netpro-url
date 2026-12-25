// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import "fake-indexeddb/auto";
import type { HostRecord } from "../src/shared/types"; import { DEFAULT_SETTINGS } from "../src/shared/types";

type PopupModule = typeof import("../src/popup/popup");
type StorageModule = typeof import("../src/shared/storage");
let popup: PopupModule;
let storage: StorageModule;

function buildPopupDom(): void {
  document.body.innerHTML = `
    <main id="popup-app">
      <input id="search-input" type="search" value="" />
      <input id="ignore-private-toggle" type="checkbox" checked />
      <button id="export-button" type="button">تصدير</button>
      <input id="import-input" type="file" />
      <button id="clear-button" type="button">مسح</button>
      <p id="status-message"></p>
      <section id="visit-count"></section>
      <ul id="results-list"></ul>
    </main>
  `;
}

beforeAll(async () => {
  (globalThis as Record<string, unknown>).__IP_TRACKER_POPUP_DISABLE_AUTO_INIT__ = true;
  storage = await import("../src/shared/storage");
  popup = await import("../src/popup/popup");
  buildPopupDom();
  await popup.initPopup(document);
});

beforeEach(async () => {
  await storage.clearAllRecords();
  await storage.setSettings({ ...DEFAULT_SETTINGS });
  const input = document.getElementById("search-input") as HTMLInputElement;
  input.value = "";
  const toggle = document.getElementById("ignore-private-toggle") as HTMLInputElement;
  toggle.checked = true;
  const status = document.getElementById("status-message");
  if (status) status.textContent = "";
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
    confirmSpy.mockRestore();
  });
});