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
const config = require("./config");
const store = require("./store");
const graph = require("./graph");
const { generateCaption, generateTopics, generateTitleDescription, generateCommentReply } = require("./gemini");
const { getWebTrends } = require("./trends");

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

// Generate queue items from Topics: Gemini writes a TITLE + DESCRIPTION
// per topic (the agent publishes WITH them), composed into the caption for
// text/photo posts; video posts keep the native title + description.
router.post("/auto/generate", async (req, res) => {
  const count = Math.min(parseInt(req.body?.count || "3", 10) || 3, 5);
  const sig = await collectPageSignals();
  if (!sig.ok) return res.status(503).json({ ok: false, error: sig.error.code, detail: sig.error.message });
  const g = await generateTopics({ topPosts: sig.posts.slice(0, 5), comments: sig.comments });
  if (!g.ok) return res.status(503).json({ ok: false, error: g.reason });
  const items = [];
  for (const topic of g.topics.slice(0, count)) {
    const td = await generateTitleDescription(`Write a Facebook post about: ${topic}.`);
    const title = td.ok ? td.title : topic;
    const description = td.ok ? td.description : topic;
    const caption = composePostText(title, description);
    items.push(store.addAutoItem({ topic, brief: topic, title, description, caption, source: "gemini" }));
  }
  store.addAudit({ action: "auto_generated", detail: `${items.length} title+description posts queued from Topics.`, result: "queued" });
  res.json({ ok: true, items });
});

// Run one auto-post cycle: publish the next queued item, no approval.
// Guards: agent off, mode not auto, kill switch on, empty queue — all fail
// WITHOUT posting anything.
router.post("/auto/run", async (req, res) => {
  if (!store.settings.agentEnabled) return res.status(503).json({ ok: false, error: "agent_disabled" });
  if (store.settings.mode !== "auto") return res.status(400).json({ ok: false, error: "mode_approval", detail: "Mode is approval-first — switch to auto to run the auto engine." });
  if (store.settings.autoPaused) return res.status(503).json({ ok: false, error: "auto_paused", detail: "Auto-posting is paused (kill switch). Resume it from the dashboard." });
  const item = store.nextQueuedAutoItem();
  if (!item) return res.status(400).json({ ok: false, error: "queue_empty", detail: "Auto queue is empty — generate topics first." });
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
    return res.status(503).json({ ok: false, error: "empty_caption", detail: "Gemini did not return a title/description for this topic, so nothing was published. Try again or queue a post with its own text.", item: store.getAutoItem(item.id) });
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
      return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message + " Set it in Vercel env vars, redeploy, then run again — this item is still queued.", item });
    }
    store.setAutoItemStatus(item.id, "failed", { error: `${r.error.code}: ${r.error.message}` });
    store.addAudit({ action: "auto_post_failed", detail: r.error.message, result: `failed (${r.error.code})` });
    return res.status(503).json({ ok: false, error: r.error.code, detail: r.error.message, rateLimited: r.rateLimited || false, item: store.getAutoItem(item.id) });
  }
  const postId = r.data.id || null;
  const permalink = postId ? `https://www.facebook.com/${postId}` : "";
  store.setAutoItemStatus(item.id, "posted", { postId, permalinkUrl: permalink });
  store.recordAgentPost({ postId, draftId: null, permalinkUrl: permalink });
  store.addAudit({ action: "auto_posted", postId, detail: `Auto-posted (${item.kind}): ${caption.slice(0, 80)}`, result: "posted" });
  res.json({ ok: true, item: store.getAutoItem(item.id) });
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
  const posts = await graph.listPosts(5);
  if (!posts.ok) return res.status(503).json({ ok: false, error: posts.error.code, detail: posts.error.message });
  const unanswered = [];
  for (const p of posts.posts || []) {
    const c = await graph.listComments(p.id, 10);
    if (!c.ok) continue;
    for (const cm of c.comments || []) {
      if (store.hasCommentReply(cm.id)) continue;
      if ((cm.comment_count || 0) > 0) continue; // someone already replied
      unanswered.push({ ...cm, postId: p.id });
    }
  }
  const auto = store.settings.agentEnabled && store.settings.mode === "auto" && !store.settings.autoPaused && !dryRun;
  const replied = [];
  const skipped = [];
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
  for (const cm of unanswered) {
    const g = await generateCommentReply(cm.message || "");
    if (!g.ok) {
      skipped.push({ commentId: cm.id, reason: g.reason });
      continue;
    }
    const r = await graph.replyComment(cm.id, g.text);
    if (!r.ok) {
      skipped.push({ commentId: cm.id, reason: `${r.error.code}: ${r.error.message}` });
      continue;
    }
    store.markCommentReplied(cm.id, r.data.id || null, g.text);
    store.addAudit({ action: "comment_auto_replied", postId: cm.postId, detail: `Auto-replied to comment "${(cm.message || "").slice(0, 80)}" with: "${g.text.slice(0, 80)}"`, result: "replied" });
    replied.push({ commentId: cm.id, postId: cm.postId, comment: cm.message || "", reply: g.text, replyId: r.data.id || null });
  }
  res.json({ ok: true, mode: "auto", autoReply: true, scanned: unanswered.length, replied, skipped, note: replied.length ? `${replied.length} comment(s) auto-replied (each is in the audit log with the comment it answered).` : "No unanswered comments found." });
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

module.exports = router;
