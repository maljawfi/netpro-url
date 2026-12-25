import browser from "webextension-polyfill";
import { normalizeUrl } from "@shared/normalize";
import type { MatchQuery, MatchRequest, MatchResult } from "@shared/types";

export const MARKER_ATTR = "data-ip-tracker-marked";
export const BADGE_ATTR = "data-ip-tracker-badge";
export const DEBOUNCE_MS = 250;
const BATCH_SIZE = 50;

const SEARCH_ENGINE_HOSTS = [
  "google.com",
  "bing.com",
  "duckduckgo.com",
  "search.brave.com",
  "brave.com",
  "shodan.io",
  "zoomeye.ai",
];

const RESULT_SELECTORS: Record<string, string[]> = {
  google: ["#search a[href]", "#rso a[href]", "div.g a[href]"],
  bing: ["#b_results a[href]"],
  duckduckgo: ["[data-testid='result'] a[href]", "article a[href]", ".result a[href]"],
  brave: ["#results a[href]", ".snippet a[href]"],
  shodan: ["a[href]", "[data-href]"],
  zoomeye: ["a[href]", "[data-href]"],
};

export type EngineKind =
  | "google"
  | "bing"
  | "duckduckgo"
  | "brave"
  | "shodan"
  | "zoomeye"
  | "generic";

export interface LinkTarget {
  anchor: HTMLElement;
  hostname: string;
  port: number;
  source: "link" | "data-href" | "text";
}

export function engineKind(hostname: string): EngineKind {
  const host = hostname.toLowerCase();
  if (host.includes("google")) return "google";
  if (host.includes("bing")) return "bing";
  if (host.includes("duckduckgo")) return "duckduckgo";
  if (host.includes("brave")) return "brave";
  if (host.includes("shodan")) return "shodan";
  if (host.includes("zoomeye")) return "zoomeye";
  return "generic";
}

function isSearchEngineHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return SEARCH_ENGINE_HOSTS.some((engine) => host === engine || host.endsWith(`.${engine}`));
}

function isIpCardEngine(engineHostname: string): boolean {
  const kind = engineKind(engineHostname);
  return kind === "shodan" || kind === "zoomeye";
}

export function selectorsForHost(hostname: string): string[] {
  return RESULT_SELECTORS[engineKind(hostname)] ?? [];
}

function buildCandidate(
  host: string,
  portText: string | undefined,
  defaultPort: number
): { hostname: string; port: number } | null {
  const port = portText === undefined ? defaultPort : Number.parseInt(portText, 10);
  if (!Number.isFinite(port) || port < 0 || port > 65535) return null;
  const isV6 = host.includes(":");
  const url = isV6 ? `http://[${host}]:${port}/` : `http://${host}:${port}/`;
  const normalized = normalizeUrl(url, true);
  if (!normalized) return null;
  if (normalized.port !== port) return null;
  if (isV6 && normalized.hostname !== host.toLowerCase()) return null;
  return { hostname: normalized.hostname, port: normalized.port };
}

interface TextCandidate {
  index: number;
  end: number;
  host: string;
  portText?: string;
  defaultPort: number;
}

function isDigitOrDot(ch: string | undefined): boolean {
  return ch !== undefined && /[0-9.]/.test(ch);
}

function isHostChar(ch: string | undefined): boolean {
  return ch !== undefined && /[0-9a-zA-Z]/.test(ch);
}

