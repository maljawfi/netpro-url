import { isPrivateHost } from "@shared/private-ip";
import { normalizeHostname, normalizeUrl } from "@shared/normalize";
import type { HostRecord, ThemeMode, TrackerSettings } from "@shared/types";
import {
  clearAllRecords,
  exportRecords,
  getSettings,
  importRecords,
  setSettings,
} from "@shared/storage";

export const MAX_IMPORT_FILE_BYTES = 5 * 1024 * 1024;

interface BrowserRuntimeGlobals {
  browser?: { runtime?: { sendMessage?: (message: unknown) => unknown } };
  chrome?: { runtime?: { sendMessage?: (message: unknown) => unknown } };
}

async function notifyBackgroundCacheInvalidation(): Promise<void> {
  try {
    const scope = globalThis as unknown as BrowserRuntimeGlobals;
    const runtime = scope.browser?.runtime ?? scope.chrome?.runtime;
    const result = runtime?.sendMessage?.({ type: "INVALIDATE_CACHE" });
    if (result && typeof (result as Promise<unknown>).then === "function") {
      await result;
    }
  } catch {
    // Background may be unavailable (e.g. extension reloading); storage remains authoritative.
  }
}
const MAX_RENDERED_RESULTS = 200;

export type QuickFilter = "all" | "multi-port" | "private";
export type PopupTab = "records" | "settings";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

export function normalizeTheme(value: unknown): ThemeMode {
  return value === "dark" || value === "light" ? value : "auto";
}

export function applyTheme(doc: Document, theme: ThemeMode): void {
  const mode = normalizeTheme(theme);
  doc.documentElement?.setAttribute("data-theme", mode);
  doc.querySelectorAll<HTMLButtonElement>("[data-theme-option]").forEach((option) => {
    const active = option.getAttribute("data-theme-option") === mode;
    option.classList.toggle("active", active);
    option.setAttribute("aria-checked", active ? "true" : "false");
  });
}

function createTabIcon(doc: Document, tab: PopupTab): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NAMESPACE, "svg") as SVGSVGElement;
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "18");
  svg.setAttribute("height", "18");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const add = (tag: string, attrs: Record<string, string>) => {
    const el = doc.createElementNS(SVG_NAMESPACE, tag);
    for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
    svg.appendChild(el);
  };
  if (tab === "records") {
    add("circle", { cx: "12", cy: "12", r: "3" });
    add("path", {
      d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c0 .66.39 1.26 1 1.51.16.06.33.09.51.09H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z",
    });
  } else {
    add("path", { d: "M4 6h16M4 12h16M4 18h10" });
  }
  return svg;
}

const SVG_SIZES = { width: "14", height: "14" } as const;

function createSvgElement(doc: Document, viewBox: string): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NAMESPACE, "svg") as SVGSVGElement;
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("width", SVG_SIZES.width);
  svg.setAttribute("height", SVG_SIZES.height);
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.5");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  return svg;
}

function appendSvgShape(
  svg: SVGSVGElement,
  doc: Document,
  tag: string,
  attrs: Record<string, string>
): void {
  const el = doc.createElementNS(SVG_NAMESPACE, tag);
  for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
  svg.appendChild(el);
}

export function createFilterChipIcon(doc: Document, filter: QuickFilter): SVGSVGElement {
  const svg = createSvgElement(doc, "0 0 16 16");
  if (filter === "all") {
    appendSvgShape(svg, doc, "circle", { cx: "8", cy: "8", r: "6" });
  } else if (filter === "multi-port") {
    appendSvgShape(svg, doc, "circle", { cx: "5", cy: "8", r: "2" });
    appendSvgShape(svg, doc, "circle", { cx: "11", cy: "8", r: "2" });
  } else {
    appendSvgShape(svg, doc, "rect", { x: "3", y: "4", width: "10", height: "8", rx: "2" });
    appendSvgShape(svg, doc, "line", { x1: "6", y1: "8", x2: "10", y2: "8" });
  }
  return svg;
}

