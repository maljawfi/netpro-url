import browser from "webextension-polyfill";
import { normalizeUrl } from "@shared/normalize";
import {
  MAX_BATCH_LOOKUP,
  matchLookupKey,
  type BatchLookupRequest,
  type MatchMap,
  type MatchQuery,
  type MatchResult,
} from "@shared/types";

export const MARKER_ATTR = "data-ip-tracker-marked";
export const BADGE_ATTR = "data-ip-tracker-badge";
export const BADGE_STYLE_ATTR = "data-ip-tracker-style";
export const PANEL_ATTR = "data-ip-tracker-panel";
export const PANEL_COPY_ATTR = "data-ip-tracker-panel-copy";
export const DEBOUNCE_MS = 250;

const SEARCH_ENGINE_HOSTS = [
  "google.com",
  "bing.com",
  "duckduckgo.com",
  "search.brave.com",
  "brave.com",
  "shodan.io",
  "zoomeye.ai",
  "censys.io",
  "fofa.info",
];

const RESULT_SELECTORS: Record<string, string[]> = {
  google: ["#search a[href]", "#rso a[href]", "div.g a[href]"],
  bing: ["#b_results a[href]"],
  duckduckgo: ["[data-testid='result'] a[href]", "article a[href]", ".result a[href]"],
  brave: ["#results a[href]", ".snippet a[href]"],
  shodan: ["a[href]", "[data-href]"],
  zoomeye: ["a[href]", "[data-href]"],
  censys: ["a[href]", "[data-href]"],
  fofa: ["a[href]", "[data-href]"],
};

const OBSERVER_SELECTORS: Record<EngineKind, string[]> = {
  google: ["#search", "#rso"],
  bing: ["#b_results"],
  duckduckgo: ["#links", "ol.react-results--main", "[data-testid='results']"],
  brave: ["#results"],
  shodan: ["#results", ".results"],
  zoomeye: [".search-results", ".result-list", "#results"],
  censys: ["#search-results", ".search-results", "[data-testid='search-results']"],
  fofa: [".result-list", ".search-result", "#search-results", "#results"],
  generic: [],
};

export type EngineKind =
  | "google"
  | "bing"
  | "duckduckgo"
  | "brave"
  | "shodan"
  | "zoomeye"
  | "censys"
  | "fofa"
  | "generic";

export interface LinkTarget {
  anchor: HTMLElement;
  hostname: string;
  port: number;
  source: "link" | "data-href" | "data-url" | "text";
}

export type MatchBatchSender = (
  entries: MatchQuery[]
) => Promise<MatchResult[] | MatchMap>;

const IGNORED_PROTOCOL_PATTERN =
  /^(mailto:|tel:|data:|blob:|javascript:|about:|view-source:)/i;

export function isIgnoredProtocol(rawHref: string): boolean {
  return IGNORED_PROTOCOL_PATTERN.test((rawHref ?? "").trim());
}

export function engineKind(hostname: string): EngineKind {
  const host = hostname.toLowerCase();
  if (host.includes("google")) return "google";
  if (host.includes("bing")) return "bing";
  if (host.includes("duckduckgo")) return "duckduckgo";
  if (host.includes("brave")) return "brave";
  if (host.includes("shodan")) return "shodan";
  if (host.includes("zoomeye")) return "zoomeye";
  if (host.includes("censys")) return "censys";
  if (host.includes("fofa")) return "fofa";
  return "generic";
}

function isSearchEngineHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return SEARCH_ENGINE_HOSTS.some((engine) => host === engine || host.endsWith(`.${engine}`));
}

function isIpCardEngine(engineHostname: string): boolean {
  const kind = engineKind(engineHostname);
  return (
    kind === "shodan" ||
    kind === "zoomeye" ||
    kind === "censys" ||
    kind === "fofa"
  );
}

export function selectorsForHost(hostname: string): string[] {
  return RESULT_SELECTORS[engineKind(hostname)] ?? [];
}

export function observerRootForHost(
  hostname: string,
  doc: Document = document
): Element | null {
  const selectors = OBSERVER_SELECTORS[engineKind(hostname)] ?? [];
  for (const selector of selectors) {
    try {
      const element = doc.querySelector(selector);
      if (element) return element;
    } catch {
      // Ignore invalid selector and try the next candidate/fallback.
    }
  }
  return doc.body ?? doc.documentElement;
}

