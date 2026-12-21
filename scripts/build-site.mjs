// Publish the same offline build to GitHub Pages and the static archive.
import { access, cp, rm } from "node:fs/promises";
import "../apps/web/scripts/build-site.mjs";
const output = new URL("../dist/site/", import.meta.url);
await rm(output, { recursive: true, force: true });
await cp(new URL("../apps/web/dist/site/", import.meta.url), output, { recursive: true });

// Fail before uploading a partial Pages deployment.
for (const path of ["index.html", "app/index.html", "app/styles/boards.css", "app/demo/signatures.json", "app/sw-manifest.json", "app/src/p2p-session.js", "app/src/p2p-config.js", "install.sh", "install.ps1"]) {
  await access(new URL(path, output));
}
