// Publish the same offline build to GitHub Pages and the static archive.
import { access, cp, readFile, rm } from "node:fs/promises";
import "../apps/web/scripts/build-site.mjs";
const output = new URL("../dist/site/", import.meta.url);
await rm(output, { recursive: true, force: true });
await cp(new URL("../apps/web/dist/site/", import.meta.url), output, { recursive: true });

// Fail before uploading a partial Pages deployment.
for (const path of ["index.html", "app/index.html", "app/styles/styles.css", "app/src/view.js", "app/src/grid.js", "app/src/smart.js", "app/src/solve.js", "app/src/solution.js", "app/src/solution-view.js", "app/src/math-reader-quick-worker.js", "app/vendor/quick/ort-wasm-simd-threaded.wasm", "app/vendor/quick/encoder.onnx", "app/vendor/quick/decoder.onnx", "app/demo/signatures.json", "app/sw-manifest.json", "app/src/p2p-session.js", "app/src/p2p-config.js", "install.sh", "install.ps1"]) {
  await access(new URL(path, output));
}

// Keep the public download link and both installers on the same release.
const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
for (const [file, marker] of [
  ["index.html", `/releases/tag/v${version}"`],
  ["install.sh", `version=${version}\n`],
  ["install.ps1", `$version = '${version}'\n`],
]) {
  const content = (await readFile(new URL(file, output), "utf8")).replaceAll("\r\n", "\n");
  if (!content.includes(marker)) throw new Error(`${file} must reference Quanta ${version}`);
}
