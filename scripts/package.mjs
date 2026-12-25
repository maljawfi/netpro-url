import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join, relative, resolve, sep } from "node:path";
import { deflateRawSync } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

export function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date = new Date()) {
  const time =
    ((date.getHours() & 0x1f) << 11) |
    ((date.getMinutes() & 0x3f) << 5) |
    (Math.floor(date.getSeconds() / 2) & 0x1f);
  const day =
    (((date.getFullYear() - 1980) & 0x7f) << 9) |
    (((date.getMonth() + 1) & 0x0f) << 5) |
    (date.getDate() & 0x1f);
  return { time: time & 0xffff, day: day & 0xffff };
}

function collectFiles(dir, base = dir, out = []) {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(full, base, out);
    } else if (entry.isFile()) {
      const rel = relative(base, full).split(sep).join("/");
      out.push({ absolute: full, name: rel });
    }
  }
  return out;
}

export function createZipArchive(sourceDir, outFile, now = new Date()) {
  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    throw new Error(`Source directory does not exist: ${sourceDir}`);
  }
  const files = collectFiles(sourceDir);
  if (files.length === 0) {
    throw new Error(`Source directory is empty: ${sourceDir}`);
  }

  const { time, day } = dosDateTime(now);
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const original = readFileSync(file.absolute);
    const deflated = deflateRawSync(original);
    const useDeflate = deflated.length < original.length;
    const data = useDeflate ? deflated : original;
    const method = useDeflate ? 8 : 0;
    const nameBuf = Buffer.from(file.name, "utf8");
    const checksum = crc32(original);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(original.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    localParts.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(original.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);

    centralParts.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  mkdirSync(dirname(outFile), { recursive: true });
  const archive = Buffer.concat([...localParts, ...centralParts, eocd]);
  writeFileSync(outFile, archive);
  return {
    file: outFile,
    entries: files.map((f) => f.name),
    bytes: archive.length,
  };
}