export function scheduleIdleTask(task: () => void, timeout = 500): () => void {
  const scope = globalThis as unknown as {
    requestIdleCallback?: (cb: () => void, options?: { timeout?: number }) => number;
    cancelIdleCallback?: (id: number) => void;
  };
  if (typeof scope.requestIdleCallback === "function") {
    const id = scope.requestIdleCallback(() => task(), { timeout });
    return () => {
      if (typeof scope.cancelIdleCallback === "function") {
        scope.cancelIdleCallback(id);
      }
    };
  }
  const id = setTimeout(task, 0);
  return () => clearTimeout(id);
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

function normalizeTargetUrl(
  candidate: string
): { hostname: string; port: number } | null {
  const normalized = normalizeUrl(candidate.trim(), true);
  if (!normalized || normalized.port < 0) return null;
  return { hostname: normalized.hostname, port: normalized.port };
}

function decodeRedirectParam(value: string): string {
  const trimmed = value.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  try {
    const decoded = decodeURIComponent(trimmed).trim();
    return /^https?:\/\//i.test(decoded) ? decoded : trimmed;
  } catch {
    return trimmed;
  }
}

export function extractTargetUrl(
  rawHref: string,
  engineHostname: string
): { hostname: string; port: number } | null {
  const href = (rawHref ?? "").trim();
  if (!href || isIgnoredProtocol(href)) return null;
  const cardEngine = isIpCardEngine(engineHostname);
  const engineHost = (engineHostname ?? "").trim().toLowerCase();

  let parsed: URL | null = null;
  try {
    parsed = new URL(href);
  } catch {
    try {
      parsed = new URL(href, `https://${engineHost || "localhost"}/`);
    } catch {
      parsed = null;
    }
  }

  if (!parsed) {
    if (cardEngine) {
      let decoded = href;
      try {
        decoded = decodeURIComponent(href);
      } catch {
        decoded = href;
      }
      return extractHostPortFromText(decoded);
    }
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }

  const parsedHost = parsed.hostname.toLowerCase();
  const isInternal = isSearchEngineHost(parsedHost) || parsedHost === engineHost;
  if (isInternal) {
    const isGoogleHost = parsedHost.includes("google") || engineHost.includes("google");
    if (isGoogleHost) {
      const isGoogleUrlPath = parsed.pathname === "/url" || parsed.pathname.startsWith("/url/");
      if (!isGoogleUrlPath) return null;
      const rawParam = parsed.searchParams.get("q") || parsed.searchParams.get("url");
      if (!rawParam) return null;
      const candidate = decodeRedirectParam(rawParam);
      if (!/^https?:\/\//i.test(candidate)) return null;
      return normalizeTargetUrl(candidate);
    }

    const rawFallback = parsed.searchParams.get("q") || parsed.searchParams.get("url");
    if (rawFallback) {
      const candidate = decodeRedirectParam(rawFallback);
      if (/^https?:\/\//i.test(candidate)) {
        const normalized = normalizeTargetUrl(candidate);
        if (normalized) return normalized;
      }
    }

    if (cardEngine) {
      let decodedPath = parsed.pathname + parsed.search;
      try {
        decodedPath = decodeURIComponent(decodedPath);
      } catch {
        decodedPath = parsed.pathname + parsed.search;
      }
      return extractHostPortFromText(decodedPath);
    }
    return null;
  }
  return normalizeTargetUrl(parsed.href);
}

function isInternalGoogleAnchor(element: HTMLElement, engineHostname: string): boolean {
  const href = element.getAttribute("href");
  if (!href || isIgnoredProtocol(href)) return false;
  const engineHost = (engineHostname ?? "").trim().toLowerCase();
  let parsed: URL | null = null;
  try {
    parsed = new URL(href, `https://${engineHost || "localhost"}/`);
  } catch {
    parsed = null;
  }
  if (!parsed) return false;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  return host === engineHost || host.includes("google") || isSearchEngineHost(host);
}

function extractVisibleUrlTarget(
  rawText: string,
  engineHostname: string
): { hostname: string; port: number } | null {
  const text = (rawText ?? "").replace(/\s+/g, " ").trim();
  if (!text) return null;

  const urlMatch = /https?:\/\/[^\s<>"'`›»]+/i.exec(text);
  if (urlMatch) {
    const target = extractTargetUrl(urlMatch[0], engineHostname);
    if (target) return target;
  }

  const domainMatch =
    /(?:^|[\s›»])((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,})(?::(\d{1,5}))?/i.exec(text);
  if (domainMatch) {
    const host = domainMatch[1].toLowerCase();
    const portText = domainMatch[2] ?? "443";
    const candidate = normalizeUrl(`https://${host}:${portText}/`, true);
    if (candidate) return { hostname: candidate.hostname, port: candidate.port };
  }

  const hostPort = extractHostPortFromText(text);
  if (hostPort) return hostPort;
  return null;
}

function extractGoogleCardFallback(
  element: HTMLElement,
  engineHostname: string
): { hostname: string; port: number } | null {
  const card = element.closest("div.g, [data-hveid]");
  if (!card) return null;
  const cites = Array.from(card.querySelectorAll("cite"));
  for (const cite of cites) {
    const target = extractVisibleUrlTarget(cite.textContent ?? "", engineHostname);
    if (target) return target;
  }
  const cardText = card.textContent ?? "";
  return extractVisibleUrlTarget(cardText, engineHostname);
}

export function collectLinkTargets(root: ParentNode, engineHostname: string): LinkTarget[] {
  const selectors = selectorsForHost(engineHostname);
  let elements: HTMLElement[] = [];
  if (selectors.length > 0) {
    elements = Array.from(
      root.querySelectorAll<HTMLElement>(
        `${selectors.join(",")}, [data-href], [data-url]`
      )
    );
  }
  if (elements.length === 0) {
    elements = Array.from(root.querySelectorAll<HTMLElement>("a[href], [data-href], [data-url]"));
  }

  const cardEngine = isIpCardEngine(engineHostname);
  const targets: LinkTarget[] = [];
  const seen = new Set<HTMLElement>();
  const URL_ATTRIBUTES = ["href", "data-href", "data-url"] as const;
  for (const element of elements) {
    if (seen.has(element)) continue;
    if (element.hasAttribute(MARKER_ATTR)) continue;

    let target: { hostname: string; port: number } | null = null;
    let usedAttribute: (typeof URL_ATTRIBUTES)[number] | null = null;
    for (const attribute of URL_ATTRIBUTES) {
      const rawValue = element.getAttribute(attribute);
      if (!rawValue || isIgnoredProtocol(rawValue)) continue;
      const parsed = extractTargetUrl(rawValue, engineHostname);
      if (parsed) {
        target = parsed;
        usedAttribute = attribute;
        break;
      }
    }

    if (
      !target &&
      engineKind(engineHostname) === "google" &&
      !element.hasAttribute("data-href") &&
      !element.hasAttribute("data-url") &&
      isInternalGoogleAnchor(element, engineHostname)
    ) {
      target = extractGoogleCardFallback(element, engineHostname);
    }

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
      source:
        usedAttribute === "data-href"
          ? "data-href"
          : usedAttribute === "data-url"
            ? "data-url"
            : "link",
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

export function collectAllTargets(
  root: ParentNode,
  engineHostname: string
): LinkTarget[] {
  const linkTargets = collectLinkTargets(root, engineHostname);
  const linkElements = new Set(linkTargets.map((t) => t.anchor));
  return [...linkTargets, ...collectTextTargets(root, engineHostname, linkElements)];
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
  const portsSummary = ports.map((p) => `:${p}`).join(", ") || "غير متاح";
  const paths = result.paths ?? [];
  const parts = [
    `آخر زيارة: ${formatVisitTime(result.lastVisited)}`,
    `ملخص المنافذ: ${portsSummary}`,
    `عدد الزيارات: ${result.visitCount}`,
  ];
  if (paths.length > 0) {
    parts.push(`الروابط: ${paths.slice(-5).join(" | ")}`);
  }
  return parts.join(" — ");
}

export function buildBadgeSummary(result: MatchResult, targetPort?: number): string {
  const port =
    targetPort ??
    result.matchedPort ??
    (result.ports && result.ports.length > 0 ? result.ports[0] : null);
  const portText = port === null ? "غير متاح" : `:${port}`;
  const parts = [
    `المضيف: ${result.hostname}`,
    `المنفذ: ${portText}`,
    `آخر زيارة: ${formatVisitTime(result.lastVisited)}`,
    `عدد الزيارات: ${result.visitCount}`,
  ];
  const paths = result.paths ?? [];
  if (paths.length > 0) {
    parts.push(`الروابط: ${paths.slice(-5).join(" | ")}`);
  }
  return parts.join(" — ");
}

export const BADGE_CSS = `
[data-ip-tracker-badge] {
  font-family: system-ui, -apple-system, "Segoe UI", Tahoma, sans-serif;
  line-height: 1.4;
  vertical-align: middle;
  max-width: 100%;
  display: inline-flex !important;
  align-items: center;
  direction: rtl !important;
  unicode-bidi: isolate !important;
  transform: none !important;
  white-space: nowrap !important;
}
[data-ip-tracker-badge][data-ip-tracker-icon="1"] {
  cursor: pointer;
  padding: 2px 5px !important;
  border-radius: 999px !important;
}
[data-ip-tracker-badge][data-ip-tracker-icon="1"]:hover,
[data-ip-tracker-badge][data-ip-tracker-icon="1"]:focus-visible {
  outline: 2px solid currentColor !important;
  outline-offset: 1px !important;
}
[data-ip-tracker-badge] svg {
  display: block;
  pointer-events: none;
}
[data-ip-tracker-badge][data-ip-tracker-kind="exact"] {
  background-color: #dcfce7 !important;
  color: #166534 !important;
  border-color: #14532d !important;
}
[data-ip-tracker-badge][data-ip-tracker-kind="warn"] {
  background-color: #fef3c7 !important;
  color: #92400e !important;
  border-color: #78350f !important;
}
[data-ip-tracker-panel] {
  position: fixed !important;
  transform: none !important;
  direction: rtl !important;
  unicode-bidi: isolate !important;
  z-index: 2147483647 !important;
  min-width: 220px;
  max-width: 320px;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid #d1d5db;
  background: #ffffff;
  color: #111827;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
  font-family: system-ui, -apple-system, "Segoe UI", Tahoma, sans-serif;
  font-size: 12px;
  line-height: 1.6;
  text-align: right;
}
[data-ip-tracker-panel] .ip-tracker-panel__title {
  font-weight: 700;
  margin-bottom: 6px;
}
[data-ip-tracker-panel] .ip-tracker-panel__row {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  word-break: break-word;
}
[data-ip-tracker-panel] .ip-tracker-panel__label {
  color: #6b7280;
}
[data-ip-tracker-panel] .ip-tracker-panel__copy {
  margin-top: 8px;
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid #2563eb;
  background: #eff6ff;
  color: #1d4ed8;
  font-size: 12px;
  cursor: pointer;
}
@media (prefers-color-scheme: dark) {
  [data-ip-tracker-badge][data-ip-tracker-kind="exact"] {
    background-color: #052e16 !important;
    color: #86efac !important;
    border-color: #4ade80 !important;
  }
  [data-ip-tracker-badge][data-ip-tracker-kind="warn"] {
    background-color: #451a03 !important;
    color: #fcd34d !important;
    border-color: #fbbf24 !important;
  }
  [data-ip-tracker-panel] {
    border-color: #374151;
    background: #111827;
    color: #f9fafb;
  }
  [data-ip-tracker-panel] .ip-tracker-panel__label {
    color: #9ca3af;
  }
  [data-ip-tracker-panel] .ip-tracker-panel__copy {
    border-color: #60a5fa;
    background: #1e3a8a;
    color: #dbeafe;
  }
}
`;

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

function appendSvgElement(
  doc: Document,
  parent: Element,
  tag: string,
  attributes: Record<string, string>
): Element {
  const element = doc.createElementNS(SVG_NAMESPACE, tag);
  for (const [name, value] of Object.entries(attributes)) {
    element.setAttribute(name, value);
  }
  parent.appendChild(element);
  return element;
}

function createStatusIcon(result: MatchResult, doc: Document): SVGSVGElement {
  const svg = doc.createElementNS(SVG_NAMESPACE, "svg") as SVGSVGElement;
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "16");
  svg.setAttribute("height", "16");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", "ip-tracker-badge__icon");
  if (result.status === "exact-port") {
    appendSvgElement(doc, svg, "circle", {
      cx: "12",
      cy: "12",
      r: "9",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
    });
    appendSvgElement(doc, svg, "path", {
      d: "M7.5 12.2 10.6 15.3 16.8 8.8",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2.4",
      "stroke-linecap": "round",
      "stroke-linejoin": "round",
    });
  } else {
    appendSvgElement(doc, svg, "path", {
      d: "M12 3.2 21 19.4H3L12 3.2Z",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2",
      "stroke-linejoin": "round",
    });
    appendSvgElement(doc, svg, "path", {
      d: "M12 9.2v4.6",
      fill: "none",
      stroke: "currentColor",
      "stroke-width": "2.2",
      "stroke-linecap": "round",
    });
    appendSvgElement(doc, svg, "circle", {
      cx: "12",
      cy: "16.8",
      r: "1.1",
      fill: "currentColor",
    });
  }
  return svg;
}

let activeDetailsPanel: HTMLElement | null = null;
let activeDetailsCleanup: (() => void) | null = null;
let activeDetailsBadge: HTMLElement | null = null;

export function closeDetailsPanel(): void {
  if (activeDetailsCleanup) {
    activeDetailsCleanup();
    activeDetailsCleanup = null;
  }
  if (activeDetailsPanel?.parentNode) {
    activeDetailsPanel.parentNode.removeChild(activeDetailsPanel);
  }
  activeDetailsPanel = null;
  if (activeDetailsBadge) {
    activeDetailsBadge.setAttribute("aria-expanded", "false");
  }
  activeDetailsBadge = null;
}

async function copyTextToClipboard(doc: Document, text: string): Promise<boolean> {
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

function appendPanelRow(doc: Document, panel: HTMLElement, label: string, value: string): void {
  const row = doc.createElement("div");
  row.className = "ip-tracker-panel__row";
  const labelEl = doc.createElement("span");
  labelEl.className = "ip-tracker-panel__label";
  labelEl.textContent = label;
  const valueEl = doc.createElement("span");
  valueEl.className = "ip-tracker-panel__value";
  valueEl.textContent = value;
  row.appendChild(labelEl);
  row.appendChild(valueEl);
  panel.appendChild(row);
}

function openDetailsPanel(
  doc: Document,
  badge: HTMLElement,
  result: MatchResult,
  targetPort?: number
): void {
  closeDetailsPanel();
  const panel = doc.createElement("div");
  panel.setAttribute(PANEL_ATTR, "1");
  panel.setAttribute("dir", "rtl");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", `تفاصيل الزيارة ${result.hostname}`);
  panel.style.position = "fixed";
  panel.style.transform = "none";
  panel.style.direction = "rtl";
  panel.style.unicodeBidi = "isolate";

  const rect =
    typeof badge.getBoundingClientRect === "function" ? badge.getBoundingClientRect() : null;
  const top = rect && rect.bottom > 0 ? Math.round(rect.bottom + 6) : 8;
  const left = rect && rect.left > 0 ? Math.round(rect.left) : 8;
  panel.style.top = `${Math.max(8, top)}px`;
  panel.style.left = `${Math.max(8, left)}px`;

  const title = doc.createElement("div");
  title.className = "ip-tracker-panel__title";
  title.textContent =
    result.status === "exact-port"
      ? `✓ تمت الزيارة (:${targetPort ?? result.matchedPort ?? ""})`
      : `⚠ نفس الـ IP (زُرت سابقاً: :${result.matchedPort ?? ""})`;
  panel.appendChild(title);

  const port =
    targetPort ??
    result.matchedPort ??
    (result.ports && result.ports.length > 0 ? result.ports[0] : null);
  appendPanelRow(doc, panel, "المضيف", result.hostname);
  appendPanelRow(doc, panel, "المنفذ", port === null ? "غير متاح" : `:${port}`);
  appendPanelRow(doc, panel, "آخر زيارة", formatVisitTime(result.lastVisited));
  appendPanelRow(doc, panel, "عدد الزيارات", String(result.visitCount));
  const ports = result.ports && result.ports.length > 0 ? result.ports : [];
  if (ports.length > 0) {
    appendPanelRow(doc, panel, "المنافذ", ports.map((p) => `:${p}`).join(", "));
  }

  const copyValue =
    port === null
      ? result.hostname
      : result.hostname.includes(":")
        ? `[${result.hostname}]:${port}`
        : `${result.hostname}:${port}`;
  const copyButton = doc.createElement("button");
  copyButton.type = "button";
  copyButton.className = "ip-tracker-panel__copy";
  copyButton.setAttribute(PANEL_COPY_ATTR, "1");
  copyButton.textContent = "نسخ";
  copyButton.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    void (async () => {
      const ok = await copyTextToClipboard(doc, copyValue);
      copyButton.textContent = ok ? "تم النسخ" : "تعذر النسخ";
      setTimeout(() => {
        copyButton.textContent = "نسخ";
      }, 1200);
    })();
  });
  panel.appendChild(copyButton);

  (doc.body ?? doc.documentElement).appendChild(panel);

  const onDocumentClick = (event: Event) => {
    const target = event.target as Node | null;
    if (target && panel.contains(target)) return;
    closeDetailsPanel();
  };
  const onDocumentKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      closeDetailsPanel();
    }
  };
  doc.addEventListener("click", onDocumentClick, true);
  doc.addEventListener("keydown", onDocumentKeyDown, true);

  activeDetailsPanel = panel;
  activeDetailsBadge = badge;
  activeDetailsCleanup = () => {
    doc.removeEventListener("click", onDocumentClick, true);
    doc.removeEventListener("keydown", onDocumentKeyDown, true);
  };
  badge.setAttribute("aria-expanded", "true");
}

export function injectBadgeStyles(doc: Document = document): void {
  if (doc.querySelector(`[${BADGE_STYLE_ATTR}]`)) return;
  const style = doc.createElement("style");
  style.setAttribute(BADGE_STYLE_ATTR, "1");
  style.textContent = BADGE_CSS;
  (doc.head ?? doc.documentElement).appendChild(style);
}

export interface BadgeOptions {
  icon?: boolean;
  port?: number;
}

export function createBadge(
  result: MatchResult,
  options: BadgeOptions = {}
): HTMLSpanElement | null {
  const label = buildBadgeLabel(result);
  if (!label) return null;

  if (typeof document !== "undefined") {
    injectBadgeStyles(document);
  }
  const badge = document.createElement("span");
  badge.setAttribute(BADGE_ATTR, "1");
  badge.setAttribute("dir", "rtl");
  badge.setAttribute(
    "data-ip-tracker-kind",
    result.status === "exact-port" ? "exact" : "warn"
  );
  badge.className = `ip-tracker-badge ip-tracker-badge--${
    result.status === "exact-port" ? "exact" : "warn"
  }`;
  badge.style.display = "inline-flex";
  badge.style.alignItems = "center";
  badge.style.direction = "rtl";
  badge.style.unicodeBidi = "isolate";
  badge.style.transform = "none";
  badge.style.whiteSpace = "nowrap";
  badge.style.marginInlineStart = "6px";
  badge.style.padding = "1px 6px";
  badge.style.borderRadius = "10px";
  badge.style.fontSize = "12px";
  badge.style.fontWeight = "600";
  badge.style.background = result.status === "exact-port" ? "#dcfce7" : "#fef3c7";
  badge.style.color = result.status === "exact-port" ? "#166534" : "#92400e";
  badge.style.border =
    result.status === "exact-port" ? "1px solid #86efac" : "1px solid #fcd34d";

  if (options.icon) {
    const summary = buildBadgeSummary(result, options.port);
    badge.setAttribute("data-ip-tracker-icon", "1");
    badge.setAttribute("role", "button");
    badge.setAttribute("tabindex", "0");
    badge.setAttribute("aria-label", summary);
    badge.setAttribute("aria-expanded", "false");
    badge.title = summary;
    badge.appendChild(createStatusIcon(result, document));
    badge.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (activeDetailsPanel && activeDetailsBadge === badge) {
        closeDetailsPanel();
        return;
      }
      openDetailsPanel(document, badge, result, options.port);
    });
    badge.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        badge.click();
      }
    });
  } else {
    badge.textContent = label;
    badge.title = buildTooltip(result);
    badge.setAttribute("aria-label", label);
  }
  return badge;
}

