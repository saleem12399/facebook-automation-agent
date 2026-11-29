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
const { generateCaption, generateTopics, generateTitleDescription, generateCommentReply, generateChatAction } = require("./gemini");
const { getWebTrends } = require("./trends");
const { listUnanswered, replyToComment, scanAndReply } = require("./commentReply");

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

function requireAdmin(req, res, next) {
  if (!config.adminToken) {
    return res.status(503).json({ ok: false, error: "admin_not_configured" });
  }
  const token = req.headers["x-admin-token"] || req.query.token || "";
  if (token.length !== config.adminToken.length || token !== config.adminToken) {
    return res.status(401).json({ ok: false, error: "unauthorized" });
  }
  next();
}

router.use(requireAdmin);

// --- Phase 2: Page + token health (T16 drill lives here) ---

router.get("/page", async (req, res) => {
  const r = await graph.checkToken();
  if (!r.ok) return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message });
  res.json({ ok: true, page: r.page, rateUsage: r.rateUsage || null });
});

// --- Phase 3: Read + Analyze ---

router.get("/posts", async (req, res) => {
  const limit = Math.min(parseInt(req.query.limit || "25", 10) || 25, 50);
  const r = await graph.listPosts(limit);
  if (!r.ok) return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message, rateLimited: r.rateLimited || false });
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
  if (!r.ok) return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message });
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
  if (!postsR.ok) return res.status(503).json({ ok: false, error: postsR.error.code, detail: postsR.error.message });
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
  if (!r.ok) return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message });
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
  if (!r.ok) return res.status(503).json({ ok: false, error: r.reason });
  res.json({ ok: true, caption: r.text, model: r.model });
});

