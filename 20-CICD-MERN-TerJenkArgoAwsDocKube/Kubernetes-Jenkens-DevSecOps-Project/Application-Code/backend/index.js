const tasks = require("./routes/tasks");
const connection = require("./db");
const cors = require("cors");
const express = require("express");
const app = express();
const mongoose = require('mongoose');

connection();

app.disable("x-powered-by");
app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
});
// Small body limit; oversized payloads are rejected with 413
app.use(express.json({ limit: "10kb" }));
// Restrict CORS to an explicit allow-list (comma separated); defaults to same-origin only
const allowedOrigins = (process.env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
app.use(cors({ origin: allowedOrigins.length ? allowedOrigins : false }));
// Basic per-IP rate limit for the API (no extra dependency)
const hits = new Map();
const WINDOW_MS = 60 * 1000;
const MAX_HITS = Number(process.env.RATE_LIMIT_MAX || 120);
app.use("/api", (req, res, next) => {
    const now = Date.now();
    const entry = hits.get(req.ip);
    if (!entry || now - entry.start > WINDOW_MS) {
        hits.set(req.ip, { start: now, count: 1 });
        return next();
    }
    entry.count += 1;
    if (entry.count > MAX_HITS) {
        res.setHeader("Retry-After", "60");
        return res.status(429).json({ error: "Too many requests" });
    }
    next();
});
setInterval(() => {
    const now = Date.now();
    for (const [ip, e] of hits) if (now - e.start > WINDOW_MS) hits.delete(ip);
}, WINDOW_MS).unref();

// Health check endpoints

// Basic health check to see if the server is running
app.get('/healthz', (req, res) => {
    res.status(200).send('Healthy');
});

let lastReadyState = null;  
// Readiness check to see if the server is ready to serve requests
app.get('/ready', (req, res) => {
    // Here you can add logic to check database connection or other dependencies
    const isDbConnected = mongoose.connection.readyState === 1;
    if (isDbConnected !== lastReadyState) {
        console.log(`Database readyState: ${mongoose.connection.readyState}`);
        lastReadyState = isDbConnected;
    }
    
    if (isDbConnected) {
        res.status(200).send('Ready');
    } else {
        res.status(503).send('Not Ready');
    }
});

// Startup check to ensure the server has started correctly
app.get('/started', (req, res) => {
    // Assuming the server has started correctly if this endpoint is reachable
    res.status(200).send('Started');
});

app.use("/api/tasks", tasks);

// Malformed JSON / oversized bodies
app.use((err, req, res, next) => {
    if (err && err.type === "entity.too.large") return res.status(413).json({ error: "Payload too large" });
    if (err && err.type === "entity.parse.failed") return res.status(400).json({ error: "Invalid JSON" });
    console.error(err);
    res.status(500).json({ error: "Internal server error" });
});

const port = process.env.PORT || 3500;
app.listen(port, () => console.log(`Listening on port ${port}...`));
