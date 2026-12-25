import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import {
  crc32,
  createZipArchive,
  listZipEntries,
  packageZip,
  packageXpi,
  packageCrx,
  resolveBinary,
  runCli,
} from "../scripts/package.mjs";

let tempRoot: string;

function writeFixture(root: string, target: "chromium" | "firefox"): void {
  const dir = join(root, "dist", target);
  mkdirSync(join(dir, "background"), { recursive: true });
  mkdirSync(join(dir, "content"), { recursive: true });
  mkdirSync(join(dir, "popup"), { recursive: true });
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ manifest_version: 3, name: target }));
  writeFileSync(join(dir, "background", "index.js"), "console.log('background');");
  writeFileSync(join(dir, "content", "search-injector.js"), "console.log('content');");
  writeFileSync(join(dir, "popup", "index.html"), "<!doctype html><title>popup</title>");
  writeFileSync(join(dir, "popup", "popup.css"), "body{}");
  writeFileSync(join(dir, "popup", "popup.js"), "console.log('popup');");
}

function readFirstLocalEntry(zipPath: string): { name: string; content: string } {
  const buffer = readFileSync(zipPath);
  const method = buffer.readUInt16LE(8);
  const compSize = buffer.readUInt32LE(18);
  const nameLen = buffer.readUInt16LE(26);
  const extraLen = buffer.readUInt16LE(28);
  const name = buffer.subarray(30, 30 + nameLen).toString("utf8");
  const dataStart = 30 + nameLen + extraLen;
  const data = buffer.subarray(dataStart, dataStart + compSize);
  const content = (method === 8 ? inflateRawSync(data) : data).toString("utf8");
  return { name, content };
}

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "ip-tracker-package-"));
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

describe("crc32", () => {
  it("matches the standard check value", () => {
    expect(crc32(Buffer.from("123456789"))).toBe(0xcbf43926);
    expect(crc32(Buffer.alloc(0))).toBe(0);
  });
});

describe("createZipArchive and listZipEntries", () => {
  it("creates a valid zip with entries relative to the source directory", () => {
    writeFixture(tempRoot, "chromium");
    const sourceDir = join(tempRoot, "dist", "chromium");
    const outFile = join(tempRoot, "out", "test.zip");
    const result = createZipArchive(sourceDir, outFile, new Date("2026-01-02T03:04:06Z"));

    expect(result.file).toBe(outFile);
    expect(result.entries).toEqual([
      "background/index.js",
      "content/search-injector.js",
      "manifest.json",
      "popup/index.html",
      "popup/popup.css",
      "popup/popup.js",
    ]);
    expect(result.bytes).toBeGreaterThan(0);

    const header = readFileSync(outFile).subarray(0, 4).toString("latin1");
    expect(header).toBe("PK\u0003\u0004");
    expect(listZipEntries(outFile)).toEqual(result.entries);
  });

  it("round-trips file content through deflate/or store", () => {
    writeFixture(tempRoot, "chromium");
    const outFile = join(tempRoot, "roundtrip.zip");
    createZipArchive(join(tempRoot, "dist", "chromium"), outFile);
    const first = readFirstLocalEntry(outFile);
    expect(first.name).toBe("background/index.js");
    expect(first.content).toBe("console.log('background');");
  });

  it("rejects missing or empty source directories", () => {
    expect(() => createZipArchive(join(tempRoot, "nope"), join(tempRoot, "x.zip"))).toThrow(
      /does not exist/
    );
    mkdirSync(join(tempRoot, "empty"), { recursive: true });
    expect(() => createZipArchive(join(tempRoot, "empty"), join(tempRoot, "x.zip"))).toThrow(
      /empty/
    );
  });

  it("rejects files that are not zip archives", () => {
    const bogus = join(tempRoot, "bogus.zip");
    writeFileSync(bogus, "not a zip");
    expect(() => listZipEntries(bogus)).toThrow(/EOCD/);
  });
});

