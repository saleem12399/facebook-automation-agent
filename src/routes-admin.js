// Admin API routes (dashboard backend) — Phases 2–5 + full-auto + topics
// + trending (web search) + Page status + titles/descriptions + comment
// auto-reply. All routes except /health need the admin token (x-admin-token
// header or ?token=). The token lives in Vercel env only. Nothing here ever
// returns a key or token value.
//
// MODE (owner decision, 28 Nov 2026 ~17:21 PKT): the OWNER'S Page
// (Entertaiment Hub) runs FULL-AUTO — the agent posts by itself from the
// auto queue (POST /api/auto/run, also fired by the daily cron) and replies
// to comments by itself (POST /api/comments/scan). Client Pages later stay
// approval-first by default. The mode lives in store.settings.mode ('auto'
// | 'approval') with a kill switch (settings.autoPaused). The approval
// queue is kept in both modes: in auto mode it is the visible record of
// what was posted; in approval mode it is the gate. Every publish/edit/
// delete/auto-reply is written to the audit log.
//
// TITLES + DESCRIPTIONS (owner confirmation, 28 Nov ~17:24 PKT): every
// draft/auto item carries a Gemini-written TITLE + DESCRIPTION. Text/photo
// posts publish "title\n\ndescription" as the message; video posts use the
// native title + description fields. Editing an app-created post re-writes
// its message from the new title + description.
//
// TRENDING (owner confirmation, 28 Nov ~17:24 PKT): GET /api/trends merges
// (a) the Page's own data (top posts + comment questions, source labelled
// "your Page data") and (b) WEB SEARCH trends in the Page's niche (source
// labelled "web trend"). Meta has no trending-topics API — web trends are
// never presented as Meta data.
//
// PAGE STATUS (owner confirmation, 28 Nov ~17:24 PKT): GET /api/status is
// the live "Page under its control" view — latest posts, recent comments,
// insights, and a plain "what is performing / what is not" summary built
// only from real data.

const express = require("express");
const multer = require("multer");
const config = require("./config");
const store = require("./store");
const graph = require("./graph");
const { generateCaption, generateTopics, generateTitleDescription, generateCommentReply, generateChatAction, generateChatAnswerStream } = require("./gemini");
const { getWebTrends } = require("./trends");
const { listUnanswered, replyToComment } = require("./commentReply");
const push = require("./push");
const pushStore = require("./pushStore");

// Compose the published text of a text/photo post from its title and
// description. Facebook text/photo posts have no separate title field, so
// the title is the first line of the message. Video posts use the native
// title + description fields instead (see graph.publishVideo).
function composePostText(title, description) {
  const t = String(title || "").trim();
  const d = String(description || "").trim();
  if (t && d) return `${t}\n\n${d}`;
  return t || d;
}

const router = express.Router();

// --- Normalised error shape (PagePilot contract, 30 Nov 2026) ---
// EVERY route returns failures as:
// {ok:false, error:"<stable-code>", category:"quota|auth|validation|
//  network|timeout|platform|server", provider:"gemini|facebook|system",
//  detail:"<human-readable>", retryAfterSeconds:<number|null>,
//  retryable:true|false, rateLimited:true|false}
// Quota (error "quota_exceeded", retryable true) NEVER auto-retries — the
// dashboard offers a manual Retry button and respects Retry-After.
// A real 429 also records store.lastQuotaHit (never fabricated).

function sendErr(res, status, fields, extra) {
  const body = {
    ok: false,
    error: fields.error || "server_error",
    category: fields.category || "server",
    provider: fields.provider || "system",
    detail: fields.detail || fields.error || "Request failed.",
    retryAfterSeconds: fields.retryAfterSeconds ?? null,
    retryable: !!fields.retryable,
    rateLimited: !!fields.rateLimited,
  };
  return res.status(status).json({ ...body, ...(extra || {}) });
}

// Map a graph.js failure ({ok:false, error:{code,message},
// rateLimited, retryAfterSeconds, timeout}) onto the envelope.
function normalizeGraph(r) {
  const err = (r && r.error) || {};
  const code = String(err.code || "graph_error");
  const detail = err.message || `Graph API error (${code})`;
  const retryAfterSeconds = (r && r.retryAfterSeconds != null) ? r.retryAfterSeconds : null;
  const rateLimited = !!(r && (r.rateLimited || r.status === 429));
  if (rateLimited || ["32", "80001", "4", "17"].includes(code)) {
    store.setLastQuotaHit("facebook", retryAfterSeconds);
    // Phone push (fire-and-forget, 30-min dedupe in push.js): the owner
    // needs to know the Facebook limit hit, even with the dashboard closed.
    void push.notifyQuota("facebook", retryAfterSeconds).catch(() => {});
    return { error: "quota_exceeded", category: "quota", provider: "facebook", detail: `Facebook rate limit hit${retryAfterSeconds ? ` — retry after ${retryAfterSeconds}s` : " — retry later"}. (${detail})`, retryAfterSeconds, retryable: true, rateLimited: true };
  }
  if ((r && r.timeout) || code === "timeout") {
    return { error: "timeout", category: "timeout", provider: "facebook", detail: "Graph API request timed out after 25s.", retryAfterSeconds: null, retryable: true, rateLimited: false };
  }
  if (code === "network_error") {
    return { error: "network_error", category: "network", provider: "facebook", detail, retryAfterSeconds: null, retryable: true, rateLimited: false };
  }
  if (code === "190") {
    return { error: "invalid_token", category: "auth", provider: "facebook", detail, retryAfterSeconds: null, retryable: false, rateLimited: false };
  }
  if (code === "10" || code === "200" || code === "283") {
    return { error: "permission_denied", category: "auth", provider: "facebook", detail, retryAfterSeconds: null, retryable: false, rateLimited: false };
  }
  if (code === "page_token_missing" || code === "page_not_configured") {
    return { error: code, category: "platform", provider: "facebook", detail, retryAfterSeconds: null, retryable: false, rateLimited: false };
  }
  if (code === "100" || code === "197" || code === "506") {
    return { error: code, category: "validation", provider: "facebook", detail, retryAfterSeconds: null, retryable: false, rateLimited: false };
  }
  return { error: code, category: "platform", provider: "facebook", detail, retryAfterSeconds, retryable: false, rateLimited: false };
}

// Map a gemini.js failure ({ok:false, reason, retryAfterSeconds,
// rateLimited}) — or a bare reason string — onto the envelope.
function normalizeGemini(r) {
  const reason = typeof r === "string" ? r : (r && r.reason) || "gemini_error";
  const retryAfterSeconds = (r && typeof r === "object" && r.retryAfterSeconds != null) ? r.retryAfterSeconds : null;
  const rateLimited = !!(r && typeof r === "object" && (r.rateLimited || /gemini_http_429/.test(reason)));
  if (reason === "timeout") {
    return { error: "timeout", category: "timeout", provider: "gemini", detail: "Gemini request timed out after 25s.", retryAfterSeconds: null, retryable: true, rateLimited: false };
  }
  if (/gemini_http_429/.test(reason)) {
    store.setLastQuotaHit("gemini", retryAfterSeconds);
    // Phone push (fire-and-forget, 30-min dedupe in push.js).
    void push.notifyQuota("gemini", retryAfterSeconds).catch(() => {});
    return { error: "quota_exceeded", category: "quota", provider: "gemini", detail: `Gemini quota hit${retryAfterSeconds ? ` — retry after ${retryAfterSeconds}s` : " — retry later"}. (${reason})`, retryAfterSeconds, retryable: true, rateLimited: true };
  }
  if (reason === "gemini_not_configured") {
    return { error: reason, category: "platform", provider: "gemini", detail: "Gemini API key is not configured in Vercel env vars yet.", retryAfterSeconds: null, retryable: false, rateLimited: false };
  }
  if (reason === "empty_brief") {
    return { error: reason, category: "validation", provider: "gemini", detail: "Brief is empty.", retryAfterSeconds: null, retryable: false, rateLimited: false };
  }
  if (reason === "gemini_empty") {
    return { error: reason, category: "server", provider: "gemini", detail: "Gemini returned an empty reply.", retryAfterSeconds: null, retryable: true, rateLimited: false };
  }
  if (reason === "gemini_stream_unavailable") {
    return { error: reason, category: "server", provider: "gemini", detail: "Gemini streaming is unavailable for this request — the full reply was sent instead.", retryAfterSeconds: null, retryable: true, rateLimited: false };
  }
  const m = reason.match(/^gemini_http_(\d+)/);
  if (m) {
    const status = parseInt(m[1], 10);
    if (status === 401 || status === 403) {
      return { error: "unauthorized", category: "auth", provider: "gemini", detail: reason, retryAfterSeconds: null, retryable: false, rateLimited: false };
    }
    if (status === 400) {
      return { error: reason, category: "validation", provider: "gemini", detail: reason, retryAfterSeconds: null, retryable: false, rateLimited: false };
    }
    if (status >= 500) {
      return { error: reason, category: "server", provider: "gemini", detail: reason, retryAfterSeconds: null, retryable: true, rateLimited: false };
    }
    return { error: reason, category: "server", provider: "gemini", detail: reason, retryAfterSeconds: null, retryable: false, rateLimited: false };
  }
  if (/network|fetch failed|ECONN/i.test(reason)) {
    return { error: "network_error", category: "network", provider: "gemini", detail: reason, retryAfterSeconds: null, retryable: true, rateLimited: false };
  }
  return { error: reason, category: "server", provider: "gemini", detail: reason, retryAfterSeconds: null, retryable: false, rateLimited: false };
}

function failGraph(res, r, status, extra) {
  return sendErr(res, status || 503, normalizeGraph(r), extra);
}

function failGemini(res, r, status, extra) {
  return sendErr(res, status || 503, normalizeGemini(r), extra);
}

// generateAutoItems() returns {ok:false, error, detail} where error is
// either a Gemini reason string or a Graph error code — route it by shape.
function failMixed(res, r, status, extra) {
  const code = String((r && r.error) || "");
  if (code.startsWith("gemini") || code === "timeout") {
    return failGemini(res, { reason: code, retryAfterSeconds: r && r.retryAfterSeconds, rateLimited: r && r.rateLimited }, status, extra);
  }
  return failGraph(res, { error: { code, message: (r && r.detail) || code } }, status, extra);
}

// Uniform envelope safety net: every JSON response from this router
// carries rateLimited + rateUsage on success, and the full error shape
// on failure, even if one route forgets a field. Registered BEFORE
// requireAdmin so auth failures are shaped too. (SSE /api/chat/stream
// writes its own events and never goes through res.json.)
router.use((req, res, next) => {
  const origJson = res.json.bind(res);
  res.json = (body) => {
    if (body && typeof body === "object" && !Array.isArray(body)) {
      if (body.ok === false) {
        if (!body.category) body.category = "server";
        if (!body.provider) body.provider = "system";
        if (!body.detail) body.detail = body.error || "Request failed.";
        if (body.retryAfterSeconds === undefined) body.retryAfterSeconds = null;
        if (body.retryable === undefined) body.retryable = false;
        if (body.rateLimited === undefined) body.rateLimited = false;
      } else if (body.ok === true) {
        if (body.rateLimited === undefined) body.rateLimited = false;
        if (body.rateUsage === undefined) body.rateUsage = graph.getLastRateUsage();
      }
    }
    return origJson(body);
  };
  next();
});

function requireAdmin(req, res, next) {
  if (!config.adminToken) {
    return sendErr(res, 503, { error: "admin_not_configured", category: "platform", provider: "system", detail: "Admin token is not configured in Vercel env vars yet." });
  }
  const token = req.headers["x-admin-token"] || req.query.token || "";
  if (token.length !== config.adminToken.length || token !== config.adminToken) {
    return sendErr(res, 401, { error: "unauthorized", category: "auth", provider: "system", detail: "Admin token is missing or wrong." });
  }
  next();
}

router.use(requireAdmin);

// --- Phase 2: Page + token health (T16 drill lives here) ---

router.get("/page", async (req, res) => {
  const r = await graph.checkToken();
  if (!r.ok) return failGraph(res, r);
  res.json({ ok: true, page: r.page, rateUsage: r.rateUsage || null });
});

// --- Phase 3: Read + Analyze ---

router.get("/posts", async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit || "25", 10) || 25, 50);
  const r = await graph.listPosts(limit);
  if (!r.ok) return failGraph(res, r);
  // The posts list carries no like/comment counts (Meta rejects the
  // summary fields on this token, so they are always 0) — read them from
  // per-post insights + the comments edge, the same way /api/status does.
  // First 10 posts get real reactions; first 5 get real comment counts;
  // shares are real for all (they ride on the post itself).
  // (Lab test 29 Nov 2026: the list showed 👍0 💬0 for every post.)
  const list = r.posts || [];
  const insights = await graph.getInsights(list.slice(0, 10).map((p) => p.id));
  const commentLists = await Promise.all(list.slice(0, 5).map((p) => graph.listComments(p.id, 5)));
  const commentsByPost = {};
  commentLists.forEach((c, i) => { commentsByPost[list[i].id] = c.ok ? (c.comments || []).length : 0; });
  const posts = list.map((p) => {
    const b = (insights.byPost && insights.byPost[p.id]) || { reactions: 0, views: 0, clicks: 0, videoViews: 0 };
    return {
      ...p,
      engagement: {
        likes: b.reactions,
        comments: commentsByPost[p.id] || 0,
        shares: p.shares?.count || 0,
        views: b.views,
        clicks: b.clicks,
      },
      isAgentPost: store.isAgentPost(p.id),
    };
  });
  res.json({ ok: true, posts, rateUsage: r.rateUsage || null });
});

router.get("/posts/scheduled", async (req, res) => {
  const r = await graph.listScheduledPosts(25);
  if (!r.ok) return failGraph(res, r);
  res.json({ ok: true, posts: r.posts || [] });
});

// Analyze: engagement summary from live posts + REAL Page insights.
// Entertaiment Hub has ~17,000 followers, so insights are real — the
// response carries the numbers Meta returned, and an explicit note when
// Meta returned nothing (never invented numbers).
router.get("/insights", async (req, res) => {
  // Same window and same numbers as /api/status (latest 10 posts,
  // reactions from per-post insights, comments seen on the latest 5,
  // shares from the post itself) — the old 50-post ranking read
  // likes/comments from the posts list, where they are always 0, so
  // Analyze disagreed with Page status. (Lab test 29 Nov 2026.)
  const postsR = await graph.listPosts(10);
  if (!postsR.ok) return failGraph(res, postsR);
  const list = postsR.posts || [];
  const insights = await graph.getInsights(list.slice(0, 10).map((p) => p.id));
  const commentLists = await Promise.all(list.slice(0, 5).map((p) => graph.listComments(p.id, 5)));
  const commentsByPost = {};
  commentLists.forEach((c, i) => { commentsByPost[list[i].id] = c.ok ? (c.comments || []).length : 0; });
  let totalLikes = 0, totalComments = 0, totalShares = 0;
  const ranked = list.map((p) => {
    const b = (insights.byPost && insights.byPost[p.id]) || { reactions: 0, views: 0, clicks: 0, videoViews: 0 };
    const likes = b.reactions;
    const comments = commentsByPost[p.id] || 0;
    const shares = p.shares?.count || 0;
    totalLikes += likes; totalComments += comments; totalShares += shares;
    return { id: p.id, message: p.message || "", created_time: p.created_time, permalink_url: p.permalink_url || "", likes, comments, shares, engagement: likes + comments + shares };
  }).sort((a, b) => b.engagement - a.engagement);
  const insightsR = await graph.getPageInsights();
  res.json({
    ok: true,
    scope: "Latest 10 posts — same window as Page status (reactions from insights, comments seen on the latest 5).",
    totals: { posts: list.length, likes: totalLikes, comments: totalComments, shares: totalShares, engagement: totalLikes + totalComments + totalShares },
    topPosts: ranked.slice(0, 5),
    insights: insightsR.ok ? insightsR.data : null,
    insightsNote: insightsR.ok ? insightsR.note : (insightsR.note || "Insights unavailable."),
    insightsError: insightsR.ok ? null : insightsR.error,
    rateUsage: graph.getLastRateUsage(),
  });
});

