// Publish the same offline build to GitHub Pages and the static archive.
import { cp, rm } from "node:fs/promises";
import "../apps/web/scripts/build-site.mjs";
const output = new URL("../dist/site/", import.meta.url);
await rm(output, { recursive: true, force: true });
await cp(new URL("../apps/web/dist/site/", import.meta.url), output, { recursive: true });
