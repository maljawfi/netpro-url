import { defineConfig, type Plugin } from "vite";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

type Target = "chromium" | "firefox";
type Entry = "background" | "content" | "popup";

const target = (process.env.BUILD_TARGET ?? "chromium") as Target;
if (target !== "chromium" && target !== "firefox") {
  throw new Error(`Unknown BUILD_TARGET: ${target}`);
}

const entryConfigs: Record<Entry, { input: string; output: string }> = {
  background: { input: resolve("src/background/index.ts"), output: "background/index.js" },
  content: { input: resolve("src/content/search-injector.ts"), output: "content/search-injector.js" },
  popup: { input: resolve("src/popup/popup.ts"), output: "popup/popup.js" },
};

function manifestPlugin(): Plugin {
  return {
    name: "merge-manifest",
    closeBundle() {
      const base = JSON.parse(
        readFileSync(resolve("manifests", "base.manifest.json"), "utf8")
      );
      const overlay = JSON.parse(
        readFileSync(resolve("manifests", `${target}.manifest.json`), "utf8")
      );
      const manifest = { ...base, ...overlay };
      writeFileSync(
        resolve("dist", target, "manifest.json"),
        JSON.stringify(manifest, null, 2)
      );
    },
  };
}

export default defineConfig(() => {
  const entry = (process.env.BUILD_ENTRY ?? "background") as Entry;
  const config = entryConfigs[entry];
  if (!config) throw new Error(`Unknown BUILD_ENTRY: ${entry}`);

  return {
    build: {
      outDir: resolve("dist", target),
      emptyOutDir: false,
      target: "es2022",
      sourcemap: false,
      minify: false,
      rollupOptions: {
        input: { [entry]: config.input },
        output: {
          format: "iife" as const,
          entryFileNames: config.output,
          chunkFileNames: "chunks/[name].js",
          assetFileNames: "assets/[name].[ext]",
          inlineDynamicImports: true,
        },
      },
    },
    resolve: {
      alias: { "@shared": resolve("src/shared") },
    },
    plugins: entry === "background" ? [manifestPlugin()] : [],
  };
});