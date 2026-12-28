import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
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

function isAllowedOrigin(origin) {
  if (!origin) return false;
  const allowed = (process.env.ALLOWED_ORIGINS || "https://allen5288.github.io")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (allowed.includes(origin)) return true;

  // Parse origin strictly so prefixes like http://localhost.evil.com cannot match.
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  } catch {
    return false;
  }
}

function applyCors(req, res) {
  const origin = req.headers.origin || "";
  if (isAllowedOrigin(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.setHeader("Access-Control-Max-Age", "3600");
  res.setHeader("Vary", "Origin");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'",
  );
}

function sendJson(res, status, payload, headOnly = false) {
  res.setHeader("Cache-Control", "no-store");
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(headOnly ? undefined : JSON.stringify(payload));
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

  async function handleRequest(req, res) {
    applyCors(req, res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.setHeader("Allow", "GET, HEAD, OPTIONS");
      sendJson(res, 405, { error: "Method Not Allowed — read-only showcase" });
      return;
    }

    const headOnly = req.method === "HEAD";
    let url;
    try {
      // Use a fixed base so attacker-controlled Host headers cannot steer URL parsing.
      url = new URL(req.url || "/", "http://localhost");
    } catch {
      sendJson(res, 400, { error: "Malformed request URL" }, headOnly);
      return;
    }

    if (url.pathname === "/health") {
      sendJson(res, 200, { status: "ok", service: "devops-apps-showcase" }, headOnly);
      return;
    }

    if (!checkRateLimit(getClientIp(req))) {
      res.setHeader("Retry-After", "60");
      sendJson(res, 429, { error: "Too many requests — try again shortly" }, headOnly);
      return;
    }

    if (url.pathname === "/api/build-info") {
      sendJson(
        res,
        200,
        {
          service: process.env.K_SERVICE || "devops-apps-showcase",
          revision: process.env.K_REVISION || "local",
          region: process.env.GCP_REGION || (process.env.K_SERVICE ? "us-central1" : "local"),
          gitSha: process.env.GIT_SHA || "dev",
          builtAt: process.env.BUILT_AT || new Date().toISOString(),
          imageStrategy: "multi-stage-node22-alpine-nonroot",
          trivyGate: "HIGH,CRITICAL (--ignore-unfixed)",
          sbomFormat: "CycloneDX-JSON",
          arch: process.arch,
          nodeVersion: process.version,
        },
        headOnly,
      );
      return;
    }

    // Serve built Tic-Tac-Toe React SPA from distDir with strict traversal guard.
    let decodedPath;
    try {
      decodedPath = decodeURIComponent(url.pathname);
    } catch {
      sendJson(res, 400, { error: "Malformed request path" }, headOnly);
      return;
    }
    if (decodedPath.includes("\0") || decodedPath.includes("..")) {
      sendJson(res, 403, { error: "Forbidden" }, headOnly);
      return;
    }

    const relPath = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
    const safeTarget = path.resolve(rootResolved, relPath);
    if (safeTarget !== rootResolved && !safeTarget.startsWith(rootResolved + path.sep)) {
      sendJson(res, 403, { error: "Forbidden" }, headOnly);
      return;
    }

    let targetFile = safeTarget;
    let isAsset = decodedPath.startsWith("/assets/");
    let stat = null;
    try {
      stat = await fsp.stat(targetFile);
      if (stat.isDirectory()) stat = null;
    } catch {
      stat = null;
    }

    if (!stat) {
      if (isAsset) {
        sendJson(res, 404, { error: "Asset not found" }, headOnly);
        return;
      }
      targetFile = path.join(rootResolved, "index.html");
      try {
        stat = await fsp.stat(targetFile);
        if (!stat.isFile()) stat = null;
      } catch {
        stat = null;
      }
    }

    if (!stat) {
      sendJson(res, 404, { error: "dist/index.html not built yet" }, headOnly);
      return;
    }

    const ext = path.extname(targetFile);
    const cacheControl = isAsset ? "public, max-age=3600, immutable" : "no-store";
    res.setHeader("Cache-Control", cacheControl);
    res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
    if (headOnly) {
      res.end();
      return;
    }

    const stream = fs.createReadStream(targetFile);
    stream.on("error", () => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "Failed to read file" });
      } else {
        res.destroy();
      }
    });
    stream.pipe(res);
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch(() => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "Internal server error" });
      } else {
        res.destroy();
      }
    });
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

  const shutdown = (signal) => {
    console.log(`Received ${signal}, closing server gracefully...`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}