function findTitleHeading(cite: HTMLElement): HTMLElement | null {
  const candidates: HTMLElement[] = [];
  const closestHeading = cite.closest("h3");
  if (closestHeading) candidates.push(closestHeading as HTMLElement);
  const closestAnchor = cite.closest("a");
  const anchorHeading = closestAnchor?.querySelector("h3");
  if (anchorHeading) candidates.push(anchorHeading);
  const card = cite.closest("div.g, [data-hveid]");
  const cardHeading = card?.querySelector("h3");
  if (cardHeading) candidates.push(cardHeading);
  for (const candidate of candidates) {
    if (!cite.contains(candidate)) return candidate;
  }
  return null;
}

function insertBadge(element: HTMLElement, badge: HTMLElement, mode: "after" | "inside"): void {
  const cite = element.closest("cite") as HTMLElement | null;
  if (cite) {
    const heading = findTitleHeading(cite);
    const anchorElement = heading ?? cite;
    if (anchorElement.parentNode) {
      anchorElement.parentNode.insertBefore(badge, anchorElement.nextSibling);
      return;
    }
    if (cite.parentNode) {
      cite.parentNode.insertBefore(badge, cite.nextSibling);
      return;
    }
  }
  if (mode === "inside") {
    element.appendChild(badge);
  } else if (element.parentNode) {
    element.parentNode.insertBefore(badge, element.nextSibling);
  } else {
    element.appendChild(badge);
  }
}