export function createActionIcon(doc: Document, kind: "export-json" | "export-csv" | "import-json"): SVGSVGElement {
  const svg = createSvgElement(doc, "0 0 24 24");
  if (kind === "export-json" || kind === "import-json") {
    appendSvgShape(svg, doc, "rect", { x: "5", y: "5", width: "14", height: "14", rx: "2" });
  }
  if (kind === "export-json") {
    appendSvgShape(svg, doc, "line", { x1: "8", y1: "18", x2: "16", y2: "18" });
    appendSvgShape(svg, doc, "polyline", { points: "12,8 16,14 8,14" });
  } else if (kind === "export-csv") {
    appendSvgShape(svg, doc, "line", { x1: "8", y1: "8", x2: "16", y2: "8" });
    appendSvgShape(svg, doc, "line", { x1: "8", y1: "16", x2: "16", y2: "16" });
    appendSvgShape(svg, doc, "line", { x1: "5", y1: "8", x2: "5", y2: "16" });
    appendSvgShape(svg, doc, "line", { x1: "11", y1: "8", x2: "11", y2: "16" });
  } else {
    appendSvgShape(svg, doc, "polyline", { points: "8,16 8,8 16,8 16,16" });
  }
  return svg;
}

export function getActiveTab(doc: Document): PopupTab {
  return doc.documentElement?.dataset.popupTab === "settings" ? "settings" : "records";
}

export function setActiveTab(doc: Document, tab: PopupTab): void {
  const active: PopupTab = tab === "settings" ? "settings" : "records";
  if (doc.documentElement) doc.documentElement.dataset.popupTab = active;
  const recordsView = doc.getElementById("records-view");
  const settingsView = doc.getElementById("settings-view");
  if (recordsView) recordsView.hidden = active !== "records";
  if (settingsView) settingsView.hidden = active !== "settings";
  const toggleButton = doc.getElementById("tab-toggle-button");
  if (toggleButton) {
    const label = active === "records" ? "فتح الإعدادات" : "العودة إلى السجل";
    toggleButton.setAttribute("aria-label", label);
    toggleButton.title = label;
    toggleButton.setAttribute("aria-pressed", active === "settings" ? "true" : "false");
    toggleButton.replaceChildren(createTabIcon(doc, active));
  }
}

export function parsePortQuery(rawQuery: string): number | null {
  const match = /^(?:port:\s*|:)?(\d{1,5})$/i.exec(rawQuery.trim());
  if (!match) return null;
  const port = Number.parseInt(match[1], 10);
  if (!Number.isFinite(port) || port < 0 || port > 65535) return null;
  return port;
}

export function parseExplicitHostQuery(rawQuery: string): string | null {
  const value = rawQuery.trim();
  if (!value) return null;
  const isIpv4 = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(value);
  const isIpv6 = value.includes(":") && /^\[?[0-9a-fA-F:]+\]?$/.test(value);
  if (!isIpv4 && !isIpv6) return null;
  const hostPart = isIpv6 && !value.startsWith("[") ? `[${value}]` : value;
  try {
    const url = new URL(`http://${hostPart}/`);
    const normalized = normalizeHostname(url.hostname);
    return normalized || null;
  } catch {
    return null;
  }
}

function recordMatchesQuery(record: HostRecord, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (q === "") return true;

  const port = parsePortQuery(q);
  if (port !== null) return record.ports.includes(port);

  if (/^https?:\/\//i.test(q)) {
    const normalized = normalizeUrl(q, true);
    if (normalized) {
      if (record.hostname !== normalized.hostname) return false;
      if (!record.ports.includes(normalized.port)) return false;
      if (normalized.pathname === "/") return true;
      return (record.paths ?? []).some((p) =>
        p.toLowerCase().includes(normalized.pathname.toLowerCase())
      );
    }
    return false;
  }

  const explicitHost = parseExplicitHostQuery(q);
  if (explicitHost) {
    return record.hostname.toLowerCase() === explicitHost.toLowerCase();
  }

  if (record.hostname.toLowerCase().includes(q)) return true;
  if (record.ports.some((p) => String(p) === q)) return true;
  if ((record.paths ?? []).some((p) => p.toLowerCase().includes(q))) return true;
  return false;
}

