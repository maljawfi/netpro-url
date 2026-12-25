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

export interface TrackerSettings {
  ignorePrivateNetworks: boolean;
  stripTrackingParams: boolean;
}

export const DEFAULT_SETTINGS: TrackerSettings = {
  ignorePrivateNetworks: true,
  stripTrackingParams: true,
};

export interface MatchQuery {
  hostname: string;
  port?: number;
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