function isGoogleHost(engineHostname: string): boolean {
  return engineKind(engineHostname) === "google";
}

function annotateElement(
  element: HTMLElement,
  result: MatchResult,
  mode: "after" | "inside",
  engineHostname = "",
  targetPort?: number
): void {
  if (element.hasAttribute(MARKER_ATTR)) return;
  element.setAttribute(MARKER_ATTR, result.status);

  const useIcon = isGoogleHost(engineHostname);
  const badge = createBadge(result, { icon: useIcon, port: targetPort });
  if (!badge) return;

  element.title = useIcon
    ? buildBadgeSummary(result, targetPort)
    : buildTooltip(result);
  insertBadge(element, badge, mode);
}

export function annotateAnchor(
  anchor: HTMLAnchorElement,
  result: MatchResult,
  engineHostname = "",
  targetPort?: number
): void {
  annotateElement(anchor, result, "after", engineHostname, targetPort);
}

export function annotateTarget(
  target: LinkTarget,
  result: MatchResult,
  engineHostname = ""
): void {
  annotateElement(
    target.anchor,
    result,
    target.source === "text" ? "inside" : "after",
    engineHostname,
    target.port
  );
}

export function resultKey(hostname: string, port?: number): string {
  return `${hostname}\u0000${port ?? ""}`;
}