export function filterRecords(
  records: HostRecord[],
  query: string,
  quickFilter: QuickFilter = "all"
): HostRecord[] {
  const q = query.trim();
  const sorted = [...records].sort((a, b) => b.lastVisited - a.lastVisited);
  const matchesQuery =
    q === "" ? sorted : sorted.filter((record) => recordMatchesQuery(record, q));
  if (quickFilter === "all") return matchesQuery;
  if (quickFilter === "multi-port") {
    return matchesQuery.filter((record) => record.ports.length > 1);
  }
  return matchesQuery.filter((record) => isPrivateHost(record.hostname));
}

export function getQuickFilter(doc: Document): QuickFilter {
  const value = doc.documentElement?.dataset?.ipQuickFilter;
  if (value === "multi-port" || value === "private" || value === "all") return value;
  return "all";
}

export function setQuickFilter(doc: Document, filter: QuickFilter): void {
  if (doc.documentElement) doc.documentElement.dataset.ipQuickFilter = filter;
  const chips = doc.querySelectorAll<HTMLButtonElement>("[data-quick-filter]");
  chips.forEach((chip) => {
    const active = chip.getAttribute("data-quick-filter") === filter;
    chip.classList.toggle("active", active);
    chip.setAttribute("aria-pressed", active ? "true" : "false");
  });
}

export function formatTimestamp(timestamp: number): string {
  try {
    return new Date(timestamp).toLocaleString("ar-EG");
  } catch {
    return new Date(timestamp).toISOString();
  }
}

export function exportBackupJson(records: HostRecord[]): string {
  return JSON.stringify(records, null, 2);
}