// Title + description for a post (owner confirmation 28 Nov ~17:24 PKT):
// Gemini writes both; the dashboard fills the compose form with them, and
// the agent publishes WITH them (and can edit them back in later).
router.post("/titles", async (req, res) => {
  const brief = (req.body && req.body.brief) || "";
  const r = await generateTitleDescription(brief);
  if (!r.ok) return res.status(503).json({ ok: false, error: r.reason });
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
  if (!message) return res.status(400).json({ ok: false, error: "empty_message", detail: "Write a title + description (or the post text) first." });
  if (photoUrl && !/^https?:\/\//i.test(photoUrl)) return res.status(400).json({ ok: false, error: "bad_photo_url", detail: "Photo URL must start with http:// or https://." });
  const sched = validateScheduleTime(body.scheduledTime || null);
  if (!sched.ok) return res.status(400).json({ ok: false, error: sched.error, detail: sched.detail });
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
  if (!message) return res.status(400).json({ ok: false, error: "empty_message", detail: "Write a title + description first." });
  const imageData = String(body.imageData || "").trim();
  if (!imageData) return res.status(400).json({ ok: false, error: "empty_image", detail: "Choose a photo first." });
  const match = imageData.match(/^data:(image\/(?:jpe?g|png|webp|gif));base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return res.status(400).json({ ok: false, error: "bad_image", detail: "Photo must be a JPEG, PNG, WebP or GIF image." });
  const mimeType = match[1].replace("image/jpg", "image/jpeg");
  const buffer = Buffer.from(match[2], "base64");
  if (buffer.length > 8 * 1024 * 1024) return res.status(400).json({ ok: false, error: "image_too_large", detail: "Photo must be under 8 MB." });
  const filename = (String(body.filename || "photo.jpg").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "photo.jpg");
  const r = await graph.publishPhotoFile(buffer, mimeType, filename, message);
  if (!r.ok) {
    store.addAudit({ action: "upload_failed", detail: r.error.message, result: `failed (${r.error.code})` });
    return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message, rateLimited: r.rateLimited || false });
  }
  const postId = r.data.id || null;
  const permalink = postId ? `https://www.facebook.com/${postId}` : "";
  store.recordAgentPost({ postId, draftId: null, permalinkUrl: permalink });
  store.addAudit({ action: "photo_uploaded", postId, detail: `Photo uploaded from phone (${filename}) and published.`, result: "published" });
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
  if (!title && !description) return res.status(400).json({ ok: false, error: "empty_message", detail: "Write a title + description first." });
  if (!req.file || !req.file.buffer || !req.file.buffer.length) return res.status(400).json({ ok: false, error: "empty_video", detail: "Choose a video first." });
  const filename = (String(req.file.originalname || "video.mp4").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "video.mp4");
  const r = await graph.publishVideoFile(req.file.buffer, req.file.mimetype || "video/mp4", filename, title, description);
  if (!r.ok) {
    store.addAudit({ action: "upload_failed", detail: r.error.message, result: `failed (${r.error.code})` });
    return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message, rateLimited: r.rateLimited || false });
  }
  const videoId = r.data.id || null;
  const permalink = videoId ? `https://www.facebook.com/${videoId}` : "";
  store.recordAgentPost({ postId: videoId, draftId: null, permalinkUrl: permalink });
  store.addAudit({ action: "video_uploaded", postId: videoId, detail: `Video uploaded from phone (${filename}) and published.`, result: "published" });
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
  if (!draft) return res.status(404).json({ ok: false, error: "draft_not_found" });
  if (draft.status !== "pending") return res.json({ ok: true, draft, note: "already_decided" });
  if (!store.settings.agentEnabled) return res.status(503).json({ ok: false, error: "agent_disabled" });

  const body = req.body || {};
  // "Publish now" always wins over a draft's stored schedule time.
  let scheduleAt = draft.scheduledTime || null;
  if (body.scheduleAt) {
    const sched = validateScheduleTime(body.scheduleAt);
    if (!sched.ok) return res.status(400).json({ ok: false, error: sched.error, detail: sched.detail });
    scheduleAt = sched.value;
  }
  const action = body.action === "now" ? "now" : (body.action === "schedule" || scheduleAt ? "schedule" : "now");
  if (action === "now") scheduleAt = null;
  if (action === "schedule" && !scheduleAt) {
    return res.status(400).json({ ok: false, error: "no_schedule_time", detail: "Pick a schedule time first." });
  }

  const r = draft.type === "photo"
    ? await graph.publishPhoto(draft.photoUrl, draft.message, action === "schedule" ? scheduleAt : null)
    : await graph.publishText(draft.message, action === "schedule" ? scheduleAt : null);

  if (!r.ok) {
    // Token not wired yet: keep the draft PENDING so it can be approved
    // after the parent sets PAGE_ACCESS_TOKEN — do not burn the draft.
    if (r.error.code === "page_token_missing" || r.error.code === "page_not_configured") {
      return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message + " Set it in Vercel env vars, redeploy, then approve again — this draft is still pending.", draft });
    }
    store.setDraftStatus(draft.id, "failed", { error: `${r.error.code}: ${r.error.message}` });
    store.addAudit({ action: action === "schedule" ? "schedule_failed" : "publish_failed", draftId: draft.id, detail: r.error.message, result: `failed (${r.error.code})` });
    return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message, rateLimited: r.rateLimited || false, draft: store.getDraft(draft.id) });
  }
  const postId = r.data.id || null;
  const permalink = postId ? `https://www.facebook.com/${postId}` : "";
  if (action === "schedule") {
    store.setDraftStatus(draft.id, "scheduled", { postId, permalinkUrl: permalink });
    store.addAudit({ action: "scheduled", draftId: draft.id, postId, detail: `Scheduled for ${scheduleAt}`, result: "scheduled" });
  } else {
    store.setDraftStatus(draft.id, "published", { postId, permalinkUrl: permalink });
    store.recordAgentPost({ postId, draftId: draft.id, permalinkUrl: permalink });
    store.addAudit({ action: "published", draftId: draft.id, postId, detail: draft.type === "photo" ? "Photo post published" : "Text post published", result: "published" });
  }
  res.json({ ok: true, draft: store.getDraft(draft.id) });
});

