// Local preview of the static build, with the discovery relay on the same port.
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createSignalServer } from "../../relay/server.mjs";

const root = fileURLToPath(new URL("../dist/site/", import.meta.url));
const types = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2",
  ".woff": "font/woff", ".wasm": "application/wasm", ".webp": "image/webp",
};
const host = "127.0.0.1";
const { server } = createSignalServer({
  host, port: Number(process.env.PORT ?? 8787),
  serve: async (req, res) => {
    try {
      const path = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
      if (path === "/" || path === "/app") return res.writeHead(302, { location: "/app/" }).end();
      const file = resolve(root, "." + path + (path.endsWith("/") ? "index.html" : ""));
      if (!file.startsWith(root) || file.endsWith(sep) || req.method !== "GET") return res.writeHead(404).end();
      const data = await readFile(file);
      res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }).end(data);
    } catch { res.writeHead(404).end(); }
  },
});
server.once("listening", () => console.log(`Quanta at http://${host}:${server.address().port}/app/`));