export function extractHostPortFromText(
  rawText: string
): { hostname: string; port: number } | null {
  const text = rawText ?? "";
  const candidates: TextCandidate[] = [];

  const ipv6Pattern = /\[([0-9a-fA-F:]{2,})\](?::(\d{1,5}))?/g;
  for (let m = ipv6Pattern.exec(text); m !== null; m = ipv6Pattern.exec(text)) {
    candidates.push({
      index: m.index,
      end: m.index + m[0].length,
      host: m[1],
      portText: m[2],
      defaultPort: 80,
    });
  }

  const v4PortPattern = /(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})/g;
  const v4PortRanges: Array<[number, number]> = [];
  for (let m = v4PortPattern.exec(text); m !== null; m = v4PortPattern.exec(text)) {
    const prev = text[m.index - 1];
    const next = text[m.index + m[0].length];
    if (isDigitOrDot(prev) || isHostChar(next) || next === ".") continue;
    v4PortRanges.push([m.index, m.index + m[0].length]);
    candidates.push({
      index: m.index,
      end: m.index + m[0].length,
      host: m[1],
      portText: m[2],
      defaultPort: 80,
    });
  }

  const v4BarePattern = /(\d{1,3}(?:\.\d{1,3}){3})/g;
  for (let m = v4BarePattern.exec(text); m !== null; m = v4BarePattern.exec(text)) {
    const start = m.index;
    const end = start + m[0].length;
    const prev = text[start - 1];
    const next = text[end];
    if (isDigitOrDot(prev) || isHostChar(next) || next === "." || next === ":") continue;
    if (v4PortRanges.some(([s, e]) => start >= s && end <= e)) continue;
    candidates.push({
      index: start,
      end,
      host: m[1],
      defaultPort: 80,
    });
  }

  candidates.sort((a, b) => a.index - b.index);
  for (const candidate of candidates) {
    const result = buildCandidate(candidate.host, candidate.portText, candidate.defaultPort);
    if (result) return result;
  }
  return null;
}

export function extractTargetUrl(
  rawHref: string,
  engineHostname: string
): { hostname: string; port: number } | null {
  const cardEngine = isIpCardEngine(engineHostname);
  let parsed: URL | null = null;
  try {
    parsed = new URL(rawHref);
  } catch {
    parsed = null;
  }

  if (!parsed) {
    if (cardEngine) {
      let decoded = rawHref;
      try {
        decoded = decodeURIComponent(rawHref);
      } catch {
        decoded = rawHref;
      }
      return extractHostPortFromText(decoded);
    }
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  let candidate = rawHref;
  const isInternal =
    isSearchEngineHost(parsed.hostname) ||
    parsed.hostname.toLowerCase() === engineHostname.toLowerCase();
  if (isInternal) {
    const redirect = parsed.searchParams.get("q") ?? parsed.searchParams.get("url");
    if (redirect && /^https?:\/\//i.test(redirect)) {
      candidate = redirect;
    } else if (cardEngine) {
      let decodedPath = parsed.pathname + parsed.search;
      try {
        decodedPath = decodeURIComponent(decodedPath);
      } catch {
        decodedPath = parsed.pathname + parsed.search;
      }
      return extractHostPortFromText(decodedPath);
    } else {
      return null;
    }
  }
  const normalized = normalizeUrl(candidate, true);
  if (!normalized) return null;
  return { hostname: normalized.hostname, port: normalized.port };
}

export function collectLinkTargets(root: ParentNode, engineHostname: string): LinkTarget[] {
  const selectors = selectorsForHost(engineHostname);
  let elements: HTMLElement[] = [];
  if (selectors.length > 0) {
    elements = Array.from(
      root.querySelectorAll<HTMLElement>(`${selectors.join(",")}, [data-href]`)
    );
  }
  if (elements.length === 0) {
    elements = Array.from(root.querySelectorAll<HTMLElement>("a[href], [data-href]"));
  }

  const cardEngine = isIpCardEngine(engineHostname);
  const targets: LinkTarget[] = [];
  const seen = new Set<HTMLElement>();
  for (const element of elements) {
    if (seen.has(element)) continue;
    if (element.hasAttribute(MARKER_ATTR)) continue;
    const href = element.getAttribute("href") ?? element.getAttribute("data-href");
    if (!href) continue;
    let target = extractTargetUrl(href, engineHostname);
    if (!target && cardEngine) {
      let text: string | null = null;
      try {
        text = element.textContent;
      } catch {
        text = null;
      }
      if (text) target = extractHostPortFromText(text);
    }
    if (!target) continue;
    seen.add(element);
    targets.push({
      anchor: element,
      hostname: target.hostname,
      port: target.port,
      source: element.hasAttribute("data-href") && !element.hasAttribute("href") ? "data-href" : "link",
    });
  }
  return targets;
}

export function collectTextTargets(
  root: ParentNode,
  engineHostname: string,
  excludeElements?: Set<HTMLElement>
): LinkTarget[] {
  if (!isIpCardEngine(engineHostname)) return [];
  if (typeof document === "undefined") return [];

  const doc = root instanceof Document ? root : root.ownerDocument ?? document;
  const walker = doc.createTreeWalker(root as Node, NodeFilter.SHOW_TEXT);
  const targets: LinkTarget[] = [];
  const seenElements = new Set<HTMLElement>();

  let node = walker.nextNode();
  while (node !== null) {
    const textNode = node as Text;
    const parent = textNode.parentElement;
    if (!parent) {
      node = walker.nextNode();
      continue;
    }
    const tag = parent.tagName;
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEXTAREA") {
      node = walker.nextNode();
      continue;
    }
    if (excludeElements?.has(parent)) {
      node = walker.nextNode();
      continue;
    }
    if (parent.closest(`[${BADGE_ATTR}], [${MARKER_ATTR}], a[href], [data-href]`)) {
      node = walker.nextNode();
      continue;
    }
    if (seenElements.has(parent)) {
      node = walker.nextNode();
      continue;
    }
    const text = textNode.nodeValue ?? "";
    if (!/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}|\[[0-9a-fA-F:]+\]/.test(text)) {
      node = walker.nextNode();
      continue;
    }
    const found = extractHostPortFromText(text);
    if (!found) {
      node = walker.nextNode();
      continue;
    }
    seenElements.add(parent);
    const target: LinkTarget = {
      anchor: parent,
      hostname: found.hostname,
      port: found.port,
      source: "text",
    };
    targets.push(target);
    node = walker.nextNode();
  }
  return targets;
}

