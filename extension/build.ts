// Packages the extension into extension/dist (the folder loaded in
// chrome://extensions with "Load unpacked").
//
//   bun run build:ext            development
//   bun run build:ext --minify   for distribution
//
// Three builds because each part runs in a different context: the panel is a
// page, the service worker is a module, and the content scripts are classic
// scripts (no import/export).

import { rm, mkdir, copyFile } from "node:fs/promises";

const root = import.meta.dir;
const src = `${root}/src`;
const outdir = `${root}/dist`;
const minify = process.argv.includes("--minify");
const define = {
  "process.env.NODE_ENV": JSON.stringify(minify ? "production" : "development"),
};

await rm(outdir, { recursive: true, force: true });
await mkdir(outdir, { recursive: true });

await build("side panel", {
  entrypoints: [`${src}/sidepanel/sidepanel.html`],
  format: "esm",
});

await build("service worker", {
  entrypoints: [`${src}/background/index.ts`],
  format: "esm",
  naming: "background.[ext]",
});

await build("content scripts", {
  entrypoints: [`${src}/content/bridge.ts`, `${src}/content/main.ts`],
  // IIFE: content scripts are not modules.
  format: "iife",
  naming: "content-[name].[ext]",
});

await copyFile(`${root}/manifest.json`, `${outdir}/manifest.json`);
await copyFile(`${src}/content/page.css`, `${outdir}/page.css`);

console.log(`Extension ready in ${outdir}${minify ? " (minified)" : ""}`);

async function build(label: string, options: Partial<Bun.BuildConfig> & { entrypoints: string[] }) {
  const result = await Bun.build({ outdir, target: "browser", minify, define, ...options });
  if (!result.success) {
    console.error(`Build failed for ${label}:`);
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
}