function buildResultMap(
  response: MatchResult[] | MatchMap | unknown,
  entries: MatchQuery[]
): Map<string, MatchResult> {
  const byKey = new Map<string, MatchResult>();
  if (Array.isArray(response)) {
    for (let i = 0; i < entries.length; i++) {
      const result = response[i];
      const entry = entries[i];
      if (result && result.hostname === entry.hostname) {
        byKey.set(matchLookupKey(entry.hostname, entry.port), result);
      }
    }
    for (const result of response as MatchResult[]) {
      if (!result || typeof result.hostname !== "string") continue;
      if (typeof result.matchedPort === "number") {
        const key = matchLookupKey(result.hostname, result.matchedPort);
        if (!byKey.has(key)) byKey.set(key, result);
      }
      for (const port of result.otherPorts) {
        const key = matchLookupKey(result.hostname, port);
        if (!byKey.has(key)) byKey.set(key, result);
      }
    }
    return byKey;
  }
  if (typeof response === "object" && response !== null) {
    const map = response as MatchMap;
    for (const entry of entries) {
      const key = matchLookupKey(entry.hostname, entry.port);
      const result = map[key];
      if (result && typeof result === "object" && result.hostname === entry.hostname) {
        byKey.set(key, result);
      }
    }
  }
  return byKey;
}