router.post("/drafts/:id/reject", (req, res) => {
  const draft = store.getDraft(req.params.id);
  if (!draft) return res.status(404).json({ ok: false, error: "draft_not_found" });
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
  if (!sig.ok) return res.status(503).json({ ok: false, error: sig.error.code, detail: sig.error.message });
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
  if (!q) return res.status(400).json({ ok: false, error: "empty_query" });
  const sig = await collectPageSignals();
  if (!sig.ok) return res.status(503).json({ ok: false, error: sig.error.code, detail: sig.error.message });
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
  if (!sig.ok) return res.status(503).json({ ok: false, error: sig.error.code, detail: sig.error.message });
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
  if (!page.ok) return res.status(503).json({ ok: false, error: page.error.code, detail: page.error.message });
  const posts = await graph.listPosts(10);
  if (!posts.ok) return res.status(503).json({ ok: false, error: posts.error.code, detail: posts.error.message });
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

// --- Full-auto engine (owner Page) ---

router.get("/auto/queue", (req, res) => {
  res.json({ ok: true, mode: store.settings.mode, autoPaused: store.settings.autoPaused, queue: store.listAutoQueue(50) });
});

router.post("/auto/queue", (req, res) => {
  const body = req.body || {};
  const title = String(body.title || "").trim();
  const description = String(body.description || "").trim();
  const caption = String(body.caption || "").trim() || composePostText(title, description);
  if (!caption && !String(body.topic || "").trim()) return res.status(400).json({ ok: false, error: "empty_item", detail: "Give a topic or a title + description." });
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
  if (!item) return res.status(404).json({ ok: false, error: "item_not_found" });
  if (item.status === "posted") return res.status(409).json({ ok: false, error: "already_posted", detail: "Already posted — remove it from Facebook instead." });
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
  if (!r.ok) return res.status(503).json({ ok: false, error: r.error, detail: r.detail });
  res.json({ ok: true, items: r.items });
});

// Run one auto-post cycle: publish the next queued item, no approval.
// Shared by POST /api/auto/run and the dashboard chat ("run karo").
// Guards: agent off, mode not auto, kill switch on, empty queue — all fail
// WITHOUT posting anything. Returns {ok, item} or
// {ok:false, error, detail, rateLimited, item}.
async function runNextAutoItem() {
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
    if (r.error.code === "page_token_missing" || r.error.code === "page_not_configured") {
      return { ok: false, error: r.error.code, detail: r.error.message + " Set it in Vercel env vars, redeploy, then run again — this item is still queued.", item };
    }
    store.setAutoItemStatus(item.id, "failed", { error: `${r.error.code}: ${r.error.message}` });
    store.addAudit({ action: "auto_post_failed", detail: r.error.message, result: `failed (${r.error.code})` });
    return { ok: false, error: r.error.code, detail: r.error.message, rateLimited: r.rateLimited || false, item: store.getAutoItem(item.id) };
  }
  const postId = r.data.id || null;
  const permalink = postId ? `https://www.facebook.com/${postId}` : "";
  store.setAutoItemStatus(item.id, "posted", { postId, permalinkUrl: permalink });
  store.recordAgentPost({ postId, draftId: null, permalinkUrl: permalink });
  store.addAudit({ action: "auto_posted", postId, detail: `Auto-posted (${item.kind}): ${caption.slice(0, 80)}`, result: "posted" });
  return { ok: true, item: store.getAutoItem(item.id) };
}

router.post("/auto/run", async (req, res) => {
  const r = await runNextAutoItem();
  if (!r.ok) {
    const status = r.error === "mode_approval" || r.error === "queue_empty" ? 400 : 503;
    const body = { ok: false, error: r.error };
    if (r.detail) body.detail = r.detail;
    if (r.rateLimited) body.rateLimited = true;
    if (r.item) body.item = r.item;
    return res.status(status).json(body);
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
  if (!message) return res.status(400).json({ ok: false, error: "empty_message" });
  const postId = req.params.id;
  const r = await graph.editPost(postId, message);
  if (!r.ok) {
    store.addAudit({ action: "edit_failed", postId, detail: r.error.message, result: `failed (${r.error.code})` });
    return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message, note: store.isAgentPost(postId) ? "" : "This post was not created by the agent — Meta only allows editing app-created posts." });
  }
  store.addAudit({ action: "edited", postId, detail: title ? `Post updated with new title: "${title.slice(0, 60)}".` : "Post text updated.", result: "edited" });
  res.json({ ok: true, postId, success: r.data.success !== undefined ? r.data.success : true });
});

