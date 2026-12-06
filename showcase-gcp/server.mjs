import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = process.env.STATIC_DIST_DIR || path.join(__dirname, "dist");
const PORT = Number(process.env.PORT || 8080);

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function applyCors(req, res) {
  const allowed = (process.env.ALLOWED_ORIGINS || "https://allen5288.github.io")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const origin = req.headers.origin || "";
  let allowOrigin = allowed[0] || "https://allen5288.github.io";
  if (allowed.includes(origin) || origin.startsWith("http://localhost:") || origin.startsWith("http://127.0.0.1:")) {
    allowOrigin = origin;
  }
  res.setHeader("Access-Control-Allow-Origin", allowOrigin);
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Vary", "Origin");
}

export function createDevOpsServer(distDir = DIST_DIR) {
  return http.createServer((req, res) => {
    applyCors(req, res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", service: "devops-apps-showcase" }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/build-info") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          service: process.env.K_SERVICE || "devops-apps-showcase",
          revision: process.env.K_REVISION || "local",
          region: process.env.K_SERVICE ? "us-central1" : "local",
          gitSha: process.env.GIT_SHA || "dev",
          builtAt: process.env.BUILT_AT || new Date().toISOString(),
          imageStrategy: "multi-stage-node22-alpine-nonroot",
          trivyGate: "HIGH,CRITICAL (--ignore-unfixed)",
          sbomFormat: "CycloneDX-JSON",
          arch: process.arch,
          nodeVersion: process.version,
        }),
      );
      return;
    }

    // Serve built Tic-Tac-Toe React SPA from distDir
    let relPath = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
    const safeTarget = path.resolve(distDir, relPath);
    if (!safeTarget.startsWith(path.resolve(distDir))) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }

    let targetFile = safeTarget;
    if (!fs.existsSync(targetFile) || fs.statSync(targetFile).isDirectory()) {
      targetFile = path.join(distDir, "index.html");
    }
    if (!fs.existsSync(targetFile)) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "dist/index.html not built yet" }));
      return;
    }

    const ext = path.extname(targetFile);
    res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
    fs.createReadStream(targetFile).pipe(res);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = createDevOpsServer();
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`DevOps Cloud Run Showcase listening on http://0.0.0.0:${PORT}`);
  });
}
