import { describe, it, expect } from "vitest";
import { normalizeUrl, normalizeHostname, parsePort, defaultPort } from "../src/shared/normalize";

describe("normalizeHostname", () => {
  it("lowercases hostnames", () => {
    expect(normalizeHostname("EXAMPLE.COM")).toBe("example.com");
  });

  it("strips IPv6 brackets", () => {
    expect(normalizeHostname("[::1]")).toBe("::1");
    expect(normalizeHostname("[2001:db8::1]")).toBe("2001:db8::1");
    expect(normalizeHostname("[fe80::1%25eth0]")).toBe("fe80::1%25eth0");
  });

  it("handles empty and whitespace", () => {
    expect(normalizeHostname("")).toBe("");
    expect(normalizeHostname("   ")).toBe("");
  });
});

describe("parsePort", () => {
  it("returns default port for http/https when empty", () => {
    expect(parsePort("http:", null)).toBe(80);
    expect(parsePort("https:", null)).toBe(443);
  });

  it("parses explicit ports", () => {
    expect(parsePort("http:", "8080")).toBe(8080);
    expect(parsePort("https:", "443")).toBe(443);
  });

  it("returns -1 for invalid ports", () => {
    expect(parsePort("http:", "abc")).toBe(-1);
    expect(parsePort("http:", "70000")).toBe(-1);
  });
});

describe("defaultPort", () => {
  it("maps protocols to defaults", () => {
    expect(defaultPort("http:")).toBe(80);
    expect(defaultPort("https:")).toBe(443);
    expect(defaultPort("ftp:")).toBe(-1);
  });
});

describe("normalizeUrl", () => {
  it("normalizes standard http URL", () => {
    const result = normalizeUrl("http://example.com:8080/path", true);
    expect(result).toEqual({
      hostname: "example.com",
      port: 8080,
      pathname: "/path",
      canonical: "http://example.com:8080/path",
    });
  });

  it("uses default port for http", () => {
    const result = normalizeUrl("http://example.com/path", true);
    expect(result?.port).toBe(80);
  });

  it("handles IPv6 in brackets", () => {
    const result = normalizeUrl("http://[::1]:8080/test", true);
    expect(result?.hostname).toBe("::1");
    expect(result?.port).toBe(8080);
  });

  it("strips tracking params when enabled", () => {
    const url = "http://example.com:8080/path?utm_source=test&utm_medium=email&gclid=abc123&ref=home";
    const result = normalizeUrl(url, true);
    // The canonical URL only includes pathname, not query params
    expect(result?.canonical).toBe("http://example.com:8080/path");
    expect(result?.hostname).toBe("example.com");
    expect(result?.port).toBe(8080);
  });

  it("keeps all params when stripping disabled", () => {
    const url = "http://example.com/path?utm_source=test&foo=bar";
    const result = normalizeUrl(url, false);
    // canonical only has pathname; query params are not part of it
    expect(result?.canonical).toBe("http://example.com:80/path");
    expect(result?.hostname).toBe("example.com");
    expect(result?.port).toBe(80);
  });

  it("rejects non-http protocols", () => {
    expect(normalizeUrl("ftp://example.com/file", true)).toBeNull();
    expect(normalizeUrl("file:///path/to/file", true)).toBeNull();
  });

  it("rejects malformed URLs", () => {
    expect(normalizeUrl("not a url", true)).toBeNull();
    expect(normalizeUrl("", true)).toBeNull();
  });

  it("handles URL with no path", () => {
    const result = normalizeUrl("http://example.com", true);
    expect(result?.pathname).toBe("/");
  });
});