// Delete via API is restricted — a refusal is returned honestly with
// Meta's own error code; the fallback is manual delete in Business Suite.
router.delete("/posts/:id", async (req, res) => {
  const postId = req.params.id;
  const r = await graph.deletePost(postId);
  if (!r.ok) {
    store.addAudit({ action: "delete_failed", postId, detail: r.error.message, result: `failed (${r.error.code}) — fallback: delete manually in Business Suite` });
    return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message, fallback: "Delete this post manually in Business Suite." });
  }
  store.addAudit({ action: "deleted", postId, detail: "Post deleted via API.", result: "deleted" });
  res.json({ ok: true, postId, success: r.data.success !== undefined ? r.data.success : true });
});

router.get("/posts/:id/comments", async (req, res) => {
  const r = await graph.listComments(req.params.id, 25);
  if (!r.ok) return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message });
  res.json({ ok: true, comments: r.comments });
});

router.post("/comments/:id/reply", async (req, res) => {
  const message = String((req.body && req.body.message) || "").trim();
  if (!message) return res.status(400).json({ ok: false, error: "empty_message" });
  const r = await graph.replyComment(req.params.id, message);
  if (!r.ok) return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message });
  store.markCommentReplied(req.params.id, r.data.id || null, message);
  store.addAudit({ action: "comment_replied", postId: null, detail: `Replied to comment ${req.params.id}.`, result: "replied" });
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
router.post("/comments/scan", async (req, res) => {
  const dryRun = (req.body && req.body.dryRun) === true || req.query.dryRun === "true";
  const l = await listUnanswered();
  if (!l.ok) return res.status(503).json({ ok: false, error: l.error.code, detail: l.error.message });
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
  const s = await scanAndReply(unanswered);
  if (!s.ok) return res.status(503).json({ ok: false, error: s.error.code, detail: s.error.message });
  res.json({ ok: true, mode: "auto", autoReply: true, scanned: s.unanswered.length, replied: s.replied, skipped: s.skipped, note: s.replied.length ? `${s.replied.length} comment(s) auto-replied (each is in the audit log with the comment it answered).` : "No unanswered comments found." });
});

router.post("/comments/:id/hide", async (req, res) => {
  const hidden = (req.body && req.body.hidden) !== false;
  const r = await graph.hideComment(req.params.id, hidden);
  if (!r.ok) return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message });
  store.addAudit({ action: hidden ? "comment_hidden" : "comment_unhidden", detail: `Comment ${req.params.id} ${hidden ? "hidden" : "unhidden"}.`, result: "done" });
  res.json({ ok: true, commentId: req.params.id, hidden });
});

router.delete("/comments/:id", async (req, res) => {
  const r = await graph.deleteComment(req.params.id);
  if (!r.ok) return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message });
  store.addAudit({ action: "comment_deleted", detail: `Comment ${req.params.id} deleted.`, result: "deleted" });
  res.json({ ok: true, commentId: req.params.id });
});

// --- Videos: performance, not playback ---
// The agent lists the Page's videos and reads their PERFORMANCE (views,
// avg watch time via insights). It does NOT play/watch video like a human
// — the Graph API has no such capability. The dashboard states this.

router.get("/videos", async (req, res) => {
  const r = await graph.listVideos(25);
  if (!r.ok) return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message });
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
  if (!r.ok) return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message, note: "Needs the pages_messaging permission." });
  res.json({ ok: true, conversations: r.conversations, note: "Metadata only (who + when + unread count) — message content is not opened here." });
});

// --- Reels (experimental — live test pending) ---
// Reels publish via /video_reels (start -> upload bytes -> finish).
// Reels CANNOT be read/updated/deleted via API afterwards (Meta rule).