router.get("/posts/:id/insights", async (req, res) => {
  const r = await graph.getPostInsights(req.params.id);
  if (!r.ok) return failGraph(res, r);
  res.json({ ok: true, postId: req.params.id, insights: r.data });
});

// --- Phase 4: Drafts (approval queue) + Gemini captions ---

function validateScheduleTime(iso) {
  if (!iso) return { ok: true, value: null };
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return { ok: false, error: "bad_schedule_time", detail: "Schedule time is not a valid date." };
  const now = Date.now();
  const min = now + config.scheduleMinMinutes * 60 * 1000;
  const max = now + config.scheduleMaxDays * 24 * 60 * 60 * 1000;
  if (t.getTime() < min) return { ok: false, error: "schedule_too_soon", detail: `Schedule at least ${config.scheduleMinMinutes} minutes ahead.` };
  if (t.getTime() > max) return { ok: false, error: "schedule_too_far", detail: `Schedule at most ${config.scheduleMaxDays} days ahead (Meta window: 10 min – 29 days).` };
  return { ok: true, value: t.toISOString() };
}

router.post("/captions", async (req, res) => {
  const brief = (req.body && req.body.brief) || "";
  const r = await generateCaption(brief);
  if (!r.ok) return failGemini(res, r);
  res.json({ ok: true, caption: r.text, model: r.model });
});

// Title + description for a post (owner confirmation 28 Nov ~17:24 PKT):
// Gemini writes both; the dashboard fills the compose form with them, and
// the agent publishes WITH them (and can edit them back in later).
router.post("/titles", async (req, res) => {
  const brief = (req.body && req.body.brief) || "";
  const r = await generateTitleDescription(brief);
  if (!r.ok) return failGemini(res, r);
  res.json({ ok: true, title: r.title, description: r.description, model: r.model });
});