export async function sendMatchRequest(entries: MatchQuery[]): Promise<MatchMap> {
  try {
    const uniqueEntries: MatchQuery[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      if (!entry || typeof entry.hostname !== "string" || entry.hostname.length === 0) continue;
      const key = matchLookupKey(entry.hostname, entry.port);
      if (seen.has(key)) continue;
      seen.add(key);
      uniqueEntries.push(entry);
    }
    const request: BatchLookupRequest = {
      type: "MATCH_HOSTS_BATCH",
      hostnames: [...new Set(uniqueEntries.map((e) => e.hostname))],
      entries: uniqueEntries,
    };
    const response: unknown = await browser.runtime.sendMessage(request);
    if (response && typeof response === "object" && !Array.isArray(response)) {
      return response as MatchMap;
    }
    const map: MatchMap = {};
    const byKey = buildResultMap(response, uniqueEntries);
    for (const entry of uniqueEntries) {
      const key = matchLookupKey(entry.hostname, entry.port);
      const result = byKey.get(key);
      if (result) map[key] = result;
    }
    return map;
  } catch {
    return {};
  }
}

export type DeferredTextMode = "idle" | "immediate";

function applyBatchResults(
  entries: MatchQuery[],
  response: MatchResult[] | MatchMap | unknown,
  targetsByKey: Map<string, LinkTarget[]>,
  deferredTextMode: DeferredTextMode,
  isActive: () => boolean,
  engineHostname: string
): number {
  const byKey = buildResultMap(response, entries);
  const deferredText: Array<{ target: LinkTarget; result: MatchResult }> = [];
  let matched = 0;

  for (const entry of entries) {
    const key = matchLookupKey(entry.hostname, entry.port);
    const result = byKey.get(key);
    if (!result) continue;
    const targets = targetsByKey.get(key) ?? [];
    for (const target of targets) {
      if (target.source === "text") {
        if (deferredTextMode === "immediate") {
          if (target.anchor.isConnected !== false) {
            annotateTarget(target, result, engineHostname);
          }
        } else {
          deferredText.push({ target, result });
        }
      } else {
        annotateTarget(target, result, engineHostname);
      }
      if (result.status !== "none") matched++;
    }
  }

  if (deferredText.length > 0) {
    scheduleIdleTask(() => {
      if (!isActive()) return;
      for (const item of deferredText) {
        if (item.target.anchor.isConnected === false) continue;
        annotateTarget(item.target, item.result, engineHostname);
      }
    });
  }
  return matched;
}

