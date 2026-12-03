// bun run release <version>   e.g. bun run release 0.1.1
// Builds the extension (minified), commits it with the version on a detached commit
// (dist is gitignored on main) and tags it vX.Y.Z. Does NOT push: review, then
//   git push origin vX.Y.Z
// Install elsewhere: bun add -d github:cpadilla-deuna/ui-harness#vX.Y.Z
import { $ } from "bun";

const version = process.argv[2];
if (!version || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error("usage: bun run release <x.y.z>");
  process.exit(1);
}
if ((await $`git status --porcelain --untracked-files=no`.text()).trim()) {
  console.error("Working tree has uncommitted changes. Commit them first.");
  process.exit(1);
}

const root = `${import.meta.dir}/..`;
const pkg = await Bun.file(`${root}/package.json`).json();
const manifest = await Bun.file(`${root}/extension/manifest.json`).json();
pkg.version = manifest.version = version;
await Bun.write(`${root}/package.json`, JSON.stringify(pkg, null, 2) + "\n");
await Bun.write(`${root}/extension/manifest.json`, JSON.stringify(manifest, null, 2) + "\n");

await $`bun test`;
await $`bun run build:ext --minify`;

const branch = (await $`git rev-parse --abbrev-ref HEAD`.text()).trim();
await $`git add package.json extension/manifest.json`;
// Nothing staged when the version in package.json/manifest.json already matches.
if ((await $`git diff --cached --name-only`.text()).trim()) await $`git commit -m ${"release " + version}`;
await $`git add -f extension/dist`;
await $`git commit -m ${"release " + version + ": built extension"}`;
await $`git tag v${version}`;
// Back to the source commit (without dist) so main never carries build output.
await $`git reset --hard HEAD~1`;
console.log(`Tag v${version} created (includes dist). Branch ${branch} untouched by dist.\nPush: git push origin ${branch} v${version}`);