router.post("/drafts", (req, res) => {
  const body = req.body || {};
  const title = String(body.title || "").trim();
  const description = String(body.description || "").trim();
  // The published message is the composed title + description; a raw
  // message is still accepted for backwards compatibility.
  const message = String(body.message || "").trim() || composePostText(title, description);
  const photoUrl = String(body.photoUrl || "").trim();
  if (!message) return sendErr(res, 400, { error: "empty_message", category: "validation", provider: "system", detail: "Write a title + description (or the post text) first." });
  if (photoUrl && !/^https?:\/\//i.test(photoUrl)) return sendErr(res, 400, { error: "bad_photo_url", category: "validation", provider: "system", detail: "Photo URL must start with http:// or https://." });
  const sched = validateScheduleTime(body.scheduledTime || null);
  if (!sched.ok) return sendErr(res, 400, { error: sched.error, category: "validation", provider: "system", detail: sched.detail });
  const draft = store.addDraft({ message, title, description, photoUrl, scheduledTime: sched.value, source: body.source || "manual", brief: body.brief || "" });
  store.addAudit({ action: "draft_created", draftId: draft.id, detail: draft.type === "photo" ? "Photo draft" : "Text draft" + (sched.value ? ` (scheduled ${sched.value})` : ""), result: "pending" });
  res.json({ ok: true, draft });
});

// Photo upload from the owner's phone (29 Nov 2026 — Saleem: "post ke liye
// video/image dun to uska option hoga upload media ka"). The dashboard
// sends the photo as a base64 data URL in JSON (no extra dependency);
// the server decodes it and forwards the bytes to Meta /{page-id}/photos
// as multipart `source`. Publishes NOW (no schedule yet). Returns the live
// post link. Max 8 MB decoded, images only.
router.post("/upload/photo", async (req, res) => {
  const body = req.body || {};
  const title = String(body.title || "").trim();
  const description = String(body.description || "").trim();
  const message = String(body.message || "").trim() || composePostText(title, description);
  if (!message) return sendErr(res, 400, { error: "empty_message", category: "validation", provider: "system", detail: "Write a title + description first." });
  const imageData = String(body.imageData || "").trim();
  if (!imageData) return sendErr(res, 400, { error: "empty_image", category: "validation", provider: "system", detail: "Choose a photo first." });
  const match = imageData.match(/^data:(image\/(?:jpe?g|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return sendErr(res, 400, { error: "bad_image", category: "validation", provider: "system", detail: "Photo must be a JPEG, PNG, WebP or GIF image." });
  const mimeType = match[1].replace("image/jpg", "image/jpeg");
  const buffer = Buffer.from(match[2], "base64");
  if (buffer.length > 8 * 1024 * 1024) return sendErr(res, 400, { error: "image_too_large", category: "validation", provider: "system", detail: "Photo must be under 8 MB." });
  const filename = (String(body.filename || "photo.jpg").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "photo.jpg");
  const r = await graph.publishPhotoFile(buffer, mimeType, filename, message);
  if (!r.ok) {
    store.addAudit({ action: "upload_failed", detail: r.error.message, result: `failed (${r.error.code})` });
    void push.notifyEvent("publish_failed", { detail: r.error.message }).catch(() => {});
    return failGraph(res, r);
  }
  const postId = r.data.id || null;
  const permalink = postId ? `https://www.facebook.com/${postId}` : "";
  store.recordAgentPost({ postId, draftId: null, permalinkUrl: permalink });
  store.addAudit({ action: "photo_uploaded", postId, detail: `Photo uploaded from phone (${filename}) and published.`, result: "published" });
  void push.notifyEvent("photo_uploaded", { title }).catch(() => {});
  res.json({ ok: true, postId, permalink });
});

// Video upload from the owner's phone (29 Nov 2026). The dashboard sends
// the file as multipart/form-data (multer, memory storage — no disk writes,
// serverless-safe); the server forwards the bytes to Meta /{page-id}/videos
// as multipart `source`. Publishes NOW as a regular Page video post
// (Reels stay URL-based — a Reel file upload needs Meta's resumable flow).
// Max 50 MB, video files only.
const videoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/^video\//.test(file.mimetype || "")) cb(null, true);
    else cb(new Error("not_a_video"));
  },
});
router.post("/upload/video", videoUpload.single("video"), async (req, res) => {
  const body = req.body || {};
  const title = String(body.title || "").trim();
  const description = String(body.description || "").trim();
  if (!title && !description) return sendErr(res, 400, { error: "empty_message", category: "validation", provider: "system", detail: "Write a title + description first." });
  if (!req.file || !req.file.buffer || !req.file.buffer.length) return sendErr(res, 400, { error: "empty_video", category: "validation", provider: "system", detail: "Choose a video first." });
  const filename = (String(req.file.originalname || "video.mp4").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "video.mp4");
  const r = await graph.publishVideoFile(req.file.buffer, req.file.mimetype || "video/mp4", filename, title, description);
  if (!r.ok) {
    store.addAudit({ action: "upload_failed", detail: r.error.message, result: `failed (${r.error.code})` });
    void push.notifyEvent("publish_failed", { detail: r.error.message }).catch(() => {});
    return failGraph(res, r);
  }
  const videoId = r.data.id || null;
  const permalink = videoId ? `https://www.facebook.com/${videoId}` : "";
  store.recordAgentPost({ postId: videoId, draftId: null, permalinkUrl: permalink });
  store.addAudit({ action: "video_uploaded", postId: videoId, detail: `Video uploaded from phone (${filename}) and published.`, result: "published" });
  void push.notifyEvent("video_uploaded", { title }).catch(() => {});
  res.json({ ok: true, postId: videoId, permalink });
});

router.get("/drafts", (req, res) => {
  res.json({ ok: true, drafts: store.listDrafts(50) });
});

// Approve = publish the EXACT approved text now, or schedule it on Meta.
// Idempotent (T19): only a pending draft can be approved; a second approve
// returns already_decided and publishes nothing twice.
router.post("/drafts/:id/approve", async (req, res) => {
  const draft = store.getDraft(req.params.id);
  if (!draft) return sendErr(res, 404, { error: "draft_not_found", category: "validation", provider: "system", detail: "Draft not found." });
  if (draft.status !== "pending") return res.json({ ok: true, draft, note: "already_decided" });
  if (!store.settings.agentEnabled) return sendErr(res, 503, { error: "agent_disabled", category: "platform", provider: "system", detail: "Agent is disabled." });

  const body = req.body || {};
  // "Publish now" always wins over a draft's stored schedule time.
  let scheduleAt = draft.scheduledTime || null;
  if (body.scheduleAt) {
    const sched = validateScheduleTime(body.scheduleAt);
    if (!sched.ok) return sendErr(res, 400, { error: sched.error, category: "validation", provider: "system", detail: sched.detail });
    scheduleAt = sched.value;
  }
  const action = body.action === "now" ? "now" : (body.action === "schedule" || scheduleAt ? "schedule" : "now");
  if (action === "now") scheduleAt = null;
  if (action === "schedule" && !scheduleAt) {
    return sendErr(res, 400, { error: "no_schedule_time", category: "validation", provider: "system", detail: "Pick a schedule time first." });
  }

  const r = draft.type === "photo"
    ? await graph.publishPhoto(draft.photoUrl, draft.message, action === "schedule" ? scheduleAt : null)
    : await graph.publishText(draft.message, action === "schedule" ? scheduleAt : null);

  if (!r.ok) {
    // Token not wired yet: keep the draft PENDING so it can be approved
    // after the parent sets PAGE_ACCESS_TOKEN — do not burn the draft.
    // QA P2-6: this failure still gets a push + audit, so the owner learns
    // the publish is stuck even with the dashboard closed.
    if (r.error.code === "page_token_missing" || r.error.code === "page_not_configured") {
      store.addAudit({ action: "publish_failed", draftId: draft.id, detail: r.error.message, result: "failed (page_token_missing)" });
      void push.notifyEvent("publish_failed", { detail: "Page token set nahi hai — Vercel env mein PAGE_ACCESS_TOKEN lagao, phir approve karo." }).catch(() => {});
      return sendErr(res, 503, { ...normalizeGraph(r), detail: r.error.message + " Set it in Vercel env vars, redeploy, then approve again — this draft is still pending." }, { draft });
    }
    store.setDraftStatus(draft.id, "failed", { error: `${r.error.code}: ${r.error.message}` });
    store.addAudit({ action: action === "schedule" ? "schedule_failed" : "publish_failed", draftId: draft.id, detail: r.error.message, result: `failed (${r.error.code})` });
    void push.notifyEvent("publish_failed", { detail: r.error.message }).catch(() => {});
    return failGraph(res, r, 503, { draft: store.getDraft(draft.id) });
  }
  const postId = r.data.id || null;
  const permalink = postId ? `https://www.facebook.com/${postId}` : "";
  if (action === "schedule") {
    store.setDraftStatus(draft.id, "scheduled", { postId, permalinkUrl: permalink });
    store.addAudit({ action: "scheduled", draftId: draft.id, postId, detail: `Scheduled for ${scheduleAt}`, result: "scheduled" });
    void push.notifyEvent("scheduled", { title: draft.title, when: scheduleAt }).catch(() => {});
    // QA P1-2: persist the scheduled post in the push store — this is the
    // durable source of truth check-scheduled diffs against live posts.
    void pushStore.saveScheduled(postId, draft.title, scheduleAt).catch(() => {});
  } else {
    store.setDraftStatus(draft.id, "published", { postId, permalinkUrl: permalink });
    store.recordAgentPost({ postId, draftId: draft.id, permalinkUrl: permalink });
    store.addAudit({ action: "published", draftId: draft.id, postId, detail: draft.type === "photo" ? "Photo post published" : "Text post published", result: "published" });
    void push.notifyEvent("published", { title: draft.title }).catch(() => {});
  }
  res.json({ ok: true, draft: store.getDraft(draft.id) });
});

router.post("/drafts/:id/reject", (req, res) => {
  const draft = store.getDraft(req.params.id);
  if (!draft) return sendErr(res, 404, { error: "draft_not_found", category: "validation", provider: "system", detail: "Draft not found." });
  if (draft.status !== "pending") return res.json({ ok: true, draft, note: "already_decided" });
  store.setDraftStatus(draft.id, "rejected");
  store.addAudit({ action: "rejected", draftId: draft.id, detail: "Draft rejected by admin — stays a draft, nothing posted.", result: "rejected" });
  res.json({ ok: true, draft: store.getDraft(draft.id) });
});

// --- Topics: what to post next (no fake trending data) ---
// Base topics come from the Page's OWN data: best-performing posts +
// questions the audience asks in comments. Gemini expands them. There is
// NO Meta trending-topics API — nothing here pretends to be Meta trends.

function topicFromPost(p) {
  const text = (p.message || "").replace(/\s+/g, " ").trim();
  if (!text) return null;
  const hash = (text.match(/#[\w]+/g) || [])[0];
  const label = hash || text.split(" ").slice(0, 7).join(" ");
  return {
    topic: label,
    source: "top post",
    engagement: (p.likes?.summary?.total_count || 0) + (p.comments?.summary?.total_count || 0) + (p.shares?.count || 0),
    postId: p.id,
    permalink_url: p.permalink_url || "",
  };
}

async function collectPageSignals() {
  const postsR = await graph.listPosts(50);
  if (!postsR.ok) return { ok: false, error: postsR.error };
  const posts = postsR.posts || [];
  const ranked = posts
    .map((p) => ({
      ...p,
      engagement: (p.likes?.summary?.total_count || 0) + (p.comments?.summary?.total_count || 0) + (p.shares?.count || 0),
    }))
    .sort((a, b) => b.engagement - a.engagement);
  const comments = [];
  for (const p of ranked.slice(0, 3)) {
    const cR = await graph.listComments(p.id, 10);
    if (cR.ok) comments.push(...(cR.comments || []));
  }
  return { ok: true, posts: ranked, comments };
}

router.get("/topics", async (req, res) => {
  const sig = await collectPageSignals();
  if (!sig.ok) return failGraph(res, sig);
  const base = sig.posts.slice(0, 5).map(topicFromPost).filter(Boolean);
  const questions = sig.comments
    .filter((c) => /\?/.test(c.message || ""))
    .slice(0, 5)
    .map((c) => ({ topic: (c.message || "").slice(0, 90), source: "comment question", postId: null }));
  let geminiTopics = [];
  let geminiNote = "";
  const g = await generateTopics({ topPosts: sig.posts.slice(0, 5), comments: sig.comments });
  if (g.ok) {
    geminiTopics = g.topics.map((t) => ({ topic: t, source: "gemini", postId: null }));
  } else {
    geminiNote = `Gemini topics unavailable (${g.reason}) — showing Page-data topics only.`;
  }
  res.json({
    ok: true,
    topics: [...base, ...questions, ...geminiTopics],
    note: geminiNote || "Topics from your Page's best posts + audience questions + Gemini. No Meta trending data exists — nothing here is a trend feed.",
    niche: config.pageNiche || "(not set — generic)",
  });
});

// Topic search — searches the Page's OWN posts/comments for the query, then
// asks Gemini for fresh angles. Sources are labelled; nothing is "trending".
router.get("/topics/search", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return sendErr(res, 400, { error: "empty_query", category: "validation", provider: "system", detail: "Search query is empty (q=)." });
  const sig = await collectPageSignals();
  if (!sig.ok) return failGraph(res, sig);
  const needle = q.toLowerCase();
  const matches = sig.posts
    .filter((p) => (p.message || "").toLowerCase().includes(needle))
    .slice(0, 10)
    .map((p) => ({ postId: p.id, message: (p.message || "").slice(0, 200), engagement: p.engagement, permalink_url: p.permalink_url || "", source: "your Page post" }));
  const commentMatches = sig.comments
    .filter((c) => (c.message || "").toLowerCase().includes(needle))
    .slice(0, 10)
    .map((c) => ({ message: (c.message || "").slice(0, 200), source: "your Page comment" }));
  let angles = [];
  const g = await generateCaption(`Give 3 fresh post angles on the topic "${q}" for this Facebook Page. One line each, no preamble.`);
  if (g.ok) angles = g.text.split("\n").map((l) => l.replace(/^\s*\d+[\.\)]\s*/, "").trim()).filter(Boolean).slice(0, 3);
  res.json({ ok: true, query: q, matches, commentMatches, angles, note: "Matches are from your own Page only. Angles are Gemini suggestions — not Meta trends (no such API exists)." });
});

// Trending topics (owner confirmation 28 Nov ~17:24 PKT): what is trending
// in the Page's niche, from TWO labelled sources — (a) the Page's own data
// (top posts + comment questions) and (b) WEB SEARCH (Google News RSS in
// the niche; "web trend"). Web trends are NEVER Meta data — Meta has no
// trending-topics API. An empty web list just means the search found
// nothing new; the Page-data topics are the fallback, never invented ones.
router.get("/trends", async (req, res) => {
  const niche = String(req.query.niche || "").trim() || config.pageNiche || "entertainment";
  const sig = await collectPageSignals();
  if (!sig.ok) return failGraph(res, sig);
  const pageTopics = sig.posts.slice(0, 5).map(topicFromPost).filter(Boolean);
  const questions = sig.comments
    .filter((c) => /\?/.test(c.message || ""))
    .slice(0, 5)
    .map((c) => ({ topic: (c.message || "").slice(0, 90), source: "your Page data — comment question", postId: null }));
  const web = await getWebTrends(niche);
  res.json({
    ok: true,
    niche,
    pageTopics,
    questions,
    webTrends: web.ok ? web.items : [],
    webNote: web.ok
      ? `Web trends in "${niche}" (source: ${web.via} news search — labelled "web trend", not Meta data).`
      : `Web trend search unavailable (${web.reason}) — showing your Page data only.`,
    note: "Trending = your Page's best posts + audience questions + web news in your niche. There is no Meta trending API.",
  });
});

// --- Live Page status (owner confirmation 28 Nov ~17:24 PKT) ---
// "The Page under its control — what is happening there." One view: latest
// posts, recent comments, real insights, and a plain summary of what is
// performing and what is not. Every number comes from the live Page —
// nothing is estimated or invented. When the token is not wired yet this
// returns the honest 503 (page_not_configured) instead of fake data.

router.get("/status", async (req, res) => {
  const page = await graph.checkToken();
  if (!page.ok) return failGraph(res, page);
  const posts = await graph.listPosts(10);
  if (!posts.ok) return failGraph(res, posts);
  const list = posts.posts || [];
  const insights = await graph.getInsights(list.slice(0, 10).map((p) => p.id));
  // Recent comments across the latest posts — fetched IN PARALLEL and
  // capped at 5 posts so /status stays inside the serverless time budget.
  // The full scan lives in /comments/scan. Comment counts below are the
  // comments actually seen (up to 5 per post), not a Page-wide total.
  const commentLists = await Promise.all(list.slice(0, 5).map((p) => graph.listComments(p.id, 5)));
  const commentsByPost = {};
  const recentComments = [];
  commentLists.forEach((c, i) => {
    const pid = list[i].id;
    commentsByPost[pid] = c.ok ? (c.comments || []) : [];
    if (c.ok) for (const cm of c.comments || []) recentComments.push({ ...cm, postId: pid });
  });
  for (const p of list) {
    const b = (insights.byPost && insights.byPost[p.id]) || { reactions: 0, views: 0, clicks: 0, videoViews: 0 };
    const shares = p.shares?.count || 0;
    const comments = (commentsByPost[p.id] || []).length;
    p.engagement = { reactions: b.reactions, comments, shares, views: b.views, clicks: b.clicks, total: b.reactions + comments + shares };
  }
  const totals = {
    posts: list.length,
    likes: list.reduce((a, p) => a + (p.engagement?.reactions || 0), 0),
    comments: list.reduce((a, p) => a + (p.engagement?.comments || 0), 0),
    shares: list.reduce((a, p) => a + (p.engagement?.shares || 0), 0),
    views: insights.totals?.post_media_view || 0,
    clicks: insights.totals?.post_clicks || 0,
  };
  totals.engagement = totals.likes + totals.comments + totals.shares;
  const ranked = [...list].sort((a, b) => (b.engagement?.total || 0) - (a.engagement?.total || 0));
  const best = ranked[0] || null;
  const worst = ranked.length > 1 ? ranked[ranked.length - 1] : null;
  const avgEng = list.length ? Math.round(totals.engagement / list.length) : 0;
  const unanswered = recentComments.filter((c) => !store.hasCommentReply(c.id) && (c.comment_count || 0) === 0).length;
  res.json({
    ok: true,
    page: page.page,
    niche: config.pageNiche || "entertainment",
    mode: store.settings.mode,
    autoPaused: store.settings.autoPaused,
    totals,
    latestPosts: list.slice(0, 5).map((p) => ({ id: p.id, message: (p.message || "").slice(0, 140), created_time: p.created_time, engagement: p.engagement, permalink_url: p.permalink_url || "" })),
    recentComments: recentComments.slice(0, 10),
    unansweredComments: unanswered,
    summary: {
      bestPost: best ? { id: best.id, message: (best.message || "").slice(0, 120), engagement: best.engagement } : null,
      worstPost: worst ? { id: worst.id, message: (worst.message || "").slice(0, 120), engagement: worst.engagement } : null,
      avgEngagementPerPost: avgEng,
      verdict: list.length === 0
        ? "No posts yet on this Page."
        : (best && (best.engagement?.total || 0) > avgEng * 2)
          ? `Your best post is performing ${Math.round((best.engagement.total || 0) / Math.max(avgEng, 1))}x your average — make more like it.`
          : `Posts are performing evenly (avg ${avgEng} engagements per post).`,
      commentsNeedReply: unanswered > 0 ? `${unanswered} recent comment(s) are waiting for a reply.` : "No recent comments waiting for a reply.",
    },
  });
});

// --- PagePilot: global search, overview, notifications ---
// Global search (PagePilot, 30 Nov 2026): substring, case-insensitive,
// paginated, across live Page posts, drafts, auto queue, scheduled posts,
// audit/activity, comments (top posts only) and topics/ideas. Bounded
// live fetches (one listPosts(50) + top-3-post comments, one
// listScheduledPosts(25)) so it stays well under 10s; a live failure
// never kills the search — in-memory results still return, with a note.
router.get("/search", async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (!q) return sendErr(res, 400, { error: "empty_query", category: "validation", provider: "system", detail: "Search query is empty (q=)." });
  const rawType = String(req.query.type || "all").toLowerCase();
  const typeAliases = { posts: "post", drafts: "draft", queues: "queue", comments: "comment", topics: "topic", activities: "activity" };
  const type = typeAliases[rawType] || rawType;
  const validTypes = ["all", "post", "draft", "queue", "scheduled", "activity", "comment", "topic"];
  if (!validTypes.includes(type)) {
    return sendErr(res, 400, { error: "bad_type", category: "validation", provider: "system", detail: `Unknown search type "${rawType}". Use one of: ${validTypes.join(", ")}.` });
  }
  const limit = Math.max(1, Math.min(parseInt(req.query.limit || "20", 10) || 20, 25));
  const offset = Math.max(0, parseInt(req.query.offset || "0", 10) || 0);
  const needle = q.toLowerCase();
  const hit = (text) => String(text || "").toLowerCase().includes(needle);
  const want = (t) => type === "all" || type === t;
  const results = [];
  let liveNote = "";
  if (want("draft")) {
    for (const d of store.listDrafts(200)) {
      if (hit(d.message) || hit(d.title) || hit(d.description)) {
        results.push({ type: "draft", id: d.id, title: (d.title || (d.message || "").split("\n")[0] || "Draft").slice(0, 80), excerpt: (d.message || "").slice(0, 160), date: d.createdAt, status: d.status, actions: ["view", "approve", "reject"] });
      }
    }
  }
  if (want("queue")) {
    for (const it of store.listAutoQueue(200)) {
      if (hit(it.topic) || hit(it.title) || hit(it.caption) || hit(it.description)) {
        results.push({ type: "queue", id: it.id, title: (it.title || it.topic || (it.caption || "").split("\n")[0] || "Auto post").slice(0, 80), excerpt: (it.caption || it.description || "").slice(0, 160), date: it.createdAt, status: it.status, actions: ["view", "remove"] });
      }
    }
  }
  if (want("scheduled")) {
    for (const d of store.listDrafts(200)) {
      if (d.status === "scheduled" && d.scheduledTime && (hit(d.message) || hit(d.title))) {
        results.push({ type: "scheduled", id: d.id, title: (d.title || (d.message || "").split("\n")[0] || "Scheduled post").slice(0, 80), excerpt: (d.message || "").slice(0, 160), date: d.scheduledTime, status: "scheduled", postId: d.postId || undefined, actions: ["view"] });
      }
    }
  }
  if (want("activity")) {
    for (const e of store.listAudit(200)) {
      if (hit(e.detail) || hit(e.action)) {
        results.push({ type: "activity", id: `${e.at}|${e.action}`, title: e.action, excerpt: (e.detail || "").slice(0, 160), date: e.at, status: e.result || "", actions: [] });
      }
    }
  }
  if (want("post") || want("comment") || want("topic")) {
    try {
      const sig = await collectPageSignals();
      if (sig.ok) {
        if (want("post")) {
          for (const p of sig.posts) {
            if (hit(p.message)) {
              results.push({ type: "post", id: p.id, title: ((p.message || "").split("\n")[0] || "Post").slice(0, 80), excerpt: (p.message || "").slice(0, 160), date: p.created_time, status: "published", postId: p.id, actions: ["view", "edit", "delete"] });
            }
          }
        }
        if (want("comment")) {
          for (const c of sig.comments) {
            if (hit(c.message)) {
              results.push({ type: "comment", id: c.id, title: (c.message || "").slice(0, 80), excerpt: (c.message || "").slice(0, 160), date: c.created_time, status: store.hasCommentReply(c.id) ? "replied" : "unanswered", actions: ["reply"] });
            }
          }
        }
        if (want("topic")) {
          for (const p of sig.posts.slice(0, 5)) {
            const t = topicFromPost(p);
            if (t && hit(t.topic)) {
              results.push({ type: "topic", id: `topic:${p.id}`, title: t.topic.slice(0, 80), excerpt: `From a top post (${t.engagement} engagement).`, date: p.created_time, status: "idea", postId: p.id, actions: ["use"] });
            }
          }
        }
      } else {
        liveNote = `Live Page search unavailable (${(sig.error && sig.error.message) || sig.error || "error"}) — showing saved drafts, queue and activity only.`;
      }
    } catch (e) {
      liveNote = "Live Page search failed — showing saved drafts, queue and activity only.";
    }
  }
  if (want("scheduled")) {
    try {
      const r = await graph.listScheduledPosts(25);
      if (r.ok) {
        for (const p of r.posts || []) {
          if (hit(p.message)) {
            results.push({ type: "scheduled", id: p.id, title: ((p.message || "").split("\n")[0] || "Scheduled post").slice(0, 80), excerpt: (p.message || "").slice(0, 160), date: p.scheduled_publish_time, status: "scheduled", postId: p.id, actions: ["view"] });
          }
        }
      }
    } catch (e) { /* live scheduled posts are best-effort — in-memory results stand */ }
  }
  results.sort((a, b) => {
    const ta = a.date ? new Date(a.date).getTime() : 0;
    const tb = b.date ? new Date(b.date).getTime() : 0;
    return tb - ta;
  });
  const total = results.length;
  const page = results.slice(offset, offset + limit);
  const nextOffset = offset + limit < total ? offset + limit : null;
  res.json({ ok: true, query: q, total, results: page, nextOffset, ...(liveNote ? { note: liveNote } : {}) });
});

