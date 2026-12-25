import type { HostRecord, TrackerSettings } from "@shared/types";
import {
  clearAllRecords,
  exportRecords,
  getSettings,
  importRecords,
  setSettings,
} from "@shared/storage";

export const MAX_IMPORT_FILE_BYTES = 5 * 1024 * 1024;
const MAX_RENDERED_RESULTS = 200;

export function filterRecords(records: HostRecord[], query: string): HostRecord[] {
  const q = query.trim().toLowerCase();
  const sorted = [...records].sort((a, b) => b.lastVisited - a.lastVisited);
  if (q === "") return sorted;
  const portQuery = /^:?(\d{1,5})$/.exec(q)?.[1];
  return sorted.filter((record) => {
    if (record.hostname.toLowerCase().includes(q)) return true;
    if (portQuery !== undefined && record.ports.some((p) => String(p) === portQuery)) return true;
    if (portQuery === undefined && record.ports.some((p) => String(p) === q)) return true;
    if ((record.paths ?? []).some((p) => p.toLowerCase().includes(q))) return true;
    return false;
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

export function renderPopup(doc: Document, allRecords: HostRecord[], filter: string): void {
  const stats = doc.getElementById("visit-count");
  const list = doc.getElementById("results-list");
  if (!list) return;

  const filtered = filterRecords(allRecords, filter);
  const shown = filtered.slice(0, MAX_RENDERED_RESULTS);
  const totalVisits = allRecords.reduce((sum, r) => sum + r.visitCount, 0);
  if (stats) {
    stats.textContent = `عدد الزيارات: ${totalVisits} — المضيفون: ${allRecords.length} — المعروض: ${shown.length}`;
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
    host.textContent = record.hostname;
    item.appendChild(host);

    const meta = doc.createElement("div");
    meta.className = "result-meta";
    meta.appendChild(doc.createTextNode(`الزيارات: ${record.visitCount} — آخر زيارة: ${formatTimestamp(record.lastVisited)} `));
    for (const port of record.ports) {
      const badge = doc.createElement("span");
      badge.className = "port-badge";
      badge.textContent = `:${port}`;
      meta.appendChild(badge);
    }
    item.appendChild(meta);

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
  renderPopup(doc, records, getInput(doc).value ?? "");
  return records;
}

function triggerDownload(doc: Document, filename: string, content: string): void {
  const blob = new Blob([content], { type: "application/json" });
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
  const importInput = doc.getElementById("import-input") as HTMLInputElement | null;
  const clearButton = doc.getElementById("clear-button");

  let cached: HostRecord[] = [];

  const update = async () => {
    cached = await refreshPopup(doc);
  };

  try {
    const settings = await getSettings();
    if (toggle) toggle.checked = settings.ignorePrivateNetworks;
  } catch {
    setStatus(doc, "تعذر قراءة الإعدادات؛ تم استخدام الإعدادات الافتراضية");
  }

  searchInput?.addEventListener("input", () => {
    void (async () => {
      cached = await exportRecords();
      renderPopup(doc, cached, searchInput.value ?? "");
    })();
  });

  toggle?.addEventListener("change", () => {
    void (async () => {
      try {
        const current = await getSettings();
        const next: TrackerSettings = {
          ...current,
          ignorePrivateNetworks: toggle.checked,
        };
        await setSettings(next);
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
        triggerDownload(doc, `ip-visit-tracker-${date}.json`, exportBackupJson(records));
        setStatus(doc, `تم تصدير ${records.length} سجل`);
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
        confirmed = win?.confirm
          ? win.confirm("هل أنت متأكد من مسح كل سجلات الزيارات؟ لا يمكن التراجع.")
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