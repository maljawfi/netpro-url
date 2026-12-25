import browser from "webextension-polyfill";
import { normalizeUrl } from "@shared/normalize";
import { shouldTrackHost } from "@shared/private-ip";
import { getMatchesForHosts, upsertVisit, getSettings } from "@shared/storage";
import type { MatchRequest, MatchResult } from "@shared/types";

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

browser.webNavigation.onCommitted.addListener((details) => {
  void handleCommitted(details);
});

browser.runtime.onMessage.addListener((request: unknown) => {
  if (
    typeof request === "object" &&
    request !== null &&
    (request as MatchRequest).type === "MATCH_HOSTS"
  ) {
    return handleMessage(request as MatchRequest);
  }
  return Promise.resolve([]);
});