// Overview aggregate (PagePilot, 30 Nov 2026): one call for the dashboard
// Overview page. Counts that cannot be computed honestly are null with a
// note — never a 0 dressed as real. Audit-based counts cover the last 200
// entries only (in-memory cap); postsToday uses the latest 25 live posts
// filtered by the PKT date.
router.get("/overview", async (req, res) => {
  const notes = [];
  const todayStr = new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10); // PKT date
  let facebookConnected = false;
  let postsToday = null;
  let scheduledCount = null;
  const postsR = await graph.listPosts(25);
  if (postsR.ok) {
    facebookConnected = true;
    postsToday = (postsR.posts || []).filter((p) => {
      const t = new Date(p.created_time || 0).getTime();
      if (!t) return false;
      return new Date(t + 5 * 60 * 60 * 1000).toISOString().slice(0, 10) === todayStr;
    }).length;
  } else {
    notes.push(`Live posts unavailable (${postsR.error.code}) — postsToday is null, not 0.`);
  }
  const schedR = await graph.listScheduledPosts(25);
  if (schedR.ok) scheduledCount = (schedR.posts || []).length;
  else notes.push(`Scheduled posts unavailable (${schedR.error.code}) — scheduledCount is null, not 0.`);
  const drafts = store.listDrafts(200);
  const draftsCount = drafts.length;
  const pendingDrafts = drafts.filter((d) => d.status === "pending").length;
  const audit = store.listAudit(200);
  const repliesSent = audit.filter((e) => e.action === "comment_replied" || e.action === "comment_auto_replied").length;
  // commentsReceived cannot be computed reliably (the API only ever reads
  // comments on the latest 5 posts, so no Page-wide total exists) — null.
  const commentsReceived = null;
  notes.push("commentsReceived is null: the API only reads comments on the latest 5 posts, so no Page-wide total exists.");
  notes.push("Audit-based counts cover the last 200 entries only (in-memory cap).");
  const failedOperations = audit
    .filter((e) => /failed/.test(e.action) || /failed/.test(e.result || ""))
    .slice(0, 5)
    .map((e) => ({ at: e.at, action: e.action, detail: e.detail, result: e.result }));
  const queue = store.listAutoQueue(50);
  const queued = queue.filter((i) => i.status === "queued");
  const nextItem = queued.length
    ? { id: queued[0].id, topic: queued[0].topic || "", title: queued[0].title || "", kind: queued[0].kind || "text" }
    : null;
  const lastAutoRun = store.getLastAutoRun();
  const automation = {
    status: !store.settings.agentEnabled ? "disabled" : store.settings.autoPaused ? "paused" : store.settings.mode !== "auto" ? "approval" : queued.length ? "ready" : "empty",
    lastRunAt: lastAutoRun.at,
    lastRunResult: lastAutoRun.result,
    lastRunError: lastAutoRun.error,
    queueLength: queued.length,
    nextItem,
  };
  const recentActivity = audit.slice(0, 5).map((e) => ({ at: e.at, action: e.action, detail: e.detail, result: e.result }));
  const pendingActions = drafts
    .filter((d) => d.status === "pending")
    .slice(0, 5)
    .map((d) => ({ kind: "draft_approval", id: d.id, title: (d.title || (d.message || "").split("\n")[0] || "Draft").slice(0, 80), detail: d.scheduledTime ? `Scheduled for ${d.scheduledTime}` : "Waiting for approval" }));
  const pendingChat = store.getPendingChatAction();
  if (pendingChat) {
    pendingActions.unshift({ kind: "chat_confirmation", id: "pending-chat", title: "Chat confirmation waiting", detail: `Action "${pendingChat.action}" is waiting for your haan/nahi.` });
  }
  res.json({
    ok: true,
    overview: {
      facebookConnected,
      agentEnabled: store.settings.agentEnabled,
      mode: store.settings.mode,
      autoPaused: store.settings.autoPaused,
      postsToday,
      scheduledCount,
      draftsCount,
      pendingDrafts,
      commentsReceived,
      repliesSent,
      automation,
      recentActivity,
      pendingActions,
      failedOperations,
      notes,
    },
  });
});

// Notifications (PagePilot, 30 Nov 2026): derived from the audit log
// (failures, replies, publishes) + the last real quota hit. Read state is
// the in-memory notificationsRead set — a redeploy clears it (same known
// in-memory limit as everything else in the store).
function notificationId(e) {
  const base = `${e.at}|${e.action}|${e.detail || ""}`;
  let h = 0;
  for (let i = 0; i < base.length; i++) h = (h * 31 + base.charCodeAt(i)) >>> 0;
  return `${e.at}|${e.action}|${h.toString(36)}`;
}

function buildNotifications() {
  const list = [];
  const qh = store.getLastQuotaHit();
  if (qh.provider) {
    const id = `quota|${qh.at}`;
    list.push({
      id,
      at: qh.at,
      severity: "warning",
      kind: "quota",
      title: `Rate limit hit (${qh.provider})`,
      detail: qh.retryAfterSeconds ? `Retry after ${qh.retryAfterSeconds}s — the dashboard offers a manual retry then.` : "Rate limit hit — wait before retrying.",
      read: store.isNotificationRead(id),
    });
  }
  for (const e of store.listAudit(200)) {
    let severity = "info";
    let kind = e.action;
    let title = e.action;
    if (/failed/.test(e.action) || /failed/.test(e.result || "")) {
      severity = "error"; kind = "failure"; title = `Failed: ${e.action}`;
    } else if (e.action === "auto_paused") {
      severity = "warning"; kind = "automation"; title = "Auto-posting paused";
    } else if (e.action === "published" || e.action === "auto_posted") {
      kind = "publish"; title = "Post published";
    } else if (e.action === "scheduled") {
      kind = "publish"; title = "Post scheduled";
    } else if (e.action === "comment_auto_replied" || e.action === "comment_replied") {
      kind = "reply"; title = "Comment replied";
    } else if (e.action === "draft_created") {
      kind = "draft"; title = "Draft created";
    } else if (e.action === "deleted") {
      kind = "delete"; title = "Post deleted";
    } else if (e.action === "auto_queued" || e.action === "auto_generated") {
      kind = "automation"; title = "Auto queue updated";
    }
    const id = notificationId(e);
    list.push({ id, at: e.at, severity, kind, title, detail: e.detail || "", read: store.isNotificationRead(id) });
  }
  return list.slice(0, 50);
}

router.get("/notifications", (req, res) => {
  const notifications = buildNotifications();
  res.json({ ok: true, notifications, unreadCount: notifications.filter((n) => !n.read).length });
});

router.post("/notifications/read", (req, res) => {
  const body = req.body || {};
  if (body.all === true) {
    store.markNotificationsRead(buildNotifications().map((n) => n.id));
    return res.json({ ok: true, read: "all" });
  }
  if (Array.isArray(body.ids) && body.ids.length) {
    store.markNotificationsRead(body.ids);
    return res.json({ ok: true, read: body.ids.length });
  }
  return sendErr(res, 400, { error: "empty_ids", category: "validation", provider: "system", detail: "Send {ids:[...]} or {all:true}." });
});

// --- Phone push notifications (Web Push / VAPID, 30 Nov 2026) ---
// Subscriptions live in the persistent Upstash store (src/pushStore.js) —
// never in-memory, never in the repo. All endpoints here are admin-gated
// (the router's requireAdmin); the PUBLIC VAPID-key endpoint lives in
// src/app.js. Counts only are ever returned — never subscription contents.

router.post("/push/subscribe", async (req, res) => {
  const body = req.body || {};
  const sub = body.subscription || body;
  if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
    return sendErr(res, 400, { error: "bad_subscription", category: "validation", provider: "system", detail: "Subscription mein endpoint aur keys (p256dh, auth) honi chahiye." });
  }
  if (!pushStore.isConfigured()) {
    return sendErr(res, 503, { error: "push_store_not_configured", category: "platform", provider: "system", detail: "Push store abhi set nahi hai — Upstash Redis install karo (Vercel Marketplace, free), phir redeploy karo." });
  }
  const r = await pushStore.saveSubscription({ endpoint: sub.endpoint, keys: sub.keys, userAgent: String(body.userAgent || req.headers["user-agent"] || ""), enabled: true });
  if (!r.ok) return sendErr(res, 400, { error: r.reason || "bad_subscription", category: "validation", provider: "system", detail: "Subscription save nahi ho saki." });
  res.json({ ok: true, subscribed: true });
});

router.post("/push/unsubscribe", async (req, res) => {
  const body = req.body || {};
  const endpoint = String(body.endpoint || (body.subscription && body.subscription.endpoint) || "");
  if (!endpoint) return sendErr(res, 400, { error: "empty_endpoint", category: "validation", provider: "system", detail: "Endpoint bhejo." });
  // QA P2-4: a missing store is a 503, and a key that never existed is
  // reported honestly (found:false) instead of a claimed deletion.
  if (!pushStore.isConfigured()) {
    return sendErr(res, 503, { error: "push_store_not_configured", category: "platform", provider: "system", detail: "Push store abhi set nahi hai — Upstash Redis install karo (Vercel Marketplace, free), phir redeploy karo." });
  }
  const r = await pushStore.removeSubscription(endpoint);
  if (!r.ok) return sendErr(res, 400, { error: r.reason || "bad_endpoint", category: "validation", provider: "system", detail: "Unsubscribe nahi ho saka." });
  res.json({ ok: true, unsubscribed: !!r.found, found: !!r.found });
});

router.post("/push/enabled", async (req, res) => {
  const body = req.body || {};
  const endpoint = String(body.endpoint || "");
  if (!endpoint || typeof body.enabled !== "boolean") {
    return sendErr(res, 400, { error: "bad_request", category: "validation", provider: "system", detail: "Endpoint aur enabled (true/false) bhejo." });
  }
  // QA P2-3: a missing store is a 503 (same envelope as /push/subscribe),
  // not a 404. A genuinely unknown subscription is still a 404 below.
  if (!pushStore.isConfigured()) {
    return sendErr(res, 503, { error: "push_store_not_configured", category: "platform", provider: "system", detail: "Push store abhi set nahi hai — Upstash Redis install karo (Vercel Marketplace, free), phir redeploy karo." });
  }
  const r = await pushStore.setSubscriptionEnabled(endpoint, body.enabled);
  if (!r.ok) return sendErr(res, 404, { error: r.reason || "not_found", category: "validation", provider: "system", detail: "Is device ki subscription nahi mili — pehle Enable karo." });
  res.json({ ok: true, enabled: body.enabled });
});

router.get("/push/status", async (req, res) => {
  const subs = await pushStore.listSubscriptions();
  const enabled = subs.filter((s) => s.enabled !== false).length;
  // QA P1-1: the Settings toggle must reflect THIS device's `enabled`
  // flag, not just "a subscription exists". ?endpoint=… returns that
  // subscription's own state (device.subscribed / device.enabled).
  const endpoint = typeof req.query.endpoint === "string" ? req.query.endpoint : "";
  let device = null;
  if (endpoint) {
    const rec = subs.find((s) => s.endpoint === endpoint);
    device = rec ? { subscribed: true, enabled: rec.enabled !== false } : { subscribed: false, enabled: false };
  }
  res.json({
    ok: true,
    configured: push.vapidConfigured(),
    storeConfigured: pushStore.isConfigured(),
    subscriptions: subs.length,
    enabled,
    ...(device ? { device } : {}),
  });
});

router.post("/push/test", async (req, res) => {
  const body = req.body || {};
  const endpoint = body.endpoint ? String(body.endpoint) : null;
  const r = await push.sendPushToAll({
    title: "AutoPilot AI — test",
    body: "Test notification — agar yeh nazar aa rahi hai to push kaam kar raha hai.",
    url: "/",
    tag: "test",
  }, endpoint);
  res.json({ ok: true, sent: r.sent, failed: r.failed, ...(r.skipped ? { note: r.skipped === "vapid_not_configured" ? "VAPID keys set nahi hain — pehle Vercel env mein lagao." : r.skipped === "store_not_configured" ? "Push store abhi set nahi hai — Upstash Redis install karo (Vercel Marketplace, free), phir redeploy karo." : r.skipped === "store_error" ? "Push store se subscriptions nahi mil sake." : "Koi subscription nahi mili — pehle Chrome mein dashboard khol kar Enable karo." } : {}) });
});

// Scheduled-post poller (§3.7, QA P1-2 + P2-2 fixes): Meta publishes
// scheduled posts itself and sends no callback, so this endpoint diffs the
// PERSISTED scheduled list (push:sched:<postId>, written at schedule time
// in the approve route and publishChatPost — the durable source of truth)
// against live posts and pushes once per newly published post.
// The old detector is gone: Meta's scheduled_posts edge lists posts that
// are STILL scheduled, so it essentially never overlaps the live list,
// and in-memory drafts reset on every redeploy — neither could fire.
// Dedupe: push:seen:<postId> is the second guard. A post is marked seen
// ONLY after a push actually delivered (sent > 0) — if nothing was sent,
// the record is kept and the next pinger run retries instead of silently
// dropping it. A record whose post Meta no longer knows (deleted /
// expired schedule) is pruned; transient Graph failures never prune.
// Live list is fetched at 50 (the Graph cap) so a scheduled post going
// live behind 25+ newer posts is still seen. Drive it with a free
// cron-job.org pinger every 15 min (x-admin-token header or ?token=).
// A Vercel Hobby cron (once/day) is only a backup — up to 24 h delay.
// Residual race (best-effort, noted): two pinger runs overlapping in the
// same seconds could both pass hasSeen before either marks seen; the
// 15-min spacing makes that unlikely, and the seen key still dedupes
// every later run.
router.post("/push/check-scheduled", async (req, res) => {
  const liveR = await graph.listPosts(50);
  if (!liveR.ok) return failGraph(res, liveR);
  const liveIds = new Set((liveR.posts || []).map((p) => p.id));
  const scheduled = await pushStore.listScheduled();
  const newlyPublished = [];
  let waiting = 0;
  for (const item of scheduled) {
    const postId = item && item.postId;
    if (!postId) continue; // corrupt record (listScheduled already filters these)
    if (!liveIds.has(postId)) {
      // Not live yet. Prune only when Meta says the post does not exist
      // (code 100 / "does not exist") — a rate-limit / network / timeout
      // failure must NOT delete a post that is simply still scheduled.
      const g = await graph.getPost(postId);
      if (!g.ok && g.error && (String(g.error.code) === "100" || /does not exist|unsupported get request/i.test(String(g.error.message || "")))) {
        await pushStore.removeScheduled(postId);
      } else {
        waiting++;
      }
      continue;
    }
    // Live now. Already pushed once (seen) → drop the stale record.
    if (await pushStore.hasSeen(postId)) { await pushStore.removeScheduled(postId); continue; }
    // Send FIRST, mark seen only on delivery (QA P2-2 fix).
    const r = await push.notifyEvent("scheduled_live", { title: item.title || "" });
    if (r && r.sent > 0) {
      await pushStore.setSeen(postId);
      await pushStore.removeScheduled(postId);
      newlyPublished.push({ postId, title: item.title || "" });
    } else {
      // Nothing delivered (no subscriptions / send failed) — keep the
      // record and do NOT mark seen, so the next run retries.
      waiting++;
    }
  }
  res.json({ ok: true, newlyPublished, waiting, note: newlyPublished.length ? `${newlyPublished.length} scheduled post(s) just went live — push sent.` : (waiting ? `${waiting} scheduled post(s) still waiting to go live.` : "No newly published scheduled posts.") });
});

// --- Full-auto engine (owner Page) ---

router.get("/auto/queue", (req, res) => {
  res.json({ ok: true, mode: store.settings.mode, autoPaused: store.settings.autoPaused, queue: store.listAutoQueue(50) });
});

router.post("/auto/queue", (req, res) => {
  const body = req.body || {};
  const title = String(body.title || "").trim();
  const description = String(body.description || "").trim();
  const caption = String(body.caption || "").trim() || composePostText(title, description);
  if (!caption && !String(body.topic || "").trim()) return sendErr(res, 400, { error: "empty_item", category: "validation", provider: "system", detail: "Give a topic or a title + description." });
  const item = store.addAutoItem({
    topic: String(body.topic || "").trim(),
    brief: String(body.brief || "").trim(),
    title,
    description,
    caption,
    photoUrl: String(body.photoUrl || "").trim(),
    videoUrl: String(body.videoUrl || "").trim(),
    kind: body.kind || undefined,
  });
  store.addAudit({ action: "auto_queued", detail: `Queued: ${(item.topic || item.title || item.caption).slice(0, 80)}`, result: "queued" });
  res.json({ ok: true, item });
});