export async function scanAndAnnotate(
  root: ParentNode,
  engineHostname: string,
  send: MatchBatchSender,
  isActive: () => boolean = () => true
): Promise<number> {
  const targets = collectAllTargets(root, engineHostname);
  if (targets.length === 0) return 0;

  const uniqueEntries = new Map<string, MatchQuery>();
  const targetsByKey = new Map<string, LinkTarget[]>();
  for (const target of targets) {
    const key = matchLookupKey(target.hostname, target.port);
    if (!uniqueEntries.has(key)) {
      uniqueEntries.set(key, { hostname: target.hostname, port: target.port });
    }
    const list = targetsByKey.get(key);
    if (list) {
      list.push(target);
    } else {
      targetsByKey.set(key, [target]);
    }
  }
  const allEntries = Array.from(uniqueEntries.values());
  const firstBatch = allEntries.slice(0, MAX_BATCH_LOOKUP);
  const remainingBatches = allEntries.slice(MAX_BATCH_LOOKUP);

  let firstResponse: MatchResult[] | MatchMap | unknown = [];
  try {
    firstResponse = await send(firstBatch);
  } catch {
    firstResponse = [];
  }
  const annotated = applyBatchResults(
    firstBatch,
    firstResponse,
    targetsByKey,
    "idle",
    isActive,
    engineHostname
  );

  if (remainingBatches.length > 0) {
    let offset = 0;
    const processNextBatch = () => {
      if (!isActive()) return;
      const chunk = remainingBatches.slice(offset, offset + MAX_BATCH_LOOKUP);
      offset += chunk.length;
      if (chunk.length === 0) return;
      void (async () => {
        let response: MatchResult[] | MatchMap | unknown = [];
        try {
          response = await send(chunk);
        } catch {
          response = [];
        }
        if (!isActive()) return;
        applyBatchResults(
          chunk,
          response,
          targetsByKey,
          "immediate",
          isActive,
          engineHostname
        );
        if (offset < remainingBatches.length) {
          scheduleIdleTask(processNextBatch);
        }
      })();
    };
    scheduleIdleTask(processNextBatch);
  }
  return annotated;
}

