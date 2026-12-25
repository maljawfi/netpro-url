export type MatchStatus = "exact-port" | "same-host-diff-port" | "none";

export interface HostRecord {
  hostname: string;
  lastVisited: number;
  visitCount: number;
  ports: number[];
  paths: string[];
}

export interface PortEntry {
  port: number;
  lastVisited: number;
  visitCount: number;
}

export type ThemeMode = "auto" | "dark" | "light";

export interface TrackerSettings {
  ignorePrivateNetworks: boolean;
  stripTrackingParams: boolean;
  theme: ThemeMode;
}

export const DEFAULT_SETTINGS: TrackerSettings = {
  ignorePrivateNetworks: true,
  stripTrackingParams: true,
  theme: "auto",
};

export interface MatchQuery {
  hostname: string;
  port?: number;
}

export const MAX_BATCH_LOOKUP = 500;

export function matchLookupKey(hostname: string, port?: number): string {
  return port === undefined ? hostname : `${hostname}#${port}`;
}

export interface BatchLookupRequest {
  type: "MATCH_HOSTS_BATCH";
  hostnames?: string[];
  entries?: MatchQuery[];
}

export type MatchMap = Record<string, MatchResult>;

export interface CacheInvalidationRequest {
  type: "INVALIDATE_CACHE";
}

export interface MatchRequest {
  type: "MATCH_HOSTS";
  hostnames: string[];
  entries?: MatchQuery[];
}

export interface MatchResult {
  hostname: string;
  status: MatchStatus;
  matchedPort: number | null;
  otherPorts: number[];
  visitCount: number;
  lastVisited: number | null;
  ports?: number[];
  paths?: string[];
}