router.delete("/auto/queue/:id", (req, res) => {
  const item = store.getAutoItem(req.params.id);
  if (!item) return sendErr(res, 404, { error: "item_not_found", category: "validation", provider: "system", detail: "Queue item not found." });
  if (item.status === "posted") return sendErr(res, 409, { error: "already_posted", category: "validation", provider: "system", detail: "Already posted — remove it from Facebook instead." });
  store.removeAutoItem(req.params.id);
  res.json({ ok: true, removed: req.params.id });
});

// Generate + queue auto-posts from Topics (Gemini titles + descriptions).
// Shared by POST /api/auto/generate and the dashboard chat ("queue karo").
// Returns {ok, items} or {ok:false, error, detail}.
async function generateAutoItems(count) {
  const n = Math.min(parseInt(count || "3", 10) || 3, 5);
  const sig = await collectPageSignals();
  if (!sig.ok) return { ok: false, error: sig.error.code, detail: sig.error.message };
  const g = await generateTopics({ topPosts: sig.posts.slice(0, 5), comments: sig.comments });
  if (!g.ok) return { ok: false, error: g.reason };
  const items = [];
  for (const topic of g.topics.slice(0, n)) {
    const td = await generateTitleDescription(`Write a Facebook post about: ${topic}.`);
    const title = td.ok ? td.title : topic;
    const description = td.ok ? td.description : topic;
    const caption = composePostText(title, description);
    items.push(store.addAutoItem({ topic, brief: topic, title, description, caption, source: "gemini" }));
  }
  store.addAudit({ action: "auto_generated", detail: `${items.length} title+description posts queued from Topics.`, result: "queued" });
  return { ok: true, items };
}

// Generate queue items from Topics: Gemini writes a TITLE + DESCRIPTION
// per topic (the agent publishes WITH them), composed into the caption for
// text/photo posts; video posts keep the native title + description.
router.post("/auto/generate", async (req, res) => {
  const r = await generateAutoItems(req.body?.count);
  if (!r.ok) return failMixed(res, r);
  res.json({ ok: true, items: r.items });
});

// Run one auto-post cycle: publish the next queued item, no approval.
// Shared by POST /api/auto/run and the dashboard chat ("run karo").
// Guards: agent off, mode not auto, kill switch on, empty queue — all fail
// WITHOUT posting anything. Returns {ok, item} or
// {ok:false, error, detail, rateLimited, retryAfterSeconds, item}.
// The wrapper records EVERY run in store.lastAutoRun (success or failure)
// so /api/overview can show the last execution honestly.
async function runNextAutoItem() {
  const r = await runNextAutoItemInner();
  store.setLastAutoRun(
    r.ok ? "posted" : r.error,
    r.ok ? null : (r.detail || r.error)
  );
  return r;
}

async function runNextAutoItemInner() {
  if (!store.settings.agentEnabled) return { ok: false, error: "agent_disabled" };
  if (store.settings.mode !== "auto") return { ok: false, error: "mode_approval", detail: "Mode is approval-first — switch to auto to run the auto engine." };
  if (store.settings.autoPaused) return { ok: false, error: "auto_paused", detail: "Auto-posting is paused (kill switch). Resume it from the dashboard." };
  const item = store.nextQueuedAutoItem();
  if (!item) return { ok: false, error: "queue_empty", detail: "Auto queue is empty — generate topics first." };
  // Topic-only items arrive with an empty caption (the queue route only
  // composes from title + description). Generate them here — the agent
  // writes the post itself — and NEVER publish an empty message.
  // (Lab test 29 Nov 2026: a topic-only item published "" and Meta
  // refused it with (#197) "The post is empty.")
  let caption = item.caption || "";
  let title = item.title || "";
  let description = item.description || "";
  if (!caption && item.topic) {
    const td = await generateTitleDescription(`Write a Facebook post about: ${item.topic}.`);
    if (td.ok) {
      title = td.title; description = td.description;
      caption = composePostText(title, description);
      store.setAutoItemStatus(item.id, "queued", { title, description, caption });
    }
  }
  if (item.kind !== "video" && !caption.trim()) {
    store.setAutoItemStatus(item.id, "failed", { error: "empty_caption: Gemini did not return a title/description for this topic — nothing was published." });
    store.addAudit({ action: "auto_post_failed", detail: "Empty caption — Gemini returned nothing for this topic.", result: "failed (empty_caption)" });
    void push.notifyEvent("auto_failed", { detail: "Gemini ne title/description nahi diya — kuch publish nahi hua." }).catch(() => {});
    return { ok: false, error: "empty_caption", detail: "Gemini did not return a title/description for this topic, so nothing was published. Try again or queue a post with its own text.", item: store.getAutoItem(item.id) };
  }
  let r;
  // Titles + descriptions: video posts use the native title/description
  // fields; text/photo posts publish the composed "title + description".
  if (item.kind === "video") r = await graph.publishVideo(item.videoUrl, title || item.topic, description || caption);
  else if (item.kind === "photo") r = await graph.publishPhoto(item.photoUrl, caption);
  else r = await graph.publishText(caption);
  if (!r.ok) {
    // Token not wired yet: keep the item QUEUED so it can post after the
    // parent sets PAGE_ACCESS_TOKEN — do not burn the queue item.
    // QA P2-6: push + audit, so an unattended (pinger-driven) auto-run
    // stuck on a missing token is not silent. Deduplicated to max 1 push
    // per 30 min — the pinger would otherwise alert every 15 min while
    // the token stays missing.
    if (r.error.code === "page_token_missing" || r.error.code === "page_not_configured") {
      store.addAudit({ action: "auto_post_failed", detail: r.error.message, result: "failed (page_token_missing)" });
      void push.notifyEventDeduped("auto_failed", { detail: "Page token set nahi hai — Vercel env mein PAGE_ACCESS_TOKEN lagao, phir run karo." }, "auto_token_missing").catch(() => {});
      return { ok: false, error: r.error.code, detail: r.error.message + " Set it in Vercel env vars, redeploy, then run again — this item is still queued.", item };
    }
    store.setAutoItemStatus(item.id, "failed", { error: `${r.error.code}: ${r.error.message}` });
    store.addAudit({ action: "auto_post_failed", detail: r.error.message, result: `failed (${r.error.code})` });
    void push.notifyEvent("auto_failed", { detail: r.error.message }).catch(() => {});
    return { ok: false, error: r.error.code, detail: r.error.message, rateLimited: r.rateLimited || false, retryAfterSeconds: r.retryAfterSeconds ?? null, item: store.getAutoItem(item.id) };
  }
  const postId = r.data.id || null;
  const permalink = postId ? `https://www.facebook.com/${postId}` : "";
  store.setAutoItemStatus(item.id, "posted", { postId, permalinkUrl: permalink });
  store.recordAgentPost({ postId, draftId: null, permalinkUrl: permalink });
  store.addAudit({ action: "auto_posted", postId, detail: `Auto-posted (${item.kind}): ${caption.slice(0, 80)}`, result: "posted" });
  void push.notifyEvent("auto_posted", { title: title || item.topic }).catch(() => {});
  return { ok: true, item: store.getAutoItem(item.id) };
}

router.post("/auto/run", async (req, res) => {
  const r = await runNextAutoItem();
  if (!r.ok) {
    const status = r.error === "mode_approval" || r.error === "queue_empty" ? 400 : 503;
    const extra = {};
    if (r.item) extra.item = r.item;
    let fields;
    if (r.error === "mode_approval") {
      fields = { error: "mode_approval", category: "validation", provider: "system", detail: r.detail || "Mode is approval-first — switch to auto to run the auto engine.", retryable: false };
    } else if (r.error === "queue_empty") {
      fields = { error: "queue_empty", category: "validation", provider: "system", detail: r.detail || "Auto queue is empty — generate topics first.", retryable: false };
    } else if (r.error === "agent_disabled") {
      fields = { error: "agent_disabled", category: "platform", provider: "system", detail: "Agent is disabled.", retryable: false };
    } else if (r.error === "auto_paused") {
      fields = { error: "auto_paused", category: "platform", provider: "system", detail: r.detail || "Auto-posting is paused (kill switch).", retryable: false };
    } else if (r.error === "empty_caption") {
      fields = { error: "empty_caption", category: "server", provider: "gemini", detail: r.detail || "Gemini did not return a title/description for this topic, so nothing was published.", retryable: true };
    } else {
      fields = normalizeGraph({ error: { code: r.error, message: r.detail || r.error }, rateLimited: !!r.rateLimited, retryAfterSeconds: r.retryAfterSeconds ?? null });
    }
    return sendErr(res, status, fields, extra);
  }
  res.json({ ok: true, item: r.item });
});

// --- Phase 5: Edit + Delete + comments ---

router.post("/posts/:id/edit", async (req, res) => {
  const body = req.body || {};
  const title = String(body.title || "").trim();
  const description = String(body.description || "").trim();
  // Edit accepts a title + description (composed into the message) or a
  // raw message — this is the "likh ke update karke upload kar de" flow.
  const message = String(body.message || "").trim() || composePostText(title, description);
  if (!message) return sendErr(res, 400, { error: "empty_message", category: "validation", provider: "system", detail: "Message is empty." });
  const postId = req.params.id;
  const r = await graph.editPost(postId, message);
  if (!r.ok) {
    store.addAudit({ action: "edit_failed", postId, detail: r.error.message, result: `failed (${r.error.code})` });
    void push.notifyEvent("edit_failed", { detail: r.error.message }).catch(() => {});
    return failGraph(res, r, 503, { note: store.isAgentPost(postId) ? "" : "This post was not created by the agent — Meta only allows editing app-created posts." });
  }
  store.addAudit({ action: "edited", postId, detail: title ? `Post updated with new title: "${title.slice(0, 60)}".` : "Post text updated.", result: "edited" });
  void push.notifyEvent("edited", { title }).catch(() => {});
  res.json({ ok: true, postId, success: r.data.success !== undefined ? r.data.success : true });
});

// Delete via API is restricted — a refusal is returned honestly with
// Meta's own error code; the fallback is manual delete in Business Suite.
router.delete("/posts/:id", async (req, res) => {
  const postId = req.params.id;
  const r = await graph.deletePost(postId);
  if (!r.ok) {
    store.addAudit({ action: "delete_failed", postId, detail: r.error.message, result: `failed (${r.error.code}) — fallback: delete manually in Business Suite` });
    void push.notifyEvent("delete_failed", { detail: r.error.message }).catch(() => {});
    return failGraph(res, r, 503, { fallback: "Delete this post manually in Business Suite." });
  }
  store.addAudit({ action: "deleted", postId, detail: "Post deleted via API.", result: "deleted" });
  void push.notifyEvent("deleted", { count: 1 }).catch(() => {});
  res.json({ ok: true, postId, success: r.data.success !== undefined ? r.data.success : true });
});

router.get("/posts/:id/comments", async (req, res) => {
  const r = await graph.listComments(req.params.id, 25);
  if (!r.ok) return failGraph(res, r);
  res.json({ ok: true, comments: r.comments });
});

router.post("/comments/:id/reply", async (req, res) => {
  const message = String((req.body && req.body.message) || "").trim();
  if (!message) return sendErr(res, 400, { error: "empty_message", category: "validation", provider: "system", detail: "Message is empty." });
  const r = await graph.replyComment(req.params.id, message);
  if (!r.ok) return failGraph(res, r);
  store.markCommentReplied(req.params.id, r.data.id || null, message);
  store.addAudit({ action: "comment_replied", postId: null, detail: `Replied to comment ${req.params.id}.`, result: "replied" });
  void push.notifyEvent("comment_replied", {}).catch(() => {});
  res.json({ ok: true, commentId: r.data.id || null });
});

// Comment auto-reply scan (owner confirmation 28 Nov ~17:24 PKT): reads
// recent comments on the Page's latest posts, finds the ones nobody has
// answered yet, and — in FULL-AUTO mode with the kill switch off — replies
// to each with a short Gemini reply in the commenter's own language.
// Every auto-reply is written to the audit log WITH the comment it
// answered, and the comment is marked replied so it is never answered
// twice. In approval mode (or ?dryRun=true) the scan only LISTS the
// unanswered comments — nothing is posted.
// A comment counts as answered when someone already replied to it
// (comment_count > 0) or the agent replied to it before. The scan covers
// the top 5 posts, 10 comments each, to stay inside the rate budget.
// Capped scan + reply (PagePilot, 30 Nov 2026): at most 10 comments per
// scan, and STOP EARLY on a Gemini 429 — never keep burning quota after a
// quota hit. The hit is recorded in store.lastQuotaHit (real 429 only,
// with the retryDelay from replyToComment when Gemini supplied one).
// NOTE: the Meta webhook path does NOT use this scan — it replies to the
// single incoming comment via commentReply.replyToComment (one Gemini call
// per event), so there is no unbounded loop there. The shared
// commentReply.scanAndReply carries the same cap + early-stop.
const SCAN_MAX_REPLIES = 10;
async function scanAndReplyCapped(prelisted, job) {
  let unanswered = prelisted;
  if (!unanswered) {
    const l = await listUnanswered();
    if (!l.ok) return { ok: false, error: l.error };
    unanswered = l.unanswered;
  }
  const capped = (unanswered || []).slice(0, SCAN_MAX_REPLIES);
  const replied = [];
  const skipped = [];
  let stoppedOnQuota = false;
  for (const cm of capped) {
    if (job && job.cancelled) {
      skipped.push({ commentId: cm.id, reason: "cancelled" });
      break;
    }
    const r = await replyToComment(cm.id, cm.message || "", cm.postId);
    if (r.ok) {
      replied.push(r);
      continue;
    }
    const reason = String(r.reason || "");
    skipped.push({ commentId: cm.id, reason });
    if (/gemini_http_429/.test(reason)) {
      stoppedOnQuota = true;
      store.setLastQuotaHit("gemini", r.retryAfterSeconds ?? null);
      break;
    }
  }
  return { ok: true, unanswered: capped, replied, skipped, stoppedOnQuota };
}

router.post("/comments/scan", async (req, res) => {
  const dryRun = (req.body && req.body.dryRun) === true || req.query.dryRun === "true";
  const l = await listUnanswered();
  if (!l.ok) return failGraph(res, l);
  const unanswered = l.unanswered;
  const auto = store.settings.agentEnabled && store.settings.mode === "auto" && !store.settings.autoPaused && !dryRun;
  if (!auto) {
    return res.json({
      ok: true,
      mode: store.settings.mode,
      autoPaused: store.settings.autoPaused,
      autoReply: false,
      reason: dryRun ? "dry_run" : store.settings.mode !== "auto" ? "mode_approval" : store.settings.autoPaused ? "auto_paused" : "agent_disabled",
      unanswered,
      note: "Approval mode / dry run: unanswered comments listed only — nothing was replied to. Switch to auto mode (or use Reply on a comment) to answer them.",
    });
  }
  const s = await scanAndReplyCapped(unanswered);
  if (!s.ok) return failGraph(res, s);
  // Phone push: the scan ran (not a dry run — dry runs return earlier).
  // Quota stop gets its own deduped quota push via the central hook path.
  if (s.stoppedOnQuota) void push.notifyQuota("gemini", null).catch(() => {});
  void push.notifyEvent("comments_scanned", { count: s.replied.length }).catch(() => {});
  res.json({ ok: true, mode: "auto", autoReply: true, scanned: s.unanswered.length, replied: s.replied, skipped: s.skipped, stoppedOnQuota: s.stoppedOnQuota, note: s.stoppedOnQuota ? "Gemini quota hit — stopped early so no more quota is burned; the remaining comments stay unanswered for a later scan." : s.replied.length ? `${s.replied.length} comment(s) auto-replied (each is in the audit log with the comment it answered).` : "No unanswered comments found." });
});

