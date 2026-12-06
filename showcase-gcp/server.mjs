import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_DIR = process.env.STATIC_DIST_DIR || path.join(__dirname, "dist");
const PORT = Number(process.env.PORT || 8080);
const MAX_IP_BUCKETS = 2000;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function getClientIp(req) {
  const rawXff = req.headers["x-forwarded-for"];
  const xff = Array.isArray(rawXff) ? rawXff.join(",") : String(rawXff || "");
  if (xff.trim()) {
    const parts = xff
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      // Google Front End appends the real external client IP last.
      return parts[parts.length - 1];
    }
  }
  return req.socket?.remoteAddress || "local";
}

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
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "3600");
  res.setHeader("Vary", "Origin");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'",
  );
}

export function createDevOpsServer(distDir = DIST_DIR, options = {}) {
  const rootResolved = path.resolve(distDir);
  const rateLimitMax = options.rateLimitMax ?? Number(process.env.RATE_LIMIT_MAX || 120);
  const globalRateLimitMax = options.globalRateLimitMax ?? Number(process.env.GLOBAL_RATE_LIMIT_MAX || 400);

  const ipBuckets = new Map();
  let globalHits = [];

  function checkRateLimit(ip) {
    const now = Date.now();
    const windowMs = 60_000;
    globalHits = globalHits.filter((t) => now - t < windowMs);
    if (globalHits.length >= globalRateLimitMax) return false;

    let entry = ipBuckets.get(ip);
    if (!entry) {
      if (ipBuckets.size >= MAX_IP_BUCKETS) {
        ipBuckets.delete(ipBuckets.keys().next().value);
      }
      entry = [];
    } else {
      entry = entry.filter((t) => now - t < windowMs);
    }
    if (entry.length >= rateLimitMax) {
      ipBuckets.set(ip, entry);
      return false;
    }
    entry.push(now);
    ipBuckets.set(ip, entry);
    globalHits.push(now);
    return true;
  }

  const server = http.createServer((req, res) => {
    applyCors(req, res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD, OPTIONS");
      res.setHeader("Cache-Control", "no-store");
      res.writeHead(405, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Method Not Allowed — read-only showcase" }));
      return;
    }

    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    if (url.pathname === "/health") {
      res.setHeader("Cache-Control", "no-store");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(req.method === "HEAD" ? undefined : JSON.stringify({ status: "ok", service: "devops-apps-showcase" }));
      return;
    }

    if (!checkRateLimit(getClientIp(req))) {
      res.setHeader("Retry-After", "60");
      res.setHeader("Cache-Control", "no-store");
      res.writeHead(429, { "Content-Type": "application/json" });
      res.end(req.method === "HEAD" ? undefined : JSON.stringify({ error: "Too many requests — try again shortly" }));
      return;
    }

    if (url.pathname === "/api/build-info") {
      res.setHeader("Cache-Control", "no-store");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        req.method === "HEAD"
          ? undefined
          : JSON.stringify({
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

    // Serve built Tic-Tac-Toe React SPA from distDir with strict traversal guard
    let decodedPath;
    try {
      decodedPath = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Malformed request path" }));
      return;
    }
    if (decodedPath.includes("\0") || decodedPath.includes("..")) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden" }));
      return;
    }

    const relPath = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
    const safeTarget = path.resolve(rootResolved, relPath);
    if (safeTarget !== rootResolved && !safeTarget.startsWith(rootResolved + path.sep)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden" }));
      return;
    }

    let targetFile = safeTarget;
    if (!fs.existsSync(targetFile) || fs.statSync(targetFile).isDirectory()) {
      targetFile = path.join(rootResolved, "index.html");
    }
    if (!fs.existsSync(targetFile)) {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "dist/index.html not built yet" }));
      return;
    }

    const ext = path.extname(targetFile);
    const cacheControl = decodedPath.startsWith("/assets/") ? "public, max-age=3600" : "no-store";
    res.setHeader("Cache-Control", cacheControl);
    res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    fs.createReadStream(targetFile).pipe(res);
  });

  server.requestTimeout = 10_000;
  server.headersTimeout = 5_000;
  server.keepAliveTimeout = 5_000;

  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = createDevOpsServer();
  server.listen(PORT, "0.0.0.0", () => {
    console.log(`DevOps Cloud Run Showcase listening on http://0.0.0.0:${PORT}`);
  });
}
