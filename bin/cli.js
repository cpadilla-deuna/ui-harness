#!/usr/bin/env bun
// ui-harness CLI.
//   ui-harness [cwd]                   sessions server (default cwd: current dir)
//   ui-harness extension-path          prints the absolute path of the built extension
//   ui-harness install-extension [dir] copies the extension to a stable dir (default ~/.ui-harness/extension)
import { cp, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";

const dist = resolve(import.meta.dir, "../extension/dist");
const [cmd, arg] = process.argv.slice(2);

async function requireDist() {
  const ok = await stat(`${dist}/manifest.json`).then(() => true, () => false);
  if (!ok) {
    console.error(`Extension not built: ${dist} has no manifest.json.\nUse a release tag (they include dist) or run \`bun run build:ext\` in the package.`);
    process.exit(1);
  }
}

if (cmd === "extension-path") {
  await requireDist();
  console.log(dist);
} else if (cmd === "install-extension") {
  await requireDist();
  const target = resolve(arg ?? `${homedir()}/.ui-harness/extension`);
  await rm(target, { recursive: true, force: true });
  await cp(dist, target, { recursive: true });
  console.log(`Extension copied to ${target}\nchrome://extensions → Developer mode → Load unpacked → that folder.\nTo update: run this command again and press reload in chrome://extensions.`);
} else if (cmd === "--help" || cmd === "-h") {
  console.log("usage: ui-harness [cwd] | extension-path | install-extension [dir]");
} else {
  // index.tsx reads process.argv[2] as the cwd.
  await import("../index.tsx");
}