router.post("/comments/:id/hide", async (req, res) => {
  const hidden = (req.body && req.body.hidden) !== false;
  const r = await graph.hideComment(req.params.id, hidden);
  if (!r.ok) return failGraph(res, r);
  store.addAudit({ action: hidden ? "comment_hidden" : "comment_unhidden", detail: `Comment ${req.params.id} ${hidden ? "hidden" : "unhidden"}.`, result: "done" });
  res.json({ ok: true, commentId: req.params.id, hidden });
});

router.delete("/comments/:id", async (req, res) => {
  const r = await graph.deleteComment(req.params.id);
  if (!r.ok) return failGraph(res, r);
  store.addAudit({ action: "comment_deleted", detail: `Comment ${req.params.id} deleted.`, result: "deleted" });
  res.json({ ok: true, commentId: req.params.id });
});

// --- Videos: performance, not playback ---
// The agent lists the Page's videos and reads their PERFORMANCE (views,
// avg watch time via insights). It does NOT play/watch video like a human
// — the Graph API has no such capability. The dashboard states this.

router.get("/videos", async (req, res) => {
  const r = await graph.listVideos(25);
  if (!r.ok) return failGraph(res, r);
  const videos = r.videos || [];
  // A video's own id carries no post insights — read them from the Page
  // POST that published the video (matched by description + closest
  // created_time). (Lab test 29 Nov 2026: every video showed Views:—.)
  const postsR = await graph.listPosts(50);
  const posts = postsR.ok ? (postsR.posts || []) : [];
  const byDesc = {};
  for (const p of posts) {
    const key = (p.message || "").trim().toLowerCase();
    if (!key) continue;
    (byDesc[key] = byDesc[key] || []).push(p);
  }
  const matched = videos.slice(0, 10).map((v) => {
    const key = (v.description || "").trim().toLowerCase();
    let post = null, bestDt = Infinity;
    for (const p of byDesc[key] || []) {
      const dt = Math.abs(new Date(p.created_time).getTime() - new Date(v.created_time).getTime());
      if (dt < bestDt) { bestDt = dt; post = p; }
    }
    return { v, post };
  });
  const settled = await Promise.allSettled(matched.map(({ post }) => post ? graph.getPostInsights(post.id) : Promise.resolve({ ok: false })));
  const withStats = matched.map(({ v, post }, i) => {
    let views = null, avgWatch = null;
    const ins = settled[i].status === "fulfilled" ? settled[i].value : null;
    if (ins && ins.ok) {
      for (const m of ins.data || []) {
        const val = m.values && m.values[0] && m.values[0].value;
        if (typeof val !== "number") continue;
        if (m.name === "post_video_views") views = val;
        if (m.name === "post_media_view" && views == null) views = val;
        if (m.name === "post_video_avg_time_watched") avgWatch = Math.round(val / 100) / 10; // Meta returns ms — convert to seconds
      }
    }
    return { ...v, views, avgWatchSeconds: avgWatch, postId: post ? post.id : null };
  });
  for (const v of videos.slice(10)) withStats.push({ ...v, views: null, avgWatchSeconds: null });
  res.json({
    ok: true,
    videos: withStats,
    note: "Performance numbers only — the agent reads views and watch time from insights; it does not play or watch videos.",
  });
});

// --- Messages metadata (read-only) ---

router.get("/messages", async (req, res) => {
  const r = await graph.listConversations(25);
  if (!r.ok) return failGraph(res, r, 503, { note: "Needs the pages_messaging permission." });
  res.json({ ok: true, conversations: r.conversations, note: "Metadata only (who + when + unread count) — message content is not opened here." });
});

// --- Reels (experimental — live test pending) ---
// Reels publish via /video_reels (start -> upload bytes -> finish).
// Reels CANNOT be read/updated/deleted via API afterwards (Meta rule).