export function listZipEntries(zipPath) {
  const buffer = readFileSync(zipPath);
  let eocdOffset = -1;
  for (let i = buffer.length - 22; i >= 0; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error(`Not a valid ZIP archive (no EOCD): ${zipPath}`);
  }
  const total = buffer.readUInt16LE(eocdOffset + 10);
  let pos = buffer.readUInt32LE(eocdOffset + 16);
  const names = [];
  for (let i = 0; i < total; i++) {
    if (buffer.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error(`Corrupt central directory at entry ${i} in ${zipPath}`);
    }
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    names.push(buffer.subarray(pos + 46, pos + 46 + nameLen).toString("utf8"));
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

const RELEASES_DIR = "releases";

function requireManifest(sourceDir, buildCommand) {
  if (!existsSync(join(sourceDir, "manifest.json"))) {
    throw new Error(
      `Missing ${join(sourceDir, "manifest.json")}. Run "${buildCommand}" first.`
    );
  }
}

export function packageZip(options = {}) {
  const rootDir = options.rootDir ?? ROOT;
  const sourceDir = join(rootDir, "dist", "chromium");
  requireManifest(sourceDir, "npm run build:chromium");
  const outFile = join(rootDir, RELEASES_DIR, "ip-visit-tracker-chromium.zip");
  return createZipArchive(sourceDir, outFile, options.now);
}

export function packageXpi(options = {}) {
  const rootDir = options.rootDir ?? ROOT;
  const sourceDir = join(rootDir, "dist", "firefox");
  requireManifest(sourceDir, "npm run build:firefox");
  const outFile = join(rootDir, RELEASES_DIR, "ip-visit-tracker-firefox.xpi");
  return createZipArchive(sourceDir, outFile, options.now);
}

export function resolveBinary(candidate, env = process.env) {
  if (!candidate || !candidate.trim()) return null;
  const value = candidate.trim();
  const hasSeparator = value.includes("/") || value.includes("\\");
  if (hasSeparator) {
    return existsSync(value) ? resolve(value) : null;
  }
  const pathValue = env.PATH ?? env.Path ?? "";
  const extensions =
    process.platform === "win32"
      ? ["", ...(env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)]
      : [""];
  for (const dir of pathValue.split(delimiter)) {
    if (!dir) continue;
    for (const ext of extensions) {
      const full = join(dir, value + ext);
      if (existsSync(full)) return full;
    }
  }
  return null;
}

export function findDefaultChromeBinary(env = process.env) {
  const candidates = [];
  if (process.platform === "win32") {
    const programFiles = env.ProgramFiles ?? env.PROGRAMFILES ?? "C:\\Program Files";
    const programFilesX86 = env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    const localAppData = env.LOCALAPPDATA ?? "";
    candidates.push(
      join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
      join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
      localAppData ? join(localAppData, "Google", "Chrome", "Application", "chrome.exe") : "",
      join(programFiles, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      join(programFilesX86, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      localAppData
        ? join(localAppData, "BraveSoftware", "Brave-Browser", "Application", "brave.exe")
        : ""
    );
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      "/Applications/Chromium.app/Contents/MacOS/Chromium"
    );
  } else {
    candidates.push(
      "google-chrome",
      "google-chrome-stable",
      "chromium",
      "chromium-browser",
      "brave-browser",
      "brave"
    );
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    const resolved = resolveBinary(candidate, env);
    if (resolved) return resolved;
  }
  return null;
}

export function packageCrx(options = {}) {
  const rootDir = options.rootDir ?? ROOT;
  const env = options.env ?? process.env;
  const sourceDir = join(rootDir, "dist", "chromium");
  requireManifest(sourceDir, "npm run build:chromium");

  const keyPathRaw = (env.PRIVATE_KEY_PATH ?? "").trim();
  if (!keyPathRaw) {
    throw new Error(
      "PRIVATE_KEY_PATH is not set. A Chrome/Brave private key (.pem) is required to create a signed .crx. No .crx file was created."
    );
  }
  const keyPath = resolve(keyPathRaw);
  if (!existsSync(keyPath)) {
    throw new Error(
      `PRIVATE_KEY_PATH does not exist: ${keyPath}. No .crx file was created.`
    );
  }

  const chromeBinRaw = (env.CHROME_BIN ?? "").trim();
  let binary;
  if (chromeBinRaw) {
    binary = resolveBinary(chromeBinRaw, env);
    if (!binary) {
      throw new Error(
        `CHROME_BIN is not an executable path: ${chromeBinRaw}. No .crx file was created.`
      );
    }
  } else {
    binary = findDefaultChromeBinary(env);
    if (!binary) {
      throw new Error(
        "No Chrome/Brave executable found in default locations. Set CHROME_BIN to the browser executable or run package:crx where Chrome/Brave is installed. No .crx file was created."
      );
    }
  }

  const expectedCrx = `${sourceDir}.crx`;
  rmSync(expectedCrx, { force: true });
  const result = spawnSync(
    binary,
    [
      `--pack-extension=${sourceDir}`,
      `--pack-extension-key=${keyPath}`,
      "--no-message-box",
    ],
    { encoding: "utf8", timeout: 120000, windowsHide: true, cwd: rootDir }
  );
  if (result.error) {
    throw new Error(`Failed to run browser binary ${binary}: ${result.error.message}`);
  }
  if (!existsSync(expectedCrx)) {
    const stderr = (result.stderr ?? "").trim();
    const stdout = (result.stdout ?? "").trim();
    throw new Error(
      `Browser did not produce ${expectedCrx} (exit=${result.status ?? "unknown"}). ${stderr || stdout || "No output."} No .crx file was created.`
    );
  }
  const header = readFileSync(expectedCrx).subarray(0, 4).toString("latin1");
  if (header !== "Cr24") {
    rmSync(expectedCrx, { force: true });
    throw new Error(`Packed file is not a valid CRX (missing Cr24 header): ${expectedCrx}`);
  }

  mkdirSync(join(rootDir, RELEASES_DIR), { recursive: true });
  const outFile = join(rootDir, RELEASES_DIR, "ip-visit-tracker-chromium.crx");
  rmSync(outFile, { force: true });
  try {
    renameSync(expectedCrx, outFile);
  } catch {
    writeFileSync(outFile, readFileSync(expectedCrx));
    rmSync(expectedCrx, { force: true });
  }
  return { file: outFile, binary };
}

export function buildAll(rootDir = ROOT, env = process.env, log = console.log) {
  for (const target of ["chromium", "firefox"]) {
    const result = spawnSync(
      process.execPath,
      [join(rootDir, "scripts", "build.mjs"), target],
      { stdio: "inherit", cwd: rootDir, env }
    );
    if (result.status !== 0) {
      log(`Build failed for ${target}`);
      return result.status ?? 1;
    }
  }
  return 0;
}

export function runCli(args, options = {}) {
  const rootDir = options.rootDir ?? ROOT;
  const env = options.env ?? process.env;
  const log = options.log ?? console.log;
  const logError = options.logError ?? console.error;
  const action = args[0];
  const relativeToRoot = (file) => relative(rootDir, file).split(sep).join("/");

  try {
    switch (action) {
      case "zip": {
        const result = packageZip({ rootDir, now: options.now });
        log(
          `Created ${relativeToRoot(result.file)} (${result.entries.length} files, ${result.bytes} bytes)`
        );
        return 0;
      }
      case "xpi": {
        const result = packageXpi({ rootDir, now: options.now });
        log(
          `Created ${relativeToRoot(result.file)} (${result.entries.length} files, ${result.bytes} bytes)`
        );
        return 0;
      }
      case "crx": {
        const result = packageCrx({ rootDir, env });
        log(`Created ${relativeToRoot(result.file)} using ${result.binary}`);
        return 0;
      }
      case "all": {
        const buildStatus = (options.buildAll ?? buildAll)(rootDir, env, log);
        if (buildStatus !== 0) return buildStatus;
        const zip = packageZip({ rootDir, now: options.now });
        log(
          `Created ${relativeToRoot(zip.file)} (${zip.entries.length} files, ${zip.bytes} bytes)`
        );
        const xpi = packageXpi({ rootDir, now: options.now });
        log(
          `Created ${relativeToRoot(xpi.file)} (${xpi.entries.length} files, ${xpi.bytes} bytes)`
        );
        if ((env.PRIVATE_KEY_PATH ?? "").trim() !== "") {
          const crx = packageCrx({ rootDir, env });
          log(`Created ${relativeToRoot(crx.file)} using ${crx.binary}`);
        } else {
          log(
            "Skipped .crx (PRIVATE_KEY_PATH not set). Run npm run package:crx with PRIVATE_KEY_PATH (and optionally CHROME_BIN) to create a signed .crx."
          );
        }
        return 0;
      }
      default:
        logError("Usage: node scripts/package.mjs <zip|xpi|crx|all>");
        return 1;
    }
  } catch (error) {
    logError(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

const invokedDirectly =
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  process.exitCode = runCli(process.argv.slice(2));
}