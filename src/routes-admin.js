// Admin API routes (dashboard backend) — Phases 2–5.
// All routes except /health need the admin token (x-admin-token header or
// ?token=). The token lives in Vercel env only. Nothing here ever returns
// a key or token value.
//
// APPROVAL-FIRST (hard rule): nothing is published, edited or deleted on
// Facebook except through POST /drafts/:id/approve (publish) or the
// explicit edit/delete endpoints below — and every one of those is an
// explicit admin tap on the exact text shown in the dashboard. There is no
// full-auto mode in this MVP.

const express = require("express");
const config = require("./config");
const store = require("./store");
const graph = require("./graph");
const { generateCaption } = require("./gemini");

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
  const posts = (r.posts || []).map((p) => ({
    ...p,
    engagement: {
      likes: p.likes?.summary?.total_count || 0,
      comments: p.comments?.summary?.total_count || 0,
      shares: p.shares?.count || 0,
    },
    isAgentPost: store.isAgentPost(p.id),
  }));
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
  const postsR = await graph.listPosts(50);
  if (!postsR.ok) return res.status(503).json({ ok: false, error: postsR.error.code, detail: postsR.error.message });
  const posts = postsR.posts || [];
  let totalLikes = 0, totalComments = 0, totalShares = 0;
  const ranked = posts.map((p) => {
    const likes = p.likes?.summary?.total_count || 0;
    const comments = p.comments?.summary?.total_count || 0;
    const shares = p.shares?.count || 0;
    totalLikes += likes; totalComments += comments; totalShares += shares;
    return { id: p.id, message: p.message || "", created_time: p.created_time, permalink_url: p.permalink_url || "", likes, comments, shares, engagement: likes + comments + shares };
  }).sort((a, b) => b.engagement - a.engagement);
  const insightsR = await graph.getPageInsights();
  res.json({
    ok: true,
    totals: { posts: posts.length, likes: totalLikes, comments: totalComments, shares: totalShares, engagement: totalLikes + totalComments + totalShares },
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

router.post("/drafts", (req, res) => {
  const body = req.body || {};
  const message = String(body.message || "").trim();
  const photoUrl = String(body.photoUrl || "").trim();
  if (!message) return res.status(400).json({ ok: false, error: "empty_message", detail: "Write the post text first." });
  if (photoUrl && !/^https?:\/\//i.test(photoUrl)) return res.status(400).json({ ok: false, error: "bad_photo_url", detail: "Photo URL must start with http:// or https://." });
  const sched = validateScheduleTime(body.scheduledTime || null);
  if (!sched.ok) return res.status(400).json({ ok: false, error: sched.error, detail: sched.detail });
  const draft = store.addDraft({ message, photoUrl, scheduledTime: sched.value, source: body.source || "manual", brief: body.brief || "" });
  store.addAudit({ action: "draft_created", draftId: draft.id, detail: draft.type === "photo" ? "Photo draft" : "Text draft" + (sched.value ? ` (scheduled ${sched.value})` : ""), result: "pending" });
  res.json({ ok: true, draft });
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

// --- Phase 5: Edit + Delete + comments ---

router.post("/posts/:id/edit", async (req, res) => {
  const message = String((req.body && req.body.message) || "").trim();
  if (!message) return res.status(400).json({ ok: false, error: "empty_message" });
  const postId = req.params.id;
  const r = await graph.editPost(postId, message);
  if (!r.ok) {
    store.addAudit({ action: "edit_failed", postId, detail: r.error.message, result: `failed (${r.error.code})` });
    return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message, note: store.isAgentPost(postId) ? "" : "This post was not created by the agent — Meta only allows editing app-created posts." });
  }
  store.addAudit({ action: "edited", postId, detail: "Post text updated.", result: "edited" });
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
  store.addAudit({ action: "comment_replied", postId: null, detail: `Replied to comment ${req.params.id}.`, result: "replied" });
  res.json({ ok: true, commentId: r.data.id || null });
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

// --- Audit log ---

router.get("/audit", (req, res) => {
  res.json({ ok: true, audit: store.listAudit(50) });
});

router.get("/settings", (req, res) => {
  res.json({ ok: true, settings: { ...store.settings }, mode: "approval-first" });
});

router.post("/settings", (req, res) => {
  const body = req.body || {};
  if (typeof body.agentEnabled === "boolean") store.settings.agentEnabled = body.agentEnabled;
  res.json({ ok: true, settings: { ...store.settings }, mode: "approval-first" });
});

module.exports = router;
