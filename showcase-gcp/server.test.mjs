import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDevOpsServer } from "./server.mjs";

function startServer(overrides = {}) {
  const distDir = fs.mkdtempSync(path.join(os.tmpdir(), "devops-showcase-test-"));
  fs.mkdirSync(path.join(distDir, "assets"), { recursive: true });
  fs.writeFileSync(path.join(distDir, "index.html"), "<!doctype html><title>TTT</title>");
  fs.writeFileSync(path.join(distDir, "assets", "app.js"), "console.log(1);");

  const server = createDevOpsServer(distDir, { rateLimitMax: 200, globalRateLimitMax: 500, ...overrides });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((res) => {
            server.close(() => {
              fs.rmSync(distDir, { recursive: true, force: true });
              res();
            });
          }),
      });
    });
  });
}

test("DevOps server serves health, build-info, static assets, and security headers", async () => {
  const ctx = await startServer();
  try {
    const h = await fetch(`${ctx.baseUrl}/health`, {
      headers: { Origin: "https://allen5288.github.io" },
    });
    assert.equal(h.status, 200);
    assert.equal(h.headers.get("access-control-allow-origin"), "https://allen5288.github.io");
    assert.equal(h.headers.get("x-content-type-options"), "nosniff");
    assert.equal(h.headers.get("x-frame-options"), "DENY");
    assert.match(h.headers.get("content-security-policy") || "", /default-src 'self'/);
    assert.equal(h.headers.get("cache-control"), "no-store");

    const untrusted = await fetch(`${ctx.baseUrl}/health`, {
      headers: { Origin: "https://evil.example" },
    });
    assert.equal(untrusted.status, 200);
    assert.equal(untrusted.headers.get("access-control-allow-origin"), null);

    const info = await fetch(`${ctx.baseUrl}/api/build-info`);
    assert.equal(info.status, 200);
    assert.equal((await info.json()).service, "devops-apps-showcase");

    const asset = await fetch(`${ctx.baseUrl}/assets/app.js`);
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get("cache-control"), "public, max-age=3600");
  } finally {
    await ctx.close();
  }
});

test("DevOps server rejects non-read methods with 405 and blocks path traversal", async () => {
  const ctx = await startServer();
  try {
    const postRes = await fetch(`${ctx.baseUrl}/api/build-info`, { method: "POST" });
    assert.equal(postRes.status, 405);
    assert.equal(postRes.headers.get("allow"), "GET, HEAD, OPTIONS");

    const travRes = await fetch(`${ctx.baseUrl}/..%2Fetc%2Fpasswd`);
    assert.equal(travRes.status, 403);
  } finally {
    await ctx.close();
  }
});

test("DevOps server enforces rightmost-XFF rate limits while exempting /health", async () => {
  const ctx = await startServer({ rateLimitMax: 2, globalRateLimitMax: 20 });
  try {
    for (let i = 0; i < 4; i += 1) {
      const h = await fetch(`${ctx.baseUrl}/health`, {
        headers: { "X-Forwarded-For": `1.1.1.${i}, 203.0.113.42` },
      });
      assert.equal(h.status, 200);
    }

    for (let i = 0; i < 2; i += 1) {
      const ok = await fetch(`${ctx.baseUrl}/api/build-info`, {
        headers: { "X-Forwarded-For": `1.1.1.${i}, 203.0.113.42` },
      });
      assert.equal(ok.status, 200);
    }

    const blocked = await fetch(`${ctx.baseUrl}/api/build-info`, {
      headers: { "X-Forwarded-For": "9.9.9.9, 203.0.113.42" },
    });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get("retry-after"), "60");
  } finally {
    await ctx.close();
  }
});