export function buildBadgeLabel(result: MatchResult): string | null {
  if (result.status === "exact-port" && result.matchedPort !== null) {
    return `✓ تمت الزيارة (:${result.matchedPort})`;
  }
  if (result.status === "same-host-diff-port" && result.matchedPort !== null) {
    return `⚠ نفس الـ IP (زُرت سابقاً: :${result.matchedPort})`;
  }
  return null;
}

export function formatVisitTime(timestamp: number | null): string {
  if (timestamp === null || !Number.isFinite(timestamp)) return "غير معروف";
  try {
    return new Date(timestamp).toLocaleString("ar-EG");
  } catch {
    return new Date(timestamp).toISOString();
  }
}

export function buildTooltip(result: MatchResult): string {
  const ports =
    result.ports && result.ports.length > 0
      ? result.ports
      : [result.matchedPort, ...result.otherPorts].filter((p): p is number => typeof p === "number");
  const paths = result.paths ?? [];
  const parts = [
    `آخر زيارة: ${formatVisitTime(result.lastVisited)}`,
    `عدد الزيارات: ${result.visitCount}`,
    `المنافذ: ${ports.map((p) => `:${p}`).join(", ") || "غير متاح"}`,
  ];
  if (paths.length > 0) {
    parts.push(`الروابط: ${paths.slice(-5).join(" | ")}`);
  }
  return parts.join(" — ");
}

export function createBadge(result: MatchResult): HTMLSpanElement | null {
  const label = buildBadgeLabel(result);
  if (!label) return null;

  const badge = document.createElement("span");
  badge.setAttribute(BADGE_ATTR, "1");
  badge.textContent = label;
  badge.title = buildTooltip(result);
  badge.style.display = "inline-block";
  badge.style.marginInlineStart = "6px";
  badge.style.padding = "1px 6px";
  badge.style.borderRadius = "10px";
  badge.style.fontSize = "12px";
  badge.style.fontWeight = "600";
  badge.style.background = result.status === "exact-port" ? "#dcfce7" : "#fef3c7";
  badge.style.color = result.status === "exact-port" ? "#166534" : "#92400e";
  badge.style.border =
    result.status === "exact-port" ? "1px solid #86efac" : "1px solid #fcd34d";
  return badge;
}

function annotateElement(
  element: HTMLElement,
  result: MatchResult,
  mode: "after" | "inside"
): void {
  if (element.hasAttribute(MARKER_ATTR)) return;
  element.setAttribute(MARKER_ATTR, result.status);

  const badge = createBadge(result);
  if (!badge) return;

  element.title = buildTooltip(result);
  if (mode === "inside") {
    element.appendChild(badge);
  } else if (element.parentNode) {
    element.parentNode.insertBefore(badge, element.nextSibling);
  } else {
    element.appendChild(badge);
  }
}

export function annotateAnchor(anchor: HTMLAnchorElement, result: MatchResult): void {
  annotateElement(anchor, result, "after");
}

