import browser from "webextension-polyfill";
import { normalizeUrl } from "@shared/normalize";
import { shouldTrackHost } from "@shared/private-ip";
import { getMatchesForHosts, upsertVisit, getSettings, clearMatchCache } from "@shared/storage";
import {
  MAX_BATCH_LOOKUP,
  matchLookupKey,
  type BatchLookupRequest,
  type MatchMap,
  type MatchQuery,
  type MatchRequest,
  type MatchResult,
} from "@shared/types";

async function handleCommitted(details: {
  frameId: number;
  url: string;
  timeStamp: number;
}): Promise<void> {
  if (details.frameId !== 0) return;
  const url = details.url;
  if (!url.startsWith("http:") && !url.startsWith("https:")) return;

  const settings = await getSettings();
  const normalized = normalizeUrl(url, settings.stripTrackingParams);
  if (!normalized) return;

  if (!shouldTrackHost(normalized.hostname, settings.ignorePrivateNetworks)) return;

  await upsertVisit(normalized.hostname, normalized.port, details.timeStamp, normalized.pathname);
}

async function handleMessage(request: MatchRequest): Promise<MatchResult[]> {
  const queries = Array.isArray(request.entries)
    ? request.entries
    : Array.isArray(request.hostnames)
      ? request.hostnames
      : [];
  return getMatchesForHosts(queries);
}

function collectBatchQueries(request: BatchLookupRequest): MatchQuery[] {
  const queries: MatchQuery[] = [];
  const seen = new Set<string>();

  const addQuery = (candidate: MatchQuery | string): void => {
    if (queries.length >= MAX_BATCH_LOOKUP) return;
    const query: MatchQuery =
      typeof candidate === "string" ? { hostname: candidate } : candidate;
    if (!query || typeof query.hostname !== "string") return;
    const hostname = query.hostname.trim().toLowerCase();
    if (hostname.length === 0) return;
    const port =
      typeof query.port === "number" && Number.isFinite(query.port) ? query.port : undefined;
    const key = matchLookupKey(hostname, port);
    if (seen.has(key)) return;
    seen.add(key);
    queries.push(port === undefined ? { hostname } : { hostname, port });
  };

  if (Array.isArray(request.entries)) {
    for (const entry of request.entries) addQuery(entry);
  }
  if (Array.isArray(request.hostnames)) {
    for (const hostname of request.hostnames) addQuery(hostname);
  }
  return queries;
}

async function handleBatchLookup(request: BatchLookupRequest): Promise<MatchMap> {
  const queries = collectBatchQueries(request);
  if (queries.length === 0) return {};
  const results = await getMatchesForHosts(queries);
  const map: MatchMap = {};
  for (let i = 0; i < queries.length; i++) {
    const result = results[i];
    if (!result) continue;
    const query = queries[i];
    map[matchLookupKey(query.hostname, query.port)] = result;
  }
  return map;
}

browser.webNavigation.onCommitted.addListener((details) => {
  void handleCommitted(details);
});

browser.runtime.onMessage.addListener((request: unknown) => {
  if (typeof request !== "object" || request === null) {
    return Promise.resolve([]);
  }
  const type = (request as { type?: unknown }).type;
  if (type === "MATCH_HOSTS") {
    return handleMessage(request as MatchRequest);
  }
  if (type === "MATCH_HOSTS_BATCH" || type === "BATCH_LOOKUP") {
    return handleBatchLookup(request as BatchLookupRequest);
  }
  if (type === "INVALIDATE_CACHE") {
    clearMatchCache();
    return Promise.resolve({ ok: true });
  }
  return Promise.resolve([]);
});