router.post("/reels", async (req, res) => {
  const body = req.body || {};
  const videoUrl = String(body.videoUrl || "").trim();
  const description = String(body.description || "").trim();
  if (!videoUrl || !/^https?:\/\//i.test(videoUrl)) return sendErr(res, 400, { error: "bad_video_url", category: "validation", provider: "system", detail: "Give a public https:// video URL (9:16, 3–90 seconds)." });
  const r = await graph.publishReel(videoUrl, description);
  if (!r.ok) {
    store.addAudit({ action: "reel_failed", detail: r.error.message, result: `failed (${r.error.code})` });
    void push.notifyEvent("publish_failed", { detail: r.error.message }).catch(() => {});
    return failGraph(res, r);
  }
  store.addAudit({ action: "reel_published", postId: r.data.video_id || null, detail: "Reel published (video_id returned; Reels cannot be read back via API).", result: "published" });
  void push.notifyEvent("reel_published", { title: description }).catch(() => {});
  res.json({ ok: true, videoId: r.data.video_id || null });
});

// --- Diagnostics: what permissions does the configured Page token have? ---
// GET /api/debug-token — admin-only, returns the granted permission list
// for PAGE_ACCESS_TOKEN (from /me/permissions). No token value is returned.
// Added 28 Nov 2026 while chasing Graph (#10) on /posts: the System User
// token HAS pages_read_engagement granted, but the Page token from
// /me/accounts fails /posts with (#10) — this shows the Page token's own list.
router.get("/debug-token", async (req, res) => {
  const r = await graph.call({ path: "/me/permissions" });
  if (!r.ok) return failGraph(res, r);
  res.json({ ok: true, permissions: (r.data.data || []).map((p) => ({ permission: p.permission, status: p.status })) });
});

// --- One-time wiring: System User token -> Page token (POST /api/exchange) ---
// DELIBERATE EXCEPTION to this file's "never return a token value" rule,
// admin-only and one-time: the owner pastes the System User token
// (Business Settings, never expires) into Vercel as PAGE_ACCESS_TOKEN,
// then the parent calls this endpoint once. It returns the Page(s) that
// token can reach with their real Page access tokens; the parent
// immediately stores the Entertaiment Hub Page token as PAGE_ACCESS_TOKEN
// + PAGE_ID in Vercel and redeploys. The dashboard UI never calls this
// route. Remove it once the Page is wired. No token value is ever logged.
router.post("/exchange", async (req, res) => {
  const r = await graph.fetchPageTokens();
  if (!r.ok) return failGraph(res, r);
  res.json({ ok: true, pages: r.pages });
});

// --- Audit log ---

router.get("/audit", (req, res) => {
  res.json({ ok: true, audit: store.listAudit(50) });
});

router.get("/settings", (req, res) => {
  res.json({ ok: true, settings: { ...store.settings }, mode: store.settings.mode, autoPaused: store.settings.autoPaused });
});

// Mode + kill switch. mode 'auto' = owner Page posts by itself;
// 'approval' = approval-first (client Pages). autoPaused = stop auto-posting
// immediately (the kill switch) without changing the mode.
router.post("/settings", (req, res) => {
  const body = req.body || {};
  if (typeof body.agentEnabled === "boolean") store.settings.agentEnabled = body.agentEnabled;
  if (body.mode === "auto" || body.mode === "approval") store.settings.mode = body.mode;
  if (typeof body.autoPaused === "boolean") store.settings.autoPaused = body.autoPaused;
  res.json({ ok: true, settings: { ...store.settings }, mode: store.settings.mode, autoPaused: store.settings.autoPaused });
});

// --- Dashboard chat (owner instruction box, like Muse) ---
// The owner types an instruction in Roman Urdu/English; Gemini routes it
// to ONE action; the server executes it and answers in simple Roman Urdu.
// Delete is the only destructive action — it always asks first and waits
// for a "haan" on the NEXT message (pendingChatAction in the store).
// (Added 29 Nov 2026 — Saleem: "dashboard mein chat box bhi bana do".)

async function findPostByMatch(match) {
  const needle = String(match || "").trim().toLowerCase();
  if (!needle) return null;
  const r = await graph.listPosts(10);
  if (!r.ok) return null;
  return (r.posts || []).find((p) => (p.message || "").toLowerCase().includes(needle)) || null;
}

// Helper: aaj se pehle ki posts (delete_old list ke liye). Aaj ki agent
// posts (submission proof) is mein nahi aati. listAllPosts use karta hai
// (paginated, 300 tak) — sirf latest 50 dekhne se Page ki purani posts
// reh jati thi. delete_old case aur chat ki stateless confirmation dono
// isi ko use karte hain.
async function listOldPosts() {
  const r = await graph.listAllPosts(300);
  if (!r.ok) return { ok: false, error: (r.error && (r.error.message || r.error.code)) || "Posts ki list nahi mil saki." };
  const todayStartMs = new Date(new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString().slice(0, 10) + "T00:00:00+05:00").getTime();
  const old = (r.posts || []).filter((post) => {
    const t = new Date(post.created_time || 0).getTime();
    return t && t < todayStartMs;
  });
  return { ok: true, old, todayCount: (r.posts || []).length - old.length, truncated: !!r.truncated };
}

// "Haan / kar do / ek-ek karke delete kar do" jaisi KHALI approval ko
// pehchano — lekin agar message mein kisi post ka naam ya caption bhi hai
// (jaise "Sabr delete kar do" ya caption paste karke "delete kar do") to wo
// SPECIFIC delete hai, approval nahi. Approval wale lafz hatao; agar kuch
// bacha to wo post ka naam/caption hai. (Purana yes-regex sirf message ke
// SHURU mein approval dhoondhta tha, is liye "ek-ek karke delete kar do"
// confirmation nahi banti thi aur agent list dobara bana deta tha.)
function isPureApproval(msg) {
  // QA fix: an empty message is NOT an approval — without this guard the
  // strip-everything logic returned true for '' (same fix in chatIsApproval).
  if (!String(msg || "").trim()) return false;
  const stripped = String(msg || "")
    .toLowerCase()
    .replace(/\b(ek-ek karke|ek ek kar k|bari bari|delete kar do|delete karo|delete kar|kar do|kardo|kar dein|haan|han|yes|theek hai|ok|okay|kr do|confirm|ji|please|plz|delete)\b/g, " ")
    .replace(/[^a-z0-9]+/g, "")
    .trim();
  return stripped.length === 0;
}

function autoReplyGate() {
  if (!store.settings.agentEnabled) return { ok: false, reply: "Agent band hai — pehle usko on karo." };
  if (store.settings.mode !== "auto") return { ok: false, reply: "Mode approval-first hai — auto-reply ke liye full-auto on karo." };
  if (store.settings.autoPaused) return { ok: false, reply: "Auto-posting pause hai — pehle 'resume karo' likho, phir scan karunga." };
  return { ok: true };
}

// Publish a Gemini-written post right now, or schedule it. Mirrors the
// approve route's publish block (kept separate so the verified route is
// untouched). Returns {ok, postId, permalink, title, detail}.
async function publishChatPost(topic, scheduleAt) {
  const td = await generateTitleDescription(`Write a Facebook post about: ${topic}.`);
  const title = td.ok ? td.title : topic;
  const description = td.ok ? td.description : topic;
  const message = composePostText(title, description);
  const draft = store.addDraft({ message, title, description, scheduledTime: scheduleAt || null, source: "chat", brief: topic });
  const r = scheduleAt
    ? await graph.publishText(message, scheduleAt)
    : await graph.publishText(message);
  if (!r.ok) {
    if (r.error.code === "page_token_missing" || r.error.code === "page_not_configured") {
      // QA P2-6: push + audit even here — the draft is saved but the
      // publish is stuck, and the owner should learn that.
      store.addAudit({ action: scheduleAt ? "schedule_failed" : "publish_failed", draftId: draft.id, detail: r.error.message, result: "failed (page_token_missing)" });
      void push.notifyEvent("publish_failed", { detail: "Page token set nahi hai — Vercel env mein PAGE_ACCESS_TOKEN lagao, phir dobara likho." }).catch(() => {});
      return { ok: false, detail: `${r.error.message} Page token set karo, phir dobara likho — draft save hai.` };
    }
    store.setDraftStatus(draft.id, "failed", { error: `${r.error.code}: ${r.error.message}` });
    store.addAudit({ action: scheduleAt ? "schedule_failed" : "publish_failed", draftId: draft.id, detail: r.error.message, result: `failed (${r.error.code})` });
    void push.notifyEvent("publish_failed", { detail: r.error.message }).catch(() => {});
    return { ok: false, detail: r.error.message };
  }
  const postId = r.data.id || null;
  const permalink = postId ? `https://www.facebook.com/${postId}` : "";
  if (scheduleAt) {
    store.setDraftStatus(draft.id, "scheduled", { postId, permalinkUrl: permalink });
    store.addAudit({ action: "scheduled", draftId: draft.id, postId, detail: `Scheduled for ${scheduleAt} (via chat)`, result: "scheduled" });
    void push.notifyEvent("scheduled", { title, when: scheduleAt }).catch(() => {});
    // QA P1-2: persist the scheduled post in the push store — this is the
    // durable source of truth check-scheduled diffs against live posts.
    void pushStore.saveScheduled(postId, title, scheduleAt).catch(() => {});
  } else {
    store.setDraftStatus(draft.id, "published", { postId, permalinkUrl: permalink });
    store.recordAgentPost({ postId, draftId: draft.id, permalinkUrl: permalink });
    store.addAudit({ action: "published", draftId: draft.id, postId, detail: "Text post published (via chat)", result: "published" });
    void push.notifyEvent("published", { title }).catch(() => {});
  }
  return { ok: true, postId, permalink, title };
}

async function executeChatAction(action, params, job) {
  const p = params || {};
  // Best-effort cancel: POST /api/chat/:id/cancel sets job.cancelled;
  // execution checks it between steps and aborts. An in-flight Graph /
  // Gemini fetch is not killed mid-flight — the result is dropped instead.
  if (job && job.cancelled) return { reply: "Cancel kar diya — kaam ruk gaya.", cancelled: true };
  switch (action) {
    case "post_now": {
      if (!String(p.topic || "").trim()) return { reply: "Kis topic par post karun? Topic likho — jaise 'Sabr par post karo'." };
      const r = await publishChatPost(p.topic, null);
      if (!r.ok) return { reply: `Post nahi hui: ${r.detail}` };
      return { reply: `Post live ho gayi: "${r.title}"\n${r.permalink}`, result: { postId: r.postId, permalink: r.permalink } };
    }
    case "draft_post": {
      if (!String(p.topic || "").trim()) return { reply: "Kis topic par draft likhun? Topic likho." };
      const td = await generateTitleDescription(`Write a Facebook post about: ${p.topic}.`);
      const title = td.ok ? td.title : p.topic;
      const description = td.ok ? td.description : p.topic;
      const message = composePostText(title, description);
      const draft = store.addDraft({ message, title, description, source: "chat", brief: p.topic });
      store.addAudit({ action: "draft_created", draftId: draft.id, detail: "Text draft (via chat)", result: "pending" });
      return { reply: `Draft save ho gaya:\n"${title}"\n${description}\nDashboard se approve kar do, ya mujhe "publish karo" likho.`, result: { draftId: draft.id } };
    }
    case "schedule_post": {
      if (!String(p.topic || "").trim()) return { reply: "Kis topic par post schedule karun? Topic aur time dono likho." };
      if (!p.when_iso) return { reply: "Time nahi diya — kab schedule karun? Jaise 'kal subah 9 baje'." };
      const sched = validateScheduleTime(p.when_iso);
      if (!sched.ok) return { reply: sched.detail };
      const r = await publishChatPost(p.topic, sched.value);
      if (!r.ok) return { reply: `Schedule nahi hui: ${r.detail}` };
      const when = new Date(sched.value).toLocaleString("en-PK", { timeZone: "Asia/Karachi" });
      return { reply: `Post schedule ho gayi: "${r.title}" — ${when} (PKT) par khud live ho jayegi.`, result: { postId: r.postId, permalink: r.permalink, scheduledTime: sched.value } };
    }
    case "scan_comments": {
      const gate = autoReplyGate();
      if (!gate.ok) return { reply: gate.reply };
      const s = await scanAndReplyCapped(null, job);
      if (!s.ok) return { reply: `Comments check nahi ho sake: ${s.error.message || s.error.code}` };
      if (s.stoppedOnQuota) return { reply: `Gemini quota khatam ho gaya — ${s.replied.length} comment ka jawab de diya, baaki baad mein. Thodi der baad dobara "comments check karo" likho.` };
      if (!s.replied.length) return { reply: s.unanswered.length ? `${s.unanswered.length} comment mile lekin jawab nahi de saka.` : "Koi naya comment nahi mila — sab ka jawab ho chuka hai." };
      const lines = s.replied.map((x) => `• "${(x.comment || "").slice(0, 60)}" → "${(x.reply || "").slice(0, 60)}"`).join("\n");
      return { reply: `${s.replied.length} comment ka jawab de diya:\n${lines}`, result: { replied: s.replied.length } };
    }
    case "show_status": {
      const page = await graph.checkToken();
      const posts = await graph.listPosts(10);
      const ins = posts.ok ? await graph.getInsights((posts.posts || []).slice(0, 10).map((x) => x.id)) : null;
      const un = await listUnanswered();
      const totals = ins && ins.ok ? ins.totals : null;
      const views = totals ? totals.post_media_view : 0;
      const likes = totals ? totals.post_reactions_by_type_total : 0;
      // Delete ki hui posts ki gin-ti (audit log se — ye gin-ti redeploy par
      // reset ho jati hai, is liye sirf ab ki hai). "Kitni post delete kar
      // chuke ho" ka jawab isi se aata hai — warna agent status de deta hai.
      const deletedCount = store.listAudit(200).filter((e) => e.action === "deleted").length;
      return { reply: `Page: ${page.ok ? page.page.name : "Entertaiment Hub"} — ${page.ok ? page.page.fan_count : "?"} followers.\nLatest 10 posts: views ${views}, likes ${likes}, jawab ke muntazir comments: ${un.ok ? un.unanswered.length : "?"}.\nDelete hui posts: ${deletedCount}.\nMode: ${store.settings.mode === "auto" ? "FULL-AUTO" : "approval-first"}, paused: ${store.settings.autoPaused ? "haan" : "nahi"}.` };
    }
    case "show_trends": {
      const sig = await collectPageSignals();
      if (!sig.ok) return { reply: `Trends nahi mil sake: ${sig.error.message || sig.error.code}` };
      const pageTopics = sig.posts.slice(0, 3).map(topicFromPost).filter(Boolean).map((t) => t.topic || t);
      const web = await getWebTrends(config.pageNiche || "entertainment");
      const webList = ((web && web.ok ? web.items : []) || []).slice(0, 3).map((t) => (typeof t === "string" ? t : t.title || t.topic || "")).filter(Boolean);
      const a = pageTopics.length ? `Tumhare Page se:\n${pageTopics.map((t, i) => `${i + 1}. ${t}`).join("\n")}` : "Tumhare Page se koi topic nahi mila.";
      const b = webList.length ? `\nWeb se:\n${webList.map((t, i) => `${i + 1}. ${t}`).join("\n")}` : "";
      return { reply: `${a}${b}` };
    }
    case "suggest_topics": {
      const sig = await collectPageSignals();
      if (!sig.ok) return { reply: `Topics nahi mil sake: ${sig.error.message || sig.error.code}` };
      const g = await generateTopics({ topPosts: sig.posts.slice(0, 5), comments: sig.comments });
      if (!g.ok) return { reply: `Topics nahi ban sake: ${g.reason}` };
      return { reply: `Naye post topics:\n${g.topics.map((t, i) => `${i + 1}. ${t}`).join("\n")}` };
    }
    case "queue_auto": {
      const r = await generateAutoItems(p.count || 3);
      if (!r.ok) return { reply: `Queue nahi ban saki: ${r.detail || r.error}` };
      const titles = r.items.map((it) => `• ${it.title || it.topic}`).join("\n");
      return { reply: `${r.items.length} posts queue ho gayi:\n${titles}\n"Run karo" likho to pehli post abhi live ho jayegi.`, result: { queued: r.items.length } };
    }
    case "run_auto": {
      const r = await runNextAutoItem();
      if (!r.ok) return { reply: `Auto-post nahi hui: ${r.detail || r.error}` };
      const it = r.item || {};
      return { reply: `Auto-post live ho gayi: "${it.title || it.topic}"\n${it.permalinkUrl || ""}`, result: { postId: it.postId, permalink: it.permalinkUrl } };
    }
    case "pause": {
      store.settings.autoPaused = true;
      store.addAudit({ action: "auto_paused", detail: "Paused from chat.", result: "paused" });
      return { reply: "Auto-posting ruk gayi (pause). 'Resume karo' likho to phir shuru ho jayegi." };
    }
    case "resume": {
      store.settings.autoPaused = false;
      store.addAudit({ action: "auto_resumed", detail: "Resumed from chat.", result: "resumed" });
      return { reply: "Auto-posting phir shuru ho gayi." };
    }
    case "edit_post": {
      const post = await findPostByMatch(p.match || "");
      if (!post) return { reply: `Woh post nahi mili — "${p.match || ""}" wali koi post nazar nahi aa rahi.` };
      if (!String(p.title || "").trim() && !String(p.description || "").trim()) return { reply: "Kya likhna hai? Naya title aur description likho." };
      const message = composePostText(p.title, p.description);
      const r = await graph.editPost(post.id, message);
      // QA P2-7: the REST edit pushes edit_failed on failure — the chat
      // edit must too (plus an audit entry, like the REST route).
      if (!r.ok) {
        store.addAudit({ action: "edit_failed", postId: post.id, detail: r.error.message, result: `failed (${r.error.code})` });
        void push.notifyEvent("edit_failed", { detail: r.error.message }).catch(() => {});
        return { reply: `Edit nahi hui: ${r.error.message}` };
      }
      store.addAudit({ action: "edited", postId: post.id, detail: "Post updated (via chat).", result: "edited" });
      void push.notifyEvent("edited", { title: p.title || "" }).catch(() => {});
      return { reply: `Post update ho gayi: "${(p.title || "").slice(0, 80)}"`, result: { postId: post.id } };
    }
    case "delete_old": {
      // "Purani posts delete karo" / "saari delete karo" / "bari bari delete karo"
      // — NO keyword needed. List the OLD posts (created before today in PKT;
      // today's agent posts — the submission proof — are NOT "old" and are
      // protected from bulk delete), then ask for ONE confirmation. On "haan"
      // the pending delete_bulk action deletes them one by one.
      const listed = await listOldPosts();
      if (!listed.ok) return { reply: `Posts nahi mil sake: ${listed.error}` };
      const old = listed.old;
      if (!old.length) return { reply: "Koi purani post nahi mili — sab posts aaj ki hain. Aaj ki kisi post ko delete karna hai to uska naam batao." };
      const ids = old.map((post) => post.id);
      const labels = old.map((post, i) => `${i + 1}. "${(post.message || "").replace(/\s+/g, " ").slice(0, 60)}"`);
      store.setPendingChatAction({ action: "delete_bulk", params: { postIds: ids, labels } });
      const note = listed.todayCount ? `\n(Aaj ki ${listed.todayCount} post is list mein nahi hai — wo submission ke liye hain. Unko delete karna hai to naam batao.)` : "";
      const truncNote = listed.truncated ? `\n(300 se zyada purani posts ho sakti hain — ye delete karne ke baad dobara "purani posts delete karo" likho, baaki ki list aa jayegi.)` : "";
      return { reply: `Ye ${old.length} purani posts hain:\n${labels.join("\n")}\nSab ek ek karke delete kar dun? "Haan" likho to kar dunga, "nahi" likho to nahi karunga.${note}${truncNote}`, result: { postIds: ids } };
    }
    case "delete_bulk": {
      // Runs only after the user confirmed ("haan") a pending delete_bulk.
      // Deletes run in PARALLEL (not one by one) — sequential deletes took
      // 20-50s and the chat timed out at 50s, so the user saw "time out"
      // while the server was still deleting. Parallel takes ~3-5s total.
      const ids = Array.isArray(p.postIds) ? p.postIds : [];
      const labels = Array.isArray(p.labels) ? p.labels : ids.map((id, i) => `${i + 1}. ${id}`);
      if (!ids.length) return { reply: "Delete karne ke liye koi post nahi mili." };
      const done = [], failed = [];
      // Batches of 50 in parallel (not all at once) so a very large bulk
      // delete does not burst hundreds of simultaneous API calls.
      // Cancel is checked between batches (not mid-batch).
      for (let start = 0; start < ids.length; start += 50) {
        if (job && job.cancelled) {
          return { reply: `Cancel kar diya — ${done.length} post delete ho chuki, baaki reh gayi.`, result: { deleted: done.length, failed: failed.length, cancelled: true }, cancelled: true };
        }
        const batchIds = ids.slice(start, start + 50);
        const batchLabels = labels.slice(start, start + 50);
        const results = await Promise.allSettled(batchIds.map((id) => graph.deletePost(id)));
        results.forEach((res, i) => {
          const r = res.status === "fulfilled" ? res.value : { ok: false, error: { message: String((res.reason && res.reason.message) || res.reason || "error") } };
          if (r.ok) { done.push(batchLabels[i] || batchIds[i]); store.addAudit({ action: "deleted", postId: batchIds[i], detail: "Post deleted (bulk, via chat).", result: "deleted" }); }
          else failed.push(`${batchLabels[i] || batchIds[i]} (${(r.error && (r.error.message || r.error.code)) || "error"})`);
        });
      }
      const okPart = done.length ? `${done.length} post delete ho gayi:\n${done.join("\n")}` : "Koi post delete nahi hui.";
      const failPart = failed.length ? `\n${failed.length} nahi hui (Meta ne mana kar diya):\n${failed.join("\n")}\nJo purani posts app ne nahi banayi, unko Business Suite se manually delete karna hoga.` : "";
      // QA P2-7: a fully-failed bulk delete used to push nothing. Now a
      // failure is always reported — as a delete_failed push when nothing
      // was deleted, or as the failed count inside the success push.
      if (failed.length) store.addAudit({ action: "delete_failed", detail: `${failed.length} post(s) delete nahi hui (bulk, via chat).`, result: `failed (${failed.length})` });
      if (done.length) void push.notifyEvent("deleted", { count: done.length, failed: failed.length }).catch(() => {});
      else if (failed.length) void push.notifyEvent("delete_failed", { detail: `${failed.length} post delete nahi hui — Business Suite se manually delete karo.` }).catch(() => {});
      return { reply: `${okPart}${failPart}`, result: { deleted: done.length, failed: failed.length } };
    }
    default:
      return { reply: "Samajh nahi aaya — dobara likho. Jaise: 'Sabr par post karo', 'comments check karo', 'trending dikhao'." };
  }
}

// --- Dashboard chat, streaming (PagePilot, 30 Nov 2026) ---
// POST /api/chat/stream — Server-Sent Events. Same routing + execution as
// POST /api/chat, but with progress events. Events:
//   job    {jobId}                         — emitted first; cancel via POST /api/chat/:id/cancel
//   stage  {stage:"thinking"|"working"|"executing", label}
//   step   {step, total, label, state:"active"|"done"|"failed"}
//   delta  {text}                         — streamed reply text, `answer` actions ONLY, real Gemini streaming
//   result {reply, action, result}        — final reply (single event when streaming is unavailable)
//   error  {error, category, provider, detail, retryAfterSeconds, retryable, rateLimited}
//   done   {jobId}
// NEVER fake streaming: if Gemini streaming is unavailable, the full
// reply is sent as a single `result` (no deltas). Tool actions never get
// deltas. POST /api/chat stays untouched as the fallback.

const CHAT_STEP_LABELS = {
  post_now: ["Title + description likhna", "Facebook par publish karna"],
  draft_post: ["Title + description likhna", "Draft save karna"],
  schedule_post: ["Title + description likhna", "Facebook par schedule karna"],
  scan_comments: ["Comments parhna", "Jawab dena"],
  show_status: ["Page status parhna"],
  show_trends: ["Page data parhna", "Web trends dhoondhna"],
  suggest_topics: ["Topics banana"],
  queue_auto: ["Topics banana", "Queue mein dalna"],
  run_auto: ["Queue se agla post publish karna"],
  pause: ["Pause karna"],
  resume: ["Resume karna"],
  edit_post: ["Post dhoondhna", "Edit karna"],
  delete_post: ["Post dhoondhna"],
  delete_old: ["Purani posts list karna"],
  delete_bulk: ["Posts delete karna"],
  answer: ["Jawab likhna"],
  cancelled: ["Cancel karna"],
};

router.post("/chat/stream", async (req, res) => {
  const message = String((req.body && req.body.message) || "").trim();
  if (!message) return sendErr(res, 400, { error: "empty_message", category: "validation", provider: "system", detail: "Message is empty." });
  const history = Array.isArray(req.body && req.body.history) ? req.body.history.slice(-6) : [];
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  const jobId = `chat-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const job = store.registerJob(jobId);
  const cancelledErr = () => ({ error: "cancelled", category: "server", provider: "system", detail: "Chat job cancelled.", retryAfterSeconds: null, retryable: false, rateLimited: false });
  const send = (event, data) => {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    } catch (e) { /* client gone */ }
  };
  const isCancelled = () => !!(job && job.cancelled);
  const finish = () => {
    send("done", { jobId });
    try {
      res.end();
    } catch (e) { /* already closed */ }
    store.removeJob(jobId);
  };
  // Client abort is the primary cancel (serverless caveat: the in-memory
  // flag only lives in this instance — closing the connection stops the
  // stream, and the flag stops work between steps). NOTE: listen on the
  // RESPONSE close, not the request close — req 'close' fires as soon as
  // the small POST body is received, which would cancel every stream
  // immediately. res 'close' fires when the client disconnects (or after
  // res.end, when the job is already removed — harmless).
  res.on("close", () => { store.cancelJob(jobId); });
  send("job", { jobId });
  try {
    send("stage", { stage: "thinking", label: "Samajh raha hoon..." });
    // Pending confirmation ("haan"/"nahi") — same rule as POST /api/chat,
    // in-memory pending only (the stateless history fallback stays on
    // POST /api/chat).
    const pending = store.getPendingChatAction();
    const yes = isPureApproval(message);
    const no = /^(nahi|nahin|no|ruko|cancel|mat karo|rehne do|ruk jao)\b/i.test(message);
    if (pending && (yes || no)) {
      store.clearPendingChatAction();
      if (no) {
        send("result", { reply: "Theek hai, nahi kiya — woh post waisi hi hai.", action: "cancelled", result: null });
        return finish();
      }
      send("stage", { stage: "executing", label: "Kar raha hoon..." });
      if (pending.action === "delete_post") {
        const r = await graph.deletePost(pending.params.postId);
        if (isCancelled()) {
          send("error", cancelledErr());
          return finish();
        }
        if (!r.ok) {
          // QA P2-7: chat single-delete failures push like the REST ones do.
          store.addAudit({ action: "delete_failed", postId: pending.params.postId, detail: r.error.message, result: `failed (${r.error.code})` });
          void push.notifyEvent("delete_failed", { detail: r.error.message }).catch(() => {});
          send("result", { reply: `Delete nahi hui: ${r.error.message} — Business Suite se manually delete kar do.`, action: "delete_post", result: null });
          return finish();
        }
        store.addAudit({ action: "deleted", postId: pending.params.postId, detail: "Post deleted (via chat).", result: "deleted" });
        void push.notifyEvent("deleted", { count: 1 }).catch(() => {});
        send("result", { reply: "Post delete ho gayi.", action: "delete_post", result: { postId: pending.params.postId } });
        return finish();
      }
      const done = await executeChatAction(pending.action, pending.params, job);
      if (isCancelled() || done.cancelled) {
        send("error", cancelledErr());
        return finish();
      }
      send("result", { reply: done.reply, action: pending.action, result: done.result || null });
      return finish();
    }
    if (isCancelled()) {
      send("error", cancelledErr());
      return finish();
    }
    const nowIso = new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString().replace("Z", "+05:00");
    const g = await generateChatAction(message, nowIso, history);
    if (isCancelled()) {
      send("error", cancelledErr());
      return finish();
    }
    if (!g.ok) {
      send("error", normalizeGemini(g));
      return finish();
    }
    const action = g.action;
    const params = g.params || {};
    // delete_post always asks first (same as POST /api/chat).
    if (action === "delete_post") {
      send("stage", { stage: "working", label: "Post dhoondh raha hoon..." });
      const post = await findPostByMatch(params.match || "");
      if (!post) {
        send("result", { reply: `Woh post nahi mili — "${params.match || ""}" wali koi post nazar nahi aa rahi.`, action, result: null });
        return finish();
      }
      store.setPendingChatAction({ action, params: { postId: post.id, match: params.match } });
      send("result", { reply: `Yeh post delete kar dun?\n"${(post.message || "").slice(0, 120)}"\n"Haan" likho to delete kar dunga, "nahi" likho to nahi karunga.`, action, result: { postId: post.id } });
      return finish();
    }
    if (action === "answer") {
      send("stage", { stage: "working", label: "Jawab likh raha hoon..." });
      send("step", { step: 1, total: 1, label: "Jawab likhna", state: "active" });
      let streamed = "";
      let gotDelta = false;
      const s = await generateChatAnswerStream(message, history, (piece) => {
        gotDelta = true;
        streamed += piece;
        send("delta", { text: piece });
      });
      if (isCancelled()) {
        send("error", cancelledErr());
        return finish();
      }
      send("step", { step: 1, total: 1, label: "Jawab likhna", state: "done" });
      if (s.ok) {
        send("result", { reply: s.text, action, result: null });
        return finish();
      }
      // Streaming unavailable — full reply as ONE result, no fake deltas.
      // (If some deltas already arrived, the partial text is the reply and
      // the stream error is flagged honestly.)
      send("result", {
        reply: gotDelta ? streamed : (g.reply || params.text || "Samajh nahi aaya — dobara likho."),
        action,
        result: null,
        streamFallback: true,
        ...(gotDelta ? { streamIncomplete: true, streamError: s.reason } : { streamError: s.reason }),
      });
      return finish();
    }
    // Tool action: stage + step events as execution progresses; steps
    // complete ONLY after the execution returns successfully.
    const labels = CHAT_STEP_LABELS[action] || ["Kaam kar raha hoon"];
    send("stage", { stage: "executing", label: `Executing: ${action}` });
    send("step", { step: 1, total: labels.length, label: labels[0], state: "active" });
    const done = await executeChatAction(action, params, job);
    if (isCancelled() || done.cancelled) {
      send("step", { step: 1, total: labels.length, label: labels[0], state: "failed" });
      send("error", cancelledErr());
      return finish();
    }
    labels.forEach((label, i) => send("step", { step: i + 1, total: labels.length, label, state: "done" }));
    send("result", { reply: done.reply, action, result: done.result || null });
    return finish();
  } catch (e) {
    send("error", { error: "server_error", category: "server", provider: "system", detail: (e && e.message) || "Chat stream failed.", retryAfterSeconds: null, retryable: true, rateLimited: false });
    return finish();
  }
});

// Best-effort cancel for a streaming chat job. Sets the in-memory flag;
// execution checks it between steps and aborts. Serverless caveat: the
// flag lives in this instance only, and an in-flight Graph/Gemini fetch
// is not killed mid-flight — closing the SSE connection is the primary
// cancel. Returns {ok, cancelled} — cancelled:false means no running job
// with that id (it may already have finished).
router.post("/chat/:id/cancel", (req, res) => {
  const cancelled = store.cancelJob(req.params.id);
  res.json({
    ok: true,
    cancelled,
    id: req.params.id,
    note: cancelled
      ? "Cancel requested — the job stops between steps; close the stream to stop it immediately."
      : "No running chat job with that id (it may have finished already).",
  });
});

router.post("/chat", async (req, res) => {
  const message = String((req.body && req.body.message) || "").trim();
  if (!message) return sendErr(res, 400, { error: "empty_message", category: "validation", provider: "system", detail: "Message is empty." });
  // Yaaddasht: dashboard pehle wali baat-cheet (last 6 messages) bhejta hai.
  const history = Array.isArray(req.body && req.body.history) ? req.body.history.slice(-6) : [];
  const lastAgent = [...history].reverse().find((h) => h && h.who === "agent" && typeof h.text === "string");
  // Pending confirmation? ("haan" executes, "nahi" cancels.) — "ek-ek karke
  // delete kar do" bhi confirmation hai (isPureApproval), sirf shuru wala
  // lafz nahi. Agar message mein post ka naam/caption hai to wo specific
  // delete hai, confirmation nahi.
  const pending = store.getPendingChatAction();
  const yes = isPureApproval(message);
  const no = /^(nahi|nahin|no|ruko|cancel|mat karo|rehne do|ruk jao)\b/i.test(message);
  if (pending && (yes || no)) {
    store.clearPendingChatAction();
    if (no) return res.json({ ok: true, reply: "Theek hai, nahi kiya — woh post waisi hi hai.", action: "cancelled" });
    if (pending.action === "delete_post") {
      const r = await graph.deletePost(pending.params.postId);
      // QA P2-7: chat single-delete failures push like the REST ones do.
      if (!r.ok) {
        store.addAudit({ action: "delete_failed", postId: pending.params.postId, detail: r.error.message, result: `failed (${r.error.code})` });
        void push.notifyEvent("delete_failed", { detail: r.error.message }).catch(() => {});
        return res.json({ ok: true, reply: `Delete nahi hui: ${r.error.message} — Business Suite se manually delete kar do.`, action: "delete_post" });
      }
      store.addAudit({ action: "deleted", postId: pending.params.postId, detail: "Post deleted (via chat).", result: "deleted" });
      void push.notifyEvent("deleted", { count: 1 }).catch(() => {});
      return res.json({ ok: true, reply: "Post delete ho gayi.", action: "delete_post", result: { postId: pending.params.postId } });
    }
    const done = await executeChatAction(pending.action, pending.params);
    return res.json({ ok: true, reply: done.reply, action: pending.action, result: done.result || null });
  }
  // Stateless confirmation: in-memory pending serverless instances ke beech
  // nahi rehta, is liye history se samjho. Agar agent ne abhi purani posts
  // ki list dikhayi thi aur user khaali "haan / kar do / ek-ek karke delete
  // kar do" keh raha hai, to list wali posts dobara nikaal kar ek-ek karke
  // delete karo. Agar agent ne ek post ke liye poocha tha ("Yeh post delete
  // kar dun?") to usi post ko dhoondh kar delete karo.
  if (!pending && yes && lastAgent) {
    if (/purani posts hain/i.test(lastAgent.text)) {
      const listed = await listOldPosts();
      if (!listed.ok) return res.json({ ok: true, reply: `Posts ki list nahi mil saki: ${listed.error}`, action: "delete_bulk" });
      if (!listed.old.length) return res.json({ ok: true, reply: "Ab koi purani post nahi mili — sab delete ho chuki hain ya aaj ki hain.", action: "delete_bulk" });
      const ids = listed.old.map((p) => p.id);
      const labels = listed.old.map((p, i) => `${i + 1}. "${(p.message || "").replace(/\s+/g, " ").slice(0, 60)}"`);
      const done = await executeChatAction("delete_bulk", { postIds: ids, labels });
      return res.json({ ok: true, reply: done.reply, action: "delete_bulk", result: done.result || null });
    }
    if (/delete kar dun\?/i.test(lastAgent.text)) {
      const m = lastAgent.text.match(/"([^"]{5,120})"/);
      const post = m ? await findPostByMatch(m[1]) : null;
      if (!post) return res.json({ ok: true, reply: "Woh post ab nahi mili — shayad pehle hi delete ho gayi.", action: "delete_post" });
      const r = await graph.deletePost(post.id);
      // QA P2-7: chat single-delete failures push like the REST ones do.
      if (!r.ok) {
        store.addAudit({ action: "delete_failed", postId: post.id, detail: r.error.message, result: `failed (${r.error.code})` });
        void push.notifyEvent("delete_failed", { detail: r.error.message }).catch(() => {});
        return res.json({ ok: true, reply: `Delete nahi hui: ${r.error.message} — Business Suite se manually delete kar do.`, action: "delete_post" });
      }
      store.addAudit({ action: "deleted", postId: post.id, detail: "Post deleted (via chat).", result: "deleted" });
      void push.notifyEvent("deleted", { count: 1 }).catch(() => {});
      return res.json({ ok: true, reply: "Post delete ho gayi.", action: "delete_post", result: { postId: post.id } });
    }
  }
  // Agar user "haan delete karo" keh raha hai lekin na pending hai na list
  // dikhi (jaise timeout ke baad), to Gemini ko khud se "delete ho rahi
  // hain" kehne mat do — asal haal check karo: purani posts abhi bhi hain
  // ya delete ho gayi? Sach batao, aur agar bachi hain to dobara poochho.
  const mentionsDelete = /delete|delte|mita|hata/i.test(message);
  if (!pending && yes && mentionsDelete && lastAgent && !/purani posts hain|delete kar dun\?/i.test(lastAgent.text)) {
    const listed = await listOldPosts();
    if (!listed.ok) return res.json({ ok: true, reply: `Posts ki list nahi mil saki: ${listed.error}`, action: "answer" });
    if (!listed.old.length) return res.json({ ok: true, reply: "Koi purani post nahi bachi — sab delete ho chuki hain.", action: "answer" });
    const ids = listed.old.map((p) => p.id);
    const labels = listed.old.map((p, i) => `${i + 1}. "${(p.message || "").replace(/\s+/g, " ").slice(0, 60)}"`);
    store.setPendingChatAction({ action: "delete_bulk", params: { postIds: ids, labels } });
    return res.json({ ok: true, reply: `Abhi bhi ${listed.old.length} purani posts hain (delete nahi hui):\n${labels.join("\n")}\nSab ek ek karke delete kar dun? "Haan" likho to kar dunga.`, action: "delete_old", result: { postIds: ids } });
  }
  const nowIso = new Date(Date.now() + 5 * 60 * 60 * 1000).toISOString().replace("Z", "+05:00");
  const g = await generateChatAction(message, nowIso, history);
  if (!g.ok) return failGemini(res, g, 503, { reply: "Gemini se baat nahi ho rahi — thodi der baad phir likho." });
  const action = g.action;
  const params = g.params || {};
  if (action === "delete_post") {
    const post = await findPostByMatch(params.match || "");
    if (!post) return res.json({ ok: true, reply: `Woh post nahi mili — "${params.match || ""}" wali koi post nazar nahi aa rahi.`, action });
    store.setPendingChatAction({ action, params: { postId: post.id, match: params.match } });
    return res.json({ ok: true, reply: `Yeh post delete kar dun?\n"${(post.message || "").slice(0, 120)}"\n"Haan" likho to delete kar dunga, "nahi" likho to nahi karunga.`, action, result: { postId: post.id } });
  }
  if (action === "answer") return res.json({ ok: true, reply: g.reply || params.text || "Samajh nahi aaya — dobara likho.", action });
  const done = await executeChatAction(action, params);
  res.json({ ok: true, reply: done.reply, action, result: done.result || null });
});

// --- Webhook subscription (comment auto-reply, no scan tap) ---
// The Meta app's Webhooks product must be configured first (callback URL
// https://facebook-automation-agent-two.vercel.app/webhook + the
// WEBHOOK_VERIFY_TOKEN from Vercel env, in the Meta app dashboard); these
// routes only subscribe / check the Page itself.

router.post("/webhook/subscribe", async (req, res) => {
  const r = await graph.subscribeApp();
  if (!r.ok) return failGraph(res, r);
  store.addAudit({ action: "webhook_subscribed", detail: "Page subscribed to feed webhook (comments).", result: "subscribed" });
  res.json({ ok: true, subscribed: r.subscribed, webhookConfigured: Boolean(config.webhookVerifyToken) });
});

router.get("/webhook/status", async (req, res) => {
  const r = await graph.getSubscribedApps();
  if (!r.ok) return failGraph(res, r);
  res.json({ ok: true, webhookConfigured: Boolean(config.webhookVerifyToken), subscribedApps: r.apps });
});

module.exports = router;
