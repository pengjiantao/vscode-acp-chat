const esbuild = require("esbuild");
const fs = require("fs/promises");
const path = require("path");

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

const esbuildProblemMatcherPlugin = {
  name: "esbuild-problem-matcher",
  setup(build) {
    build.onStart(() => {
      console.log("[watch] build started");
    });
    build.onEnd((result) => {
      result.errors.forEach(({ text, location }) => {
        console.error(`✘ [ERROR] ${text}`);
        if (location == null) return;
        console.error(
          `    ${location.file}:${location.line}:${location.column}:`
        );
      });
      console.log("[watch] build finished");
    });
  },
};

const notifierAssetsPlugin = {
  name: "notifier-assets",
  setup(build) {
    let assetsCopied = false;
    build.onEnd(async (result) => {
      if (result.errors.length > 0 || assetsCopied) return;
      const notifierRoot = path.dirname(
        require.resolve("node-notifier/package.json")
      );
      const target = path.join(__dirname, "dist", "notifier");
      // Remove helpers left by older builds before copying the supported backends.
      await fs.rm(target, { recursive: true, force: true });
      await fs.mkdir(target, { recursive: true });
      for (const asset of [
        "snoreToast",
        "mac.noindex",
        "terminal-notifier-LICENSE",
      ]) {
        await fs.cp(
          path.join(notifierRoot, "vendor", asset),
          path.join(target, asset),
          { recursive: true }
        );
      }
      await fs.copyFile(
        path.join(notifierRoot, "LICENSE"),
        path.join(target, "LICENSE")
      );
      assetsCopied = true;
    });
  },
};

async function main() {
  const extensionCtx = await esbuild.context({
    entryPoints: ["src/extension.ts"],
    bundle: true,
    format: "cjs",
    minify: production,
    sourcemap: !production,
    sourcesContent: false,
    platform: "node",
    outfile: "dist/extension.js",
    external: ["vscode"],
    logLevel: "warning",
    plugins: [esbuildProblemMatcherPlugin, notifierAssetsPlugin],
  });

  const webviewCtx = await esbuild.context({
    entryPoints: ["src/views/webview/main.ts"],
    bundle: true,
    format: "iife",
    minify: production,
    sourcemap: !production,
    sourcesContent: false,
    platform: "browser",
    outfile: "dist/webview.js",
    logLevel: "warning",
    plugins: [esbuildProblemMatcherPlugin],
  });

  if (watch) {
    await Promise.all([extensionCtx.watch(), webviewCtx.watch()]);
  } else {
    await Promise.all([extensionCtx.rebuild(), webviewCtx.rebuild()]);
    await Promise.all([extensionCtx.dispose(), webviewCtx.dispose()]);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
