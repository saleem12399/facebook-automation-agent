// Express app: health + admin API + dashboard.
// No secrets are ever logged or returned. /health only reports booleans.
// Mode is full-auto on the owner's own Page (Entertaiment Hub) since
// 28 Nov 2026 — the kill switch (settings.autoPaused) stops auto-posting;
// client Pages later stay approval-first by default.

const express = require("express");
const multer = require("multer");
const path = require("path");
const config = require("./config");
const store = require("./store");
const pushStore = require("./pushStore");
const adminRouter = require("./routes-admin");
const webhookRouter = require("./routes-webhook");

const app = express();

// JSON body limit raised for the photo upload (dashboard sends the photo
// as a base64 data URL in JSON — a phone photo is 2–5 MB, ~33% bigger as
// base64). The upload route itself caps the decoded file at 8 MB.
app.use(express.json({ limit: "12mb" }));

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    service: "facebook-automation-agent",
    version: "0.1.0",
    time: new Date().toISOString(),
    mode: store.settings.mode === "auto" ? "full-auto" : "approval-first",
    autoPaused: store.settings.autoPaused,
    agentEnabled: store.settings.agentEnabled,
    page: "Entertaiment Hub",
    configured: {
      facebook: config.isConfigured.facebook(),
      pageToken: config.isConfigured.pageToken(),
      pageId: config.isConfigured.pageId(),
      gemini: config.isConfigured.gemini(),
      admin: config.isConfigured.admin(),
      webhook: config.isConfigured.webhook(),
    },
    push: {
      vapid: config.isConfigured.pushVapid(),
      // QA P2-9: `store` means the store was REACHABLE (cheap PING, cached
      // 60s, never blocks this response — see pushStore.storeReachable),
      // not just "env vars present". Before the first ping lands after a
      // cold start it provisionally reports vars-present.
      store: pushStore.storeReachable(),
    },
    counts: store.counts(),
  });
});

// Public VAPID key — the public key is public by design, and the client
// needs it before/around login to subscribe. Mounted BEFORE the admin
// router so the admin token never gates it. NEVER returns the private key.
app.get("/api/push/vapid-key", (req, res) => {
  if (!config.vapidPublicKey) {
    return res.status(503).json({ ok: false, error: "push_not_configured", category: "platform", provider: "system", detail: "Push abhi set nahi hai — server par VAPID keys lagao.", retryAfterSeconds: null, retryable: false, rateLimited: false });
  }
  res.json({ ok: true, vapidPublicKey: config.vapidPublicKey });
});

// Meta webhook (public — Meta calls it without the admin token).
// Mounted BEFORE /api so the admin auth never gates it.
app.use("/webhook", webhookRouter);

app.use("/api", adminRouter);

// Dashboard (served from public/; on Vercel the file is also served directly).
app.use(express.static(path.join(__dirname, "..", "public")));
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "..", "public", "index.html"));
});

// Error-handling middleware (PagePilot, 30 Nov 2026): without this, a
// multer rejection (e.g. a non-video file sent to /api/upload/video)
// became Express's default HTML 500. Every error now returns the same
// normalised JSON envelope as the routes: {ok:false, error, category,
// provider, detail, retryAfterSeconds, retryable, rateLimited}.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const envelope = (error, category, detail, status) =>
    res.status(status).json({
      ok: false,
      error,
      category,
      provider: "system",
      detail: detail || error,
      retryAfterSeconds: null,
      retryable: false,
      rateLimited: false,
    });
  if (err && err.type === "entity.parse.failed") {
    return envelope("bad_json", "validation", "Request body is not valid JSON.", 400);
  }
  if (err && err.code === "LIMIT_FILE_SIZE") {
    return envelope("file_too_large", "validation", "File is too large for this upload (video max 50 MB).", 400);
  }
  if (err && err.code === "LIMIT_UNEXPECTED_FILE") {
    return envelope("bad_upload", "validation", "Unexpected upload field — send the file as 'video'.", 400);
  }
  if (err && err.message === "not_a_video") {
    return envelope("not_a_video", "validation", "Only video files can be uploaded here — choose a video, not a photo or document.", 400);
  }
  if (err && err instanceof multer.MulterError) {
    return envelope("upload_error", "validation", err.message || "Upload failed.", 400);
  }
  // eslint-disable-next-line no-console
  console.error("Unhandled error:", err && err.message ? err.message : err);
  return envelope("server_error", "server", "Something went wrong on the server.", 500);
});

module.exports = app;
