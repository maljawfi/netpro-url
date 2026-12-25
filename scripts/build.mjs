import { build } from "vite";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const target = process.argv[2];
if (target !== "chromium" && target !== "firefox") {
  console.error("Usage: node scripts/build.mjs <chromium|firefox>");
  process.exit(1);
}

const outDir = resolve("dist", target);
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

process.env.BUILD_TARGET = target;
for (const entry of ["background", "content", "popup"]) {
  process.env.BUILD_ENTRY = entry;
  await build();
}

mkdirSync(resolve(outDir, "popup"), { recursive: true });
cpSync(resolve("src", "popup", "index.html"), resolve(outDir, "popup", "index.html"));
cpSync(resolve("src", "popup", "popup.css"), resolve(outDir, "popup", "popup.css"));
cpSync(resolve("fonts"), resolve(outDir, "fonts"), { recursive: true });
cpSync(resolve("icons"), resolve(outDir, "icons"), { recursive: true });

const base = JSON.parse(readFileSync(resolve("manifests", "base.manifest.json"), "utf8"));
const overlay = JSON.parse(readFileSync(resolve("manifests", `${target}.manifest.json`), "utf8"));
const manifest = { ...base, ...overlay };
writeFileSync(resolve(outDir, "manifest.json"), JSON.stringify(manifest, null, 2));

const required = [
  "manifest.json",
  "background/index.js",
  "content/search-injector.js",
  "popup/index.html",
  "popup/popup.css",
  "popup/popup.js",
  "fonts/cairo-arabic.woff2",
  "fonts/cairo-latin.woff2",
  "icons/icon.svg",
  "icons/icon-16.png",
  "icons/icon-32.png",
  "icons/icon-48.png",
  "icons/icon-128.png",
];
for (const file of required) {
  if (!existsSync(resolve(outDir, file))) {
    throw new Error(`Build output missing required file: ${file}`);
  }
}

console.log(
  `Built dist/${target}: ${required.join(", ")} (manifest merged from manifests/base + manifests/${target})`
);