router.post("/reels", async (req, res) => {
  const body = req.body || {};
  const videoUrl = String(body.videoUrl || "").trim();
  const description = String(body.description || "").trim();
  if (!videoUrl || !/^https?:\/\//i.test(videoUrl)) return res.status(400).json({ ok: false, error: "bad_video_url", detail: "Give a public https:// video URL (9:16, 3–90 seconds)." });
  const r = await graph.publishReel(videoUrl, description);
  if (!r.ok) {
    store.addAudit({ action: "reel_failed", detail: r.error.message, result: `failed (${r.error.code})` });
    return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message });
  }
  store.addAudit({ action: "reel_published", postId: r.data.video_id || null, detail: "Reel published (video_id returned; Reels cannot be read back via API).", result: "published" });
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
  if (!r.ok) return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message });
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
  if (!r.ok) return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message });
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
      return { ok: false, detail: `${r.error.message} Page token set karo, phir dobara likho — draft save hai.` };
    }
    store.setDraftStatus(draft.id, "failed", { error: `${r.error.code}: ${r.error.message}` });
    store.addAudit({ action: scheduleAt ? "schedule_failed" : "publish_failed", draftId: draft.id, detail: r.error.message, result: `failed (${r.error.code})` });
    return { ok: false, detail: r.error.message };
  }
  const postId = r.data.id || null;
  const permalink = postId ? `https://www.facebook.com/${postId}` : "";
  if (scheduleAt) {
    store.setDraftStatus(draft.id, "scheduled", { postId, permalinkUrl: permalink });
    store.addAudit({ action: "scheduled", draftId: draft.id, postId, detail: `Scheduled for ${scheduleAt} (via chat)`, result: "scheduled" });
  } else {
    store.setDraftStatus(draft.id, "published", { postId, permalinkUrl: permalink });
    store.recordAgentPost({ postId, draftId: draft.id, permalinkUrl: permalink });
    store.addAudit({ action: "published", draftId: draft.id, postId, detail: "Text post published (via chat)", result: "published" });
  }
  return { ok: true, postId, permalink, title };
}

async function executeChatAction(action, params) {
  const p = params || {};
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
      const s = await scanAndReply();
      if (!s.ok) return { reply: `Comments check nahi ho sake: ${s.error.message || s.error.code}` };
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
      if (!r.ok) return { reply: `Edit nahi hui: ${r.error.message}` };
      store.addAudit({ action: "edited", postId: post.id, detail: "Post updated (via chat).", result: "edited" });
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
      for (let start = 0; start < ids.length; start += 50) {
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
      return { reply: `${okPart}${failPart}`, result: { deleted: done.length, failed: failed.length } };
    }
    default:
      return { reply: "Samajh nahi aaya — dobara likho. Jaise: 'Sabr par post karo', 'comments check karo', 'trending dikhao'." };
  }
}

router.post("/chat", async (req, res) => {
  const message = String((req.body && req.body.message) || "").trim();
  if (!message) return res.status(400).json({ ok: false, error: "empty_message" });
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
      if (!r.ok) return res.json({ ok: true, reply: `Delete nahi hui: ${r.error.message} — Business Suite se manually delete kar do.`, action: "delete_post" });
      store.addAudit({ action: "deleted", postId: pending.params.postId, detail: "Post deleted (via chat).", result: "deleted" });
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
      if (!r.ok) return res.json({ ok: true, reply: `Delete nahi hui: ${r.error.message} — Business Suite se manually delete kar do.`, action: "delete_post" });
      store.addAudit({ action: "deleted", postId: post.id, detail: "Post deleted (via chat).", result: "deleted" });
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
  if (!g.ok) return res.status(503).json({ ok: false, error: g.reason, reply: "Gemini se baat nahi ho rahi — thodi der baad phir likho." });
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
  if (!r.ok) return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message });
  store.addAudit({ action: "webhook_subscribed", detail: "Page subscribed to feed webhook (comments).", result: "subscribed" });
  res.json({ ok: true, subscribed: r.subscribed, webhookConfigured: Boolean(config.webhookVerifyToken) });
});

router.get("/webhook/status", async (req, res) => {
  const r = await graph.getSubscribedApps();
  if (!r.ok) return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message });
  res.json({ ok: true, webhookConfigured: Boolean(config.webhookVerifyToken), subscribedApps: r.apps });
});

module.exports = router;