describe("packageZip and packageXpi", () => {
  it("packages dist/chromium contents at zip root into releases", () => {
    writeFixture(tempRoot, "chromium");
    const result = packageZip({ rootDir: tempRoot, now: new Date(2026, 0, 2) });
    expect(result.file).toBe(join(tempRoot, "releases", "ip-visit-tracker-chromium.zip"));
    expect(existsSync(result.file)).toBe(true);
    const names = listZipEntries(result.file);
    expect(names).toContain("manifest.json");
    expect(names.some((n) => n.startsWith("chromium/") || n.startsWith("dist/"))).toBe(false);
  });

  it("packages dist/firefox contents at xpi root into releases (not parent folder)", () => {
    writeFixture(tempRoot, "firefox");
    const result = packageXpi({ rootDir: tempRoot, now: new Date(2026, 0, 2) });
    expect(result.file).toBe(join(tempRoot, "releases", "ip-visit-tracker-firefox.xpi"));
    expect(existsSync(result.file)).toBe(true);
    const names = listZipEntries(result.file);
    expect(names).toContain("manifest.json");
    expect(names).toContain("popup/index.html");
    expect(names.some((n) => n.startsWith("firefox/") || n.startsWith("dist/"))).toBe(false);
  });

  it("fails with a clear message when dist is missing", () => {
    expect(() => packageZip({ rootDir: tempRoot })).toThrow(/Missing .*manifest\.json/);
    expect(() => packageXpi({ rootDir: tempRoot })).toThrow(/Missing .*manifest\.json/);
  });
});

describe("packageCrx preconditions", () => {
  it("fails clearly without PRIVATE_KEY_PATH and creates no crx", () => {
    writeFixture(tempRoot, "chromium");
    let message = "";
    const code = runCli(["crx"], {
      rootDir: tempRoot,
      env: {},
      log: () => undefined,
      logError: (m) => {
        message = m;
      },
    });
    expect(code).toBe(1);
    expect(message).toContain("PRIVATE_KEY_PATH");
    expect(existsSync(join(tempRoot, "releases", "ip-visit-tracker-chromium.crx"))).toBe(false);
  });

  it("fails clearly when PRIVATE_KEY_PATH points to a missing file", () => {
    writeFixture(tempRoot, "chromium");
    expect(() =>
      packageCrx({ rootDir: tempRoot, env: { PRIVATE_KEY_PATH: join(tempRoot, "missing.pem") } })
    ).toThrow(/does not exist/);
    expect(existsSync(join(tempRoot, "releases", "ip-visit-tracker-chromium.crx"))).toBe(false);
  });

  it("fails clearly when CHROME_BIN is not executable", () => {
    writeFixture(tempRoot, "chromium");
    const key = join(tempRoot, "key.pem");
    writeFileSync(key, "fake-key-content");
    expect(() =>
      packageCrx({
        rootDir: tempRoot,
        env: { PRIVATE_KEY_PATH: key, CHROME_BIN: join(tempRoot, "no-such-browser.exe") },
      })
    ).toThrow(/CHROME_BIN/);
    expect(existsSync(join(tempRoot, "releases", "ip-visit-tracker-chromium.crx"))).toBe(false);
  });

  it("fails clearly when the browser binary does not produce a crx", () => {
    writeFixture(tempRoot, "chromium");
    const key = join(tempRoot, "key.pem");
    writeFileSync(key, "fake-key-content");
    expect(() =>
      packageCrx({
        rootDir: tempRoot,
        env: { PRIVATE_KEY_PATH: key, CHROME_BIN: process.execPath },
      })
    ).toThrow(/No \.crx file was created/);
    expect(existsSync(join(tempRoot, "releases", "ip-visit-tracker-chromium.crx"))).toBe(false);
    expect(existsSync(join(tempRoot, "dist", "chromium.crx"))).toBe(false);
  });

  it("requires build outputs before touching keys or binaries", () => {
    expect(() => packageCrx({ rootDir: tempRoot, env: {} })).toThrow(/Missing .*manifest\.json/);
  });
});