function isOwnMutation(mutation: MutationRecord): boolean {
  const nodes = [...Array.from(mutation.addedNodes), ...Array.from(mutation.removedNodes)];
  if (nodes.length === 0) return true;
  return nodes.every(
    (node) =>
      node.nodeType === 1 &&
      ((node as Element).hasAttribute(BADGE_ATTR) ||
        (node as Element).hasAttribute(BADGE_STYLE_ATTR) ||
        (node as Element).hasAttribute(PANEL_ATTR))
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
      void scanAndAnnotate(
        document,
        location.hostname,
        sendMatchRequest,
        () => !stopped
      );
    }, DEBOUNCE_MS);
  };

  if (typeof MutationObserver !== "undefined" && document.documentElement) {
    const observer = new MutationObserver((mutations) => {
      if (mutations.every(isOwnMutation)) return;
      scheduleScan();
    });
    const observeRoot = observerRootForHost(location.hostname, document);
    if (observeRoot) {
      observer.observe(observeRoot, { childList: true, subtree: true });
    }
    void scanAndAnnotate(
      document,
      location.hostname,
      sendMatchRequest,
      () => !stopped
    );
    return {
      stop: () => {
        stopped = true;
        observer.disconnect();
        if (timer !== undefined) clearTimeout(timer);
      },
    };
  }

  void scanAndAnnotate(
    document,
    location.hostname,
    sendMatchRequest,
    () => !stopped
  );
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