export function escapeCsvCell(value: string): string {
  let cell = value ?? "";
  if (/^[=+\-@]/.test(cell)) cell = `'${cell}`;
  if (/[",\r\n]/.test(cell)) cell = `"${cell.replace(/"/g, '""')}"`;
  return cell;
}

export function exportBackupCsv(records: HostRecord[]): string {
  const header = ["hostname", "ports", "visitCount", "lastVisited", "paths"];
  const lines = [header.map(escapeCsvCell).join(",")];
  for (const record of records) {
    const row = [
      record.hostname,
      record.ports.join("|"),
      String(record.visitCount),
      String(record.lastVisited),
      (record.paths ?? []).join(" | "),
    ];
    lines.push(row.map(escapeCsvCell).join(","));
  }
  return lines.join("\r\n");
}

export function formatCopyTarget(record: HostRecord): string {
  const host = record.hostname.includes(":") ? `[${record.hostname}]` : record.hostname;
  if (record.ports.length === 1) return `${host}:${record.ports[0]}`;
  return host;
}

async function copyToClipboard(doc: Document, text: string): Promise<boolean> {
  const nav = doc.defaultView?.navigator ?? (typeof navigator !== "undefined" ? navigator : undefined);
  const clipboard = nav?.clipboard;
  if (!clipboard || typeof clipboard.writeText !== "function") return false;
  try {
    await clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export interface ImportOutcome {
  imported: number;
  rejected: number;
  error?: string;
}

export async function importJsonText(text: string): Promise<ImportOutcome> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { imported: 0, rejected: 0, error: "ملف JSON غير صالح: تعذر تحليل المحتوى" };
  }
  try {
    const result = await importRecords(parsed);
    return { imported: result.imported, rejected: result.rejected };
  } catch (error) {
    return {
      imported: 0,
      rejected: 0,
      error: error instanceof Error ? error.message : "محتوى الاستيراد غير صالح",
    };
  }
}

function getInput(doc: Document): HTMLInputElement {
  return doc.getElementById("search-input") as HTMLInputElement;
}

function setStatus(doc: Document, message: string): void {
  const el = doc.getElementById("status-message");
  if (el) el.textContent = message;
}

export function renderPopup(doc: Document, allRecords: HostRecord[], filter: string, quickFilter: QuickFilter = "all"): void {
  const stats = doc.getElementById("visit-count");
  const list = doc.getElementById("results-list");
  if (!list) return;

  const filtered = filterRecords(allRecords, filter, quickFilter);
  const shown = filtered.slice(0, MAX_RENDERED_RESULTS);
  const totalVisits = allRecords.reduce((sum, r) => sum + r.visitCount, 0);
  if (stats) {
    stats.textContent = `عدد الزيارات: ${totalVisits} — المضيفون: ${allRecords.length} — المعروض: ${shown.length}`;
  }
  const resultsCount = doc.getElementById("results-count");
  if (resultsCount) {
    resultsCount.textContent =
      filtered.length > shown.length
        ? `عدد نتائج البحث: ${shown.length} (من ${filtered.length} مطابق)`
        : `عدد نتائج البحث: ${shown.length}`;
  }

  const nodes: HTMLElement[] = [];
  if (shown.length === 0) {
    const empty = doc.createElement("li");
    empty.className = "empty";
    empty.textContent = "لا توجد نتائج مطابقة";
    nodes.push(empty);
  }

  for (const record of shown) {
    const item = doc.createElement("li");
    item.className = "result-item";

    const host = doc.createElement("div");
    host.className = "result-host";
    host.setAttribute("dir", "ltr");
    host.style.unicodeBidi = "isolate";
    host.textContent = record.hostname;
    item.appendChild(host);

    const copyButton = doc.createElement("button");
    copyButton.type = "button";
    copyButton.className = "copy-button";
    copyButton.textContent = "نسخ";
    copyButton.setAttribute("aria-label", `نسخ ${record.hostname}`);
    copyButton.addEventListener("click", () => {
      void (async () => {
        const value = formatCopyTarget(record);
        const ok = await copyToClipboard(doc, value);
        if (!ok) {
          setStatus(doc, "تعذر النسخ");
          return;
        }
        copyButton.textContent = "تم النسخ";
        copyButton.classList.add("copied");
        setStatus(doc, `تم نسخ ${value}`);
        setTimeout(() => {
          copyButton.textContent = "نسخ";
          copyButton.classList.remove("copied");
        }, 1200);
      })();
    });
    item.appendChild(copyButton);

    const meta = doc.createElement("div");
    meta.className = "result-meta";
    meta.appendChild(doc.createTextNode(`الزيارات: ${record.visitCount} — آخر زيارة: ${formatTimestamp(record.lastVisited)} `));
    for (const port of record.ports) {
      const badge = doc.createElement("span");
      badge.className = "port-badge";
      badge.setAttribute("dir", "ltr");
      badge.style.unicodeBidi = "isolate";
      badge.textContent = `:${port}`;
      meta.appendChild(badge);
    }
    item.appendChild(meta);

    const portsSummary = doc.createElement("div");
    portsSummary.className = "result-ports-summary";
    const portsText = record.ports.length > 0 ? record.ports.map((p) => `:${p}`).join(", ") : "غير متاح";
    portsSummary.textContent = `المنافذ المزارة (${record.ports.length}): ${portsText}`;
    item.appendChild(portsSummary);

    if ((record.paths ?? []).length > 0) {
      const paths = doc.createElement("div");
      paths.className = "result-paths";
      paths.textContent = `الروابط: ${record.paths.slice(-5).join(" | ")}`;
      item.appendChild(paths);
    }

    nodes.push(item);
  }

  list.replaceChildren(...nodes);
}

export async function refreshPopup(doc: Document): Promise<HostRecord[]> {
  const records = await exportRecords();
  renderPopup(doc, records, getInput(doc).value ?? "", getQuickFilter(doc));
  return records;
}

function triggerDownload(
  doc: Document,
  filename: string,
  content: string,
  mimeType = "application/json"
): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = doc.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  doc.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

let initialized = false;

export async function initPopup(doc: Document): Promise<void> {
  if (initialized) return;
  initialized = true;

  const searchInput = getInput(doc);
  const toggle = doc.getElementById("ignore-private-toggle") as HTMLInputElement | null;
  const exportButton = doc.getElementById("export-button");
  const exportCsvButton = doc.getElementById("export-csv-button");
  const importInput = doc.getElementById("import-input") as HTMLInputElement | null;
  const clearButton = doc.getElementById("clear-button");
  const tabToggleButton = doc.getElementById("tab-toggle-button");

  let cached: HostRecord[] = [];

  const update = async () => {
    cached = await refreshPopup(doc);
  };

  tabToggleButton?.addEventListener("click", () => {
    setActiveTab(doc, getActiveTab(doc) === "records" ? "settings" : "records");
  });
  setActiveTab(doc, getActiveTab(doc));

  doc.querySelectorAll<HTMLButtonElement>("[data-theme-option]").forEach((option) => {
    option.addEventListener("click", () => {
      const theme = normalizeTheme(option.getAttribute("data-theme-option"));
      void (async () => {
        try {
          const current = await getSettings();
          const next: TrackerSettings = { ...current, theme };
          await setSettings(next);
          applyTheme(doc, theme);
          setStatus(
            doc,
            theme === "dark"
              ? "تم حفظ المظهر الداكن"
              : theme === "light"
                ? "تم حفظ المظهر الفاتح"
                : "تم حفظ المظهر التلقائي"
          );
        } catch {
          setStatus(doc, "تعذر حفظ المظهر");
        }
      })();
    });
  });

  try {
    const settings = await getSettings();
    if (toggle) toggle.checked = settings.ignorePrivateNetworks;
    applyTheme(doc, normalizeTheme(settings.theme));
  } catch {
    applyTheme(doc, "auto");
    setStatus(doc, "تعذر قراءة الإعدادات؛ تم استخدام الإعدادات الافتراضية");
  }

  searchInput?.addEventListener("input", () => {
    void (async () => {
      cached = await exportRecords();
      renderPopup(doc, cached, searchInput.value ?? "", getQuickFilter(doc));
    })();
  });

  const quickFilterButtons = doc.querySelectorAll<HTMLButtonElement>("[data-quick-filter]");
  quickFilterButtons.forEach((chip) => {
    chip.addEventListener("click", () => {
      const value = chip.getAttribute("data-quick-filter");
      const filter: QuickFilter =
        value === "multi-port" || value === "private" || value === "all" ? value : "all";
      setQuickFilter(doc, filter);
      void (async () => {
        cached = await exportRecords();
        renderPopup(doc, cached, searchInput.value ?? "", filter);
      })();
    });
  });
  const initialChip = doc.querySelector<HTMLButtonElement>(
    `[data-quick-filter="${getQuickFilter(doc)}"]`
  );
  if (initialChip) setQuickFilter(doc, getQuickFilter(doc));

  // Create compact SVG icons for filter chips
  doc.querySelectorAll<HTMLButtonElement>("[data-quick-filter]").forEach((chip) => {
    const filter = chip.getAttribute("data-quick-filter") as QuickFilter;
    chip.appendChild(createFilterChipIcon(doc, filter));
  });

  // Create compact SVG icons for action buttons
  const actionButtonConfigs: Array<{
    id: string;
    kind: "export-json" | "export-csv" | "import-json";
  }> = [
    { id: "export-button", kind: "export-json" },
    { id: "export-csv-button", kind: "export-csv" },
    { id: "import-button", kind: "import-json" },
  ];
  actionButtonConfigs.forEach(({ id, kind }) => {
    const btn = doc.getElementById(id);
    if (btn) btn.appendChild(createActionIcon(doc, kind));
  });

  // Import button triggers hidden file input
  const importButton = doc.getElementById("import-button");
  if (importButton && importInput) {
    importButton.addEventListener("click", () => {
      void importInput.click();
    });
  }

  toggle?.addEventListener("change", () => {
    void (async () => {
      try {
        const current = await getSettings();
        const next: TrackerSettings = {
          ...current,
          ignorePrivateNetworks: toggle.checked,
        };
        await setSettings(next);
        await notifyBackgroundCacheInvalidation();
        setStatus(
          doc,
          toggle.checked
            ? "تم تفعيل تجاهل الشبكات الخاصة"
            : "تم تعطيل تجاهل الشبكات الخاصة (سيتم تسجيل الشبكات الخاصة)"
        );
      } catch {
        setStatus(doc, "تعذر حفظ الإعداد");
      }
    })();
  });

  exportButton?.addEventListener("click", () => {
    void (async () => {
      try {
        const records = await exportRecords();
        const date = new Date().toISOString().slice(0, 10);
        triggerDownload(doc, `netpro-url-${date}.json`, exportBackupJson(records));
        setStatus(doc, `تم تصدير ${records.length} سجل`);
      } catch {
        setStatus(doc, "تعذر التصدير");
      }
    })();
  });

  exportCsvButton?.addEventListener("click", () => {
    void (async () => {
      try {
        const records = await exportRecords();
        const date = new Date().toISOString().slice(0, 10);
        triggerDownload(
          doc,
          `netpro-url-${date}.csv`,
          exportBackupCsv(records),
          "text/csv;charset=utf-8"
        );
        setStatus(doc, `تم تصدير ${records.length} سجل بصيغة CSV`);
      } catch {
        setStatus(doc, "تعذر التصدير");
      }
    })();
  });

  importInput?.addEventListener("change", () => {
    void (async () => {
      const file = importInput.files?.[0];
      if (!file) return;
      try {
        if (file.size > MAX_IMPORT_FILE_BYTES) {
          setStatus(doc, "الملف كبير جداً (الحد الأقصى 5 ميغابايت)");
          return;
        }
        const text = await file.text();
        const outcome = await importJsonText(text);
        if (outcome.error) {
          setStatus(doc, `فشل الاستيراد: ${outcome.error}`);
        } else {
          await notifyBackgroundCacheInvalidation();
          setStatus(
            doc,
            `تم استيراد ${outcome.imported} سجل ورفض ${outcome.rejected} سجل غير صالح`
          );
          await update();
        }
      } catch {
        setStatus(doc, "فشل الاستيراد: تعذر قراءة الملف");
      } finally {
        importInput.value = "";
      }
    })();
  });

  clearButton?.addEventListener("click", () => {
    void (async () => {
      let confirmed = false;
      try {
        const win = doc.defaultView;
        const records = await exportRecords();
        const totalVisits = records.reduce((sum, record) => sum + record.visitCount, 0);
        confirmed = win?.confirm
          ? win.confirm(
              `تأكيد المسح: سيتم حذف ${records.length} مضيف و${totalVisits} زيارة نهائياً ولا يمكن التراجع. متابعة؟`
            )
          : false;
      } catch {
        confirmed = false;
      }
      if (!confirmed) {
        setStatus(doc, "تم إلغاء المسح");
        return;
      }
      try {
        await clearAllRecords();
        await notifyBackgroundCacheInvalidation();
        await update();
        setStatus(doc, "تم مسح جميع السجلات");
      } catch {
        setStatus(doc, "تعذر مسح السجلات");
      }
    })();
  });

  await update();
}

const DISABLE_AUTO_INIT = "__IP_TRACKER_POPUP_DISABLE_AUTO_INIT__";
if (
  typeof document !== "undefined" &&
  document.getElementById("popup-app") &&
  !(globalThis as Record<string, unknown>)[DISABLE_AUTO_INIT]
) {
  void initPopup(document);
}