export function annotateTarget(target: LinkTarget, result: MatchResult): void {
  annotateElement(target.anchor, result, target.source === "text" ? "inside" : "after");
}

export function resultKey(hostname: string, port?: number): string {
  return `${hostname}\u0000${port ?? ""}`;
}

export async function sendMatchRequest(entries: MatchQuery[]): Promise<MatchResult[]> {
  try {
    const request: MatchRequest = {
      type: "MATCH_HOSTS",
      hostnames: [...new Set(entries.map((e) => e.hostname))],
      entries,
    };
    const response: unknown = await browser.runtime.sendMessage(request);
    return Array.isArray(response) ? (response as MatchResult[]) : [];
  } catch {
    return [];
  }
}

export async function scanAndAnnotate(
  root: ParentNode,
  engineHostname: string,
  send: (entries: MatchQuery[]) => Promise<MatchResult[]>
): Promise<number> {
  const linkTargets = collectLinkTargets(root, engineHostname);
  const linkElements = new Set(linkTargets.map((t) => t.anchor));
  const textTargets = collectTextTargets(root, engineHostname, linkElements);
  const targets = [...linkTargets, ...textTargets];
  if (targets.length === 0) return 0;

  const uniqueEntries = new Map<string, MatchQuery>();
  for (const target of targets) {
    const key = resultKey(target.hostname, target.port);
    if (!uniqueEntries.has(key)) {
      uniqueEntries.set(key, { hostname: target.hostname, port: target.port });
    }
  }
  const entries = Array.from(uniqueEntries.values());
  const byKey = new Map<string, MatchResult>();
  for (let i = 0; i < entries.length; i += BATCH_SIZE) {
    const chunk = entries.slice(i, i + BATCH_SIZE);
    let batchResults: MatchResult[];
    try {
      batchResults = await send(chunk);
    } catch {
      batchResults = [];
    }
    for (let j = 0; j < chunk.length; j++) {
      const result = batchResults[j];
      const entry = chunk[j];
      if (result && result.hostname === entry.hostname) {
        byKey.set(resultKey(entry.hostname, entry.port), result);
      }
    }
    for (const result of batchResults) {
      if (!result || typeof result.hostname !== "string") continue;
      if (typeof result.matchedPort === "number") {
        const key = resultKey(result.hostname, result.matchedPort);
        if (!byKey.has(key)) byKey.set(key, result);
      }
      for (const port of result.otherPorts) {
        const key = resultKey(result.hostname, port);
        if (!byKey.has(key)) byKey.set(key, result);
      }
    }
  }

  let annotated = 0;
  for (const target of targets) {
    const result = byKey.get(resultKey(target.hostname, target.port));
    if (!result) continue;
    annotateTarget(target, result);
    if (result.status !== "none") annotated++;
  }
  return annotated;
}

function isOwnMutation(mutation: MutationRecord): boolean {
  const nodes = [...Array.from(mutation.addedNodes), ...Array.from(mutation.removedNodes)];
  if (nodes.length === 0) return true;
  return nodes.every(
    (node) => node.nodeType === 1 && (node as Element).hasAttribute(BADGE_ATTR)
  );
}

export function initSearchInjector(): { stop: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const scheduleScan = () => {
    if (stopped) return;
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (stopped) return;
      void scanAndAnnotate(document, location.hostname, sendMatchRequest);
    }, DEBOUNCE_MS);
  };

  if (typeof MutationObserver !== "undefined" && document.documentElement) {
    const observer = new MutationObserver((mutations) => {
      if (mutations.every(isOwnMutation)) return;
      scheduleScan();
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    void scanAndAnnotate(document, location.hostname, sendMatchRequest);
    return {
      stop: () => {
        stopped = true;
        observer.disconnect();
        if (timer !== undefined) clearTimeout(timer);
      },
    };
  }

  void scanAndAnnotate(document, location.hostname, sendMatchRequest);
  return {
    stop: () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

const DISABLE_AUTO_INIT = "__IP_TRACKER_DISABLE_AUTO_INIT__";
if (
  typeof document !== "undefined" &&
  typeof window !== "undefined" &&
  !(globalThis as Record<string, unknown>)[DISABLE_AUTO_INIT]
) {
  initSearchInjector();
}