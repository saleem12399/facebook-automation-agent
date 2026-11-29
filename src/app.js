// Express app: health + admin API + dashboard.
// No secrets are ever logged or returned. /health only reports booleans.
// Mode is approval-first, always — there is no full-auto switch in this MVP.

const express = require("express");
const path = require("path");
const config = require("./config");
const store = require("./store");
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
    counts: store.counts(),
  });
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

module.exports = app;