describe("resolveBinary", () => {
  it("resolves existing absolute paths and rejects missing ones", () => {
    expect(resolveBinary(process.execPath)).toBeTruthy();
    expect(resolveBinary(join(tempRoot, "missing-binary"))).toBeNull();
    expect(resolveBinary("")).toBeNull();
  });

  it("searches PATH entries for bare executable names", () => {
    const dir = join(tempRoot, "bin");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "mytool");
    writeFileSync(file, "");
    const key = process.platform === "win32" ? "Path" : "PATH";
    expect(resolveBinary("mytool", { [key]: tempRoot })).toBeNull();
    expect(resolveBinary("mytool", { [key]: dir })).toBeTruthy();
  });
});

describe("runCli", () => {
  it("creates zip and xpi and reports relative paths", () => {
    writeFixture(tempRoot, "chromium");
    writeFixture(tempRoot, "firefox");
    const logs: string[] = [];
    const opts = {
      rootDir: tempRoot,
      env: {},
      log: (m: string) => logs.push(m),
      logError: () => undefined,
      now: new Date(2026, 0, 2),
    };
    expect(runCli(["zip"], opts)).toBe(0);
    expect(runCli(["xpi"], opts)).toBe(0);
    expect(logs.some((l) => l.includes("releases/ip-visit-tracker-chromium.zip"))).toBe(true);
    expect(logs.some((l) => l.includes("releases/ip-visit-tracker-firefox.xpi"))).toBe(true);
  });

  it("rejects unknown actions with usage message", () => {
    let error = "";
    const code = runCli(["bogus"], {
      rootDir: tempRoot,
      log: () => undefined,
      logError: (m) => {
        error = m;
      },
    });
    expect(code).toBe(1);
    expect(error).toContain("Usage:");
  });

  it("package all builds, creates zip/xpi, and skips crx when key is not configured", () => {
    writeFixture(tempRoot, "chromium");
    writeFixture(tempRoot, "firefox");
    const logs: string[] = [];
    let buildCalled = false;
    const code = runCli(["all"], {
      rootDir: tempRoot,
      env: {},
      log: (m: string) => logs.push(m),
      logError: () => undefined,
      now: new Date(2026, 0, 2),
      buildAll: () => {
        buildCalled = true;
        return 0;
      },
    });
    expect(code).toBe(0);
    expect(buildCalled).toBe(true);
    expect(existsSync(join(tempRoot, "releases", "ip-visit-tracker-chromium.zip"))).toBe(true);
    expect(existsSync(join(tempRoot, "releases", "ip-visit-tracker-firefox.xpi"))).toBe(true);
    expect(logs.some((l) => l.includes("Skipped .crx"))).toBe(true);
    expect(existsSync(join(tempRoot, "releases", "ip-visit-tracker-chromium.crx"))).toBe(false);
  });

  it("package all propagates build failure without packaging", () => {
    const code = runCli(["all"], {
      rootDir: tempRoot,
      env: {},
      log: () => undefined,
      logError: () => undefined,
      buildAll: () => 2,
    });
    expect(code).toBe(2);
    expect(existsSync(join(tempRoot, "releases"))).toBe(false);
  });

  it("package all attempts crx when PRIVATE_KEY_PATH is set and fails clearly if incomplete", () => {
    writeFixture(tempRoot, "chromium");
    writeFixture(tempRoot, "firefox");
    let error = "";
    const code = runCli(["all"], {
      rootDir: tempRoot,
      env: { PRIVATE_KEY_PATH: join(tempRoot, "missing.pem") },
      log: () => undefined,
      logError: (m) => {
        error = m;
      },
      now: new Date(2026, 0, 2),
      buildAll: () => 0,
    });
    expect(code).toBe(1);
    expect(error).toContain("PRIVATE_KEY_PATH");
    expect(existsSync(join(tempRoot, "releases", "ip-visit-tracker-chromium.zip"))).toBe(true);
    expect(existsSync(join(tempRoot, "releases", "ip-visit-tracker-chromium.crx"))).toBe(false);
  });
});