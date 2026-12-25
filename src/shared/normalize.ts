const DEFAULT_PORTS: Record<string, number> = {
  "http:": 80,
  "https:": 443,
};

export interface NormalizedUrl {
  hostname: string;
  port: number;
  pathname: string;
  canonical: string;
}

export function defaultPort(protocol: string): number {
  return DEFAULT_PORTS[protocol] ?? -1;
}

export function normalizeHostname(raw: string): string {
  let host = raw.trim().toLowerCase();
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end !== -1) {
      host = host.slice(1, end);
    }
  }
  return host;
}

export function parsePort(
  protocol: string,
  rawPort: string | null
): number {
  if (rawPort === null || rawPort === "") {
    return defaultPort(protocol);
  }
  const port = Number.parseInt(rawPort, 10);
  return Number.isFinite(port) && port >= 0 && port <= 65535 ? port : -1;
}

export function normalizeUrl(
  input: string,
  stripTrackingParams: boolean
): NormalizedUrl | null {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return null;
  }
  const hostname = normalizeHostname(url.hostname);
  if (hostname === "") {
    return null;
  }
  const port = parsePort(url.protocol, url.port === "" ? null : url.port);
  if (stripTrackingParams) {
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_|ref$|ref_)|^(fbclid|gclid|mc_(cid|eid))$/i.test(key)) {
        url.searchParams.delete(key);
      }
    }
  }
  const canonical = `${url.protocol}//${hostname}${
    port >= 0 ? `:${port}` : ""
  }${url.pathname}`;
  return { hostname, port, pathname: url.pathname, canonical };
}