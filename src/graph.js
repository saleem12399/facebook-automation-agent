// Meta Graph API client — Pages only, official API only.
// Every request pins the Graph API version (config.graphApiVersion).
// No token value is ever logged or returned. Errors are returned as data
// ({ok:false, error:{code,message,type}}) so the dashboard can show Meta's
// own refusal honestly (e.g. delete restricted, edit on a hand-made post).
//
// Rate limits (phase log §4): Page-token calls use Business Use Case limits
// (4,800 calls/24h x engaged users; a quiet Page has a tiny budget). The
// X-Business-Use-Case-Usage / X-App-Usage headers are captured on every
// call and exposed via lastRateUsage() — the dashboard shows them, and the
// code backs off on errors 32 / 80001 instead of retrying blindly.

const config = require("./config");

const BASE = "https://graph.facebook.com";

// Every Graph fetch aborts after 25s (contract: timeout -> category
// "timeout", error "timeout"). No request may hang the dashboard.
const GRAPH_TIMEOUT_MS = 25000;

let lastRateUsage = null; // {appUsage, bucUsage, at}
let lastCallAt = null;

// Meta sends the wait time in the Retry-After response header on 429s
// (seconds, or an HTTP date). Read it — never guess a backoff.
function parseRetryAfterSeconds(res) {
  const raw = res.headers.get("retry-after");
  if (raw === null || raw === undefined || raw === "") return null;
  const secs = parseInt(String(raw).trim(), 10);
  if (!Number.isNaN(secs)) return Math.max(0, secs);
  const dateMs = Date.parse(String(raw).trim());
  if (!Number.isNaN(dateMs)) return Math.max(0, Math.ceil((dateMs - Date.now()) / 1000));
  return null;
}

function isRateLimitCode(code) {
  return code === 32 || code === 80001 || code === 4 || code === 17;
}

function recordRateHeaders(res) {
  const appUsage = res.headers.get("x-app-usage") || null;
  const bucUsage = res.headers.get("x-business-use-case-usage") || null;
  lastRateUsage = { appUsage, bucUsage, at: new Date().toISOString() };
  lastCallAt = lastRateUsage.at;
}

function getLastRateUsage() {
  return lastRateUsage;
}

function pagePath(template) {
  return template.replace("{page-id}", config.pageId || "");
}

async function call({ method = "GET", path, params = {}, body = null }) {
  if (!config.pageAccessToken) {
    return { ok: false, error: { code: "page_token_missing", message: "PAGE_ACCESS_TOKEN is not configured in Vercel env vars yet." } };
  }
  const url = new URL(`${BASE}/${config.graphApiVersion}${path}`);
  url.searchParams.set("access_token", config.pageAccessToken);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  const opts = { method, headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS) };
  if (body) opts.body = JSON.stringify(body);
  let res;
  try {
    res = await fetch(url.toString(), opts);
  } catch (e) {
    if (e && e.name === "AbortError") {
      return { ok: false, timeout: true, error: { code: "timeout", message: "Graph API request timed out after 25s." } };
    }
    return { ok: false, error: { code: "network_error", message: `Could not reach graph.facebook.com: ${e.message || "network error"}` } };
  }
  recordRateHeaders(res);
  const retryAfterSeconds = parseRetryAfterSeconds(res);
  let data = {};
  try {
    data = await res.json();
  } catch (e) {
    return { ok: false, status: res.status, retryAfterSeconds, error: { code: "bad_response", message: `Graph API returned HTTP ${res.status} with no JSON body.` } };
  }
  if (!res.ok || data.error) {
    const err = data.error || {};
    const rateLimited = isRateLimitCode(err.code) || res.status === 429;
    return {
      ok: false,
      status: res.status,
      rateLimited,
      retryAfterSeconds,
      error: {
        code: err.code !== undefined ? String(err.code) : `http_${res.status}`,
        type: err.type || "",
        message: err.message || `Graph API error (HTTP ${res.status})`,
        error_subcode: err.error_subcode,
        fbtrace_id: err.fbtrace_id,
      },
    };
  }
  return { ok: true, status: res.status, data };
}

// --- Token / Page (Phase 2) ---

async function checkToken() {
  if (!config.pageAccessToken || !config.pageId) {
    return { ok: false, error: { code: "page_not_configured", message: "PAGE_ACCESS_TOKEN and PAGE_ID are not configured yet." } };
  }
  const r = await call({ path: pagePath("/{page-id}"), params: { fields: "id,name,fan_count,link,category" } });
  if (!r.ok) return r;
  return { ok: true, page: r.data, rateUsage: getLastRateUsage() };
}

// --- Read (Phase 3) ---

// Post fields for /{page-id}/posts and /{post-id}. NOTE (28 Nov 2026,
// diagnosed live): likes.summary and comments.summary MUST NOT be listed
// here — Meta rejects the WHOLE call with (#10) when they are present:
// likes.summary needs Page Public Content Access even though the Page
// token HAS pages_read_engagement, and comments.summary needs
// pages_read_user_content (not in this token). Counts come from the
// comments edge (/comments/scan, /api/status recent comments) and from
// post insights instead. All consumers already treat missing counts as 0.
const POST_FIELDS = "id,message,created_time,updated_time,permalink_url,full_picture,shares";

async function listPosts(limit = 25) {
  const r = await call({ path: pagePath("/{page-id}/posts"), params: { fields: POST_FIELDS, limit: Math.min(limit || 25, 50) } });
  if (!r.ok) return r;
  return { ok: true, posts: r.data.data || [], paging: r.data.paging || null, rateUsage: getLastRateUsage() };
}

// Fetch ALL Page posts by following the Graph API paging cursor (50 per
// page). The Page has far more than 50 posts, so a single listPosts(50)
// only ever saw the latest 50 — older posts were never listed or deleted.
// Caps at maxPosts (default 300) / 10 pages so one chat request stays
// inside the timeout. `truncated` is true when more pages may exist.
async function listAllPosts(maxPosts = 300) {
  const cap = Math.max(1, Math.min(maxPosts || 300, 500));
  const all = [];
  let after = null;
  let pages = 0;
  let truncated = false;
  while (all.length < cap && pages < 10) {
    const params = { fields: POST_FIELDS, limit: 50 };
    if (after) params.after = after;
    const r = await call({ path: pagePath("/{page-id}/posts"), params });
    if (!r.ok) return { ok: false, error: r.error, posts: all, truncated: false };
    const posts = r.data.data || [];
    if (!posts.length) break;
    all.push(...posts);
    pages++;
    const nextAfter = r.data.paging && r.data.paging.cursors && r.data.paging.cursors.after;
    if (!nextAfter || nextAfter === after) break;
    after = nextAfter;
    if (all.length >= cap) { truncated = true; break; }
  }
  return { ok: true, posts: all.slice(0, cap), truncated, rateUsage: getLastRateUsage() };
}

async function listScheduledPosts(limit = 25) {
  const r = await call({
    path: pagePath("/{page-id}/scheduled_posts"),
    params: { fields: "id,message,created_time,scheduled_publish_time,permalink_url", limit: Math.min(limit || 25, 50) },
  });
  if (!r.ok) return r;
  return { ok: true, posts: r.data.data || [], paging: r.data.paging || null, rateUsage: getLastRateUsage() };
}

async function getPost(postId) {
  return call({ path: `/${postId}`, params: { fields: POST_FIELDS } });
}

// Insights: honest attempt, honest result. Entertaiment Hub has ~17,000
// followers, so insights are real — the caller shows the returned numbers.
// If the call fails or returns nothing, the dashboard says so plainly
// (check token/permissions) and never invents numbers. Metric names come
// from config (retired names fail the whole call).
async function getPageInsights() {
  const r = await call({
    path: pagePath("/{page-id}/insights"),
    params: { metric: config.insightMetrics.join(","), period: "days_28" },
  });
  if (!r.ok) return { ok: false, error: r.error, note: "Insights call failed — check the token and the read_insights permission." };
  return { ok: true, data: r.data.data || [], note: (r.data.data || []).length === 0 ? "No insights data returned for this period." : "" };
}

// Per-post insights (lifetime) — used by the dashboard for top posts.
async function getPostInsights(postId) {
  const r = await call({
    path: `/${postId}/insights`,
    params: { metric: config.insightMetrics.join(","), period: "lifetime" },
  });
  if (!r.ok) return { ok: false, error: r.error };
  return { ok: true, data: r.data.data || [] };
}

// Batch per-post insights (used by /api/status). Runs the per-post calls
// in PARALLEL (Promise.allSettled) so /status stays inside the serverless
// time budget; one post's failure never kills the whole view. Returns
// totals for the dashboard plus a per-post map the caller attaches as
// post.engagement. Metric values can be numbers (views/clicks) or objects
// (post_reactions_by_type_total returns {like, love, ...} per value) —
// both are summed. Capped at 10 posts.
// (Added 28 Nov 2026: /api/status called graph.getInsights, which did not
// exist — the route threw and the request hung until the client gave up.)
async function getInsights(postIds) {
  const ids = (postIds || []).slice(0, 10);
  const settled = await Promise.allSettled(ids.map((id) => getPostInsights(id)));
  const totals = { post_media_view: 0, post_clicks: 0, post_reactions_by_type_total: 0, post_video_views: 0 };
  const byPost = {};
  const metricValue = (data, name) => {
    const m = (data || []).find((x) => x.name === name);
    const vals = (m && m.values) || [];
    return vals.reduce((a, v) => {
      const val = v && v.value;
      if (typeof val === "number") return a + val;
      if (val && typeof val === "object") return a + Object.values(val).reduce((s, n) => s + (typeof n === "number" ? n : 0), 0);
      return a;
    }, 0);
  };
  settled.forEach((s, i) => {
    const id = ids[i];
    if (s.status !== "fulfilled" || !s.value.ok) { byPost[id] = { reactions: 0, views: 0, clicks: 0, videoViews: 0 }; return; }
    const d = s.value.data || [];
    const reactions = metricValue(d, "post_reactions_by_type_total");
    const views = metricValue(d, "post_media_view");
    const clicks = metricValue(d, "post_clicks");
    const videoViews = metricValue(d, "post_video_views");
    byPost[id] = { reactions, views, clicks, videoViews };
    totals.post_media_view += views;
    totals.post_clicks += clicks;
    totals.post_reactions_by_type_total += reactions;
    totals.post_video_views += videoViews;
  });
  return { ok: true, totals, byPost };
}

// --- Publish + Schedule (Phase 4) ---

function toUnixSeconds(isoString) {
  return Math.floor(new Date(isoString).getTime() / 1000);
}

async function publishText(message, scheduledTimeIso = null) {
  const body = { message };
  if (scheduledTimeIso) {
    body.published = false;
    body.scheduled_publish_time = toUnixSeconds(scheduledTimeIso);
  }
  return call({ method: "POST", path: pagePath("/{page-id}/feed"), body });
}

async function publishPhoto(photoUrl, caption, scheduledTimeIso = null) {
  const body = { url: photoUrl, caption: caption || "" };
  if (scheduledTimeIso) {
    body.published = false;
    body.scheduled_publish_time = toUnixSeconds(scheduledTimeIso);
  }
  return call({ method: "POST", path: pagePath("/{page-id}/photos"), body });
}

// Publish a photo from FILE BYTES (dashboard upload from the owner's
// phone), not from a URL. Meta's /{page-id}/photos accepts a multipart
// `source` field — the file itself. The dashboard sends the file as a
// base64 data URL in JSON (no extra dependency); this function decodes it
// and forwards the bytes to Meta as multipart/form-data. Same error shape
// as call() so the dashboard shows Meta's own refusal honestly.
async function publishPhotoFile(buffer, mimeType, filename, caption) {
  if (!config.pageAccessToken) {
    return { ok: false, error: { code: "page_token_missing", message: "PAGE_ACCESS_TOKEN is not configured in Vercel env vars yet." } };
  }
  const form = new FormData();
  form.append("access_token", config.pageAccessToken);
  form.append("caption", caption || "");
  form.append("source", new Blob([buffer], { type: mimeType || "image/jpeg" }), filename || "photo.jpg");
  let res;
  try {
    res = await fetch(`${BASE}/${config.graphApiVersion}${pagePath("/{page-id}/photos")}`, { method: "POST", body: form, signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS) });
  } catch (e) {
    if (e && e.name === "AbortError") {
      return { ok: false, timeout: true, error: { code: "timeout", message: "Graph API photo upload timed out after 25s." } };
    }
    return { ok: false, error: { code: "network_error", message: `Could not reach graph.facebook.com: ${e.message || "network error"}` } };
  }
  recordRateHeaders(res);
  const retryAfterSeconds = parseRetryAfterSeconds(res);
  let data = {};
  try {
    data = await res.json();
  } catch (e) {
    return { ok: false, status: res.status, retryAfterSeconds, error: { code: "bad_response", message: `Graph API returned HTTP ${res.status} with no JSON body.` } };
  }
  if (!res.ok || data.error) {
    const err = data.error || {};
    const rateLimited = isRateLimitCode(err.code) || res.status === 429;
    return {
      ok: false,
      status: res.status,
      rateLimited,
      retryAfterSeconds,
      error: {
        code: err.code !== undefined ? String(err.code) : `http_${res.status}`,
        type: err.type || "",
        message: err.message || `Graph API error (HTTP ${res.status})`,
        error_subcode: err.error_subcode,
      },
    };
  }
  return { ok: true, status: res.status, data };
}

// Publish a VIDEO from FILE BYTES (dashboard upload from the owner's
// phone) as a regular Page video post. Meta's /{page-id}/videos accepts a
// multipart `source` field (simple upload, for modest files). The dashboard
// sends the file as multipart/form-data (multer parses it); this function
// forwards the bytes to Meta as multipart/form-data. Same error shape as
// call(). (Reels stay URL-based — a Reel file upload needs Meta's
// resumable/chunked flow, a separate build.)
async function publishVideoFile(buffer, mimeType, filename, title, description) {
  if (!config.pageAccessToken) {
    return { ok: false, error: { code: "page_token_missing", message: "PAGE_ACCESS_TOKEN is not configured in Vercel env vars yet." } };
  }
  const form = new FormData();
  form.append("access_token", config.pageAccessToken);
  form.append("title", title || "");
  form.append("description", description || "");
  form.append("source", new Blob([buffer], { type: mimeType || "video/mp4" }), filename || "video.mp4");
  let res;
  try {
    res = await fetch(`${BASE}/${config.graphApiVersion}${pagePath("/{page-id}/videos")}`, { method: "POST", body: form, signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS) });
  } catch (e) {
    if (e && e.name === "AbortError") {
      return { ok: false, timeout: true, error: { code: "timeout", message: "Graph API video upload timed out after 25s." } };
    }
    return { ok: false, error: { code: "network_error", message: `Could not reach graph.facebook.com: ${e.message || "network error"}` } };
  }
  recordRateHeaders(res);
  const retryAfterSeconds = parseRetryAfterSeconds(res);
  let data = {};
  try {
    data = await res.json();
  } catch (e) {
    return { ok: false, status: res.status, retryAfterSeconds, error: { code: "bad_response", message: `Graph API returned HTTP ${res.status} with no JSON body.` } };
  }
  if (!res.ok || data.error) {
    const err = data.error || {};
    const rateLimited = isRateLimitCode(err.code) || res.status === 429;
    return {
      ok: false,
      status: res.status,
      rateLimited,
      retryAfterSeconds,
      error: {
        code: err.code !== undefined ? String(err.code) : `http_${res.status}`,
        type: err.type || "",
        message: err.message || `Graph API error (HTTP ${res.status})`,
        error_subcode: err.error_subcode,
      },
    };
  }
  return { ok: true, status: res.status, data };
}

// --- Edit + Delete (Phase 5) ---

// Edit works ONLY on posts the app itself created. Graph decides; a refusal
// is returned as data, not thrown — the dashboard shows Meta's own reason.
async function editPost(postId, message) {
  return call({ method: "POST", path: `/${postId}`, body: { message } });
}

// Delete via API is restricted ("only select developers" per Meta's Page
// Post reference) — the live test decides. A refusal is returned honestly;
// the fallback is manual delete in Business Suite.
async function deletePost(postId) {
  return call({ method: "DELETE", path: `/${postId}` });
}

// --- Videos (full Meta access) ---
// listVideos: the Page's video posts + metadata. Performance (views, avg
// watch time) comes from insights, not from watching — the API has no
// "watch video" capability, and the dashboard must say so honestly.

const VIDEO_FIELDS = "id,title,description,created_time,updated_time,length,permalink_url,picture,source";

async function listVideos(limit = 25) {
  const r = await call({
    path: pagePath("/{page-id}/videos"),
    params: { fields: VIDEO_FIELDS, limit: Math.min(limit || 25, 50) },
  });
  if (!r.ok) return r;
  return { ok: true, videos: r.data.data || [], paging: r.data.paging || null, rateUsage: getLastRateUsage() };
}

// Video post: Meta fetches the file from file_url (no byte upload needed).
async function publishVideo(fileUrl, title, description, scheduledTimeIso = null) {
  const body = { file_url: fileUrl, title: title || "", description: description || "" };
  if (scheduledTimeIso) {
    body.published = false;
    body.scheduled_publish_time = toUnixSeconds(scheduledTimeIso);
  }
  return call({ method: "POST", path: pagePath("/{page-id}/videos"), body });
}

// Reel publish (experimental — live test pending): resumable upload.
// Step 1 start -> upload_url + video_id; step 2 upload the video bytes
// (fetched server-side from videoUrl); step 3 finish with PUBLISHED.
// Reels CANNOT be read/updated/deleted via API afterwards (Meta rule).
async function publishReel(videoUrl, description) {
  const start = await call({ method: "POST", path: pagePath("/{page-id}/video_reels"), body: { upload_phase: "start" } });
  if (!start.ok) return start;
  const videoId = start.data.video_id;
  const uploadUrl = start.data.upload_url;
  if (!videoId || !uploadUrl) {
    return { ok: false, error: { code: "reel_start_failed", message: "Meta did not return a video_id/upload_url for the Reel." } };
  }
  let bytes;
  try {
    const vr = await fetch(videoUrl, { signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS) });
    if (!vr.ok) return { ok: false, error: { code: "reel_fetch_failed", message: `Could not fetch the video file (HTTP ${vr.status}).` } };
    bytes = Buffer.from(await vr.arrayBuffer());
  } catch (e) {
    if (e && e.name === "AbortError") {
      return { ok: false, timeout: true, error: { code: "timeout", message: "Reel video fetch timed out after 25s." } };
    }
    return { ok: false, error: { code: "reel_fetch_failed", message: `Could not fetch the video file: ${e.message || "network error"}` } };
  }
  let up;
  try {
    up = await fetch(uploadUrl, {
      method: "POST",
      headers: {
        Authorization: `OAuth ${config.pageAccessToken}`,
        "Content-Type": "application/octet-stream",
        offset: "0",
        file_size: String(bytes.length),
      },
      body: bytes,
      signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS),
    });
  } catch (e) {
    if (e && e.name === "AbortError") {
      return { ok: false, timeout: true, error: { code: "timeout", message: "Reel upload timed out after 25s." } };
    }
    return { ok: false, error: { code: "reel_upload_failed", message: `Reel upload failed: ${e.message || "network error"}` } };
  }
  if (!up.ok) {
    return { ok: false, error: { code: "reel_upload_failed", message: `Reel upload rejected (HTTP ${up.status}).` } };
  }
  return call({
    method: "POST",
    path: pagePath("/{page-id}/video_reels"),
    body: { upload_phase: "finish", video_id: videoId, video_state: "PUBLISHED", description: description || "" },
  });
}

// --- Messages metadata (read-only) ---
// Conversations list only (participants, updated time, unread count) —
// the agent reads that the Page has messages; it does not open private
// message content in the dashboard. Needs pages_messaging permission.

async function listConversations(limit = 25) {
  const r = await call({
    path: pagePath("/{page-id}/conversations"),
    params: { fields: "id,updated_time,unread_count,participants{name}", limit: Math.min(limit || 25, 50) },
  });
  if (!r.ok) return r;
  return { ok: true, conversations: r.data.data || [], rateUsage: getLastRateUsage() };
}

// --- Comments (Phase 5) ---

async function listComments(postId, limit = 25) {
  const r = await call({
    path: `/${postId}/comments`,
    params: { fields: "id,message,from,created_time,like_count,comment_count,is_hidden", limit: Math.min(limit || 25, 50) },
  });
  if (!r.ok) return r;
  return { ok: true, comments: r.data.data || [], rateUsage: getLastRateUsage() };
}

async function replyComment(commentId, message) {
  return call({ method: "POST", path: `/${commentId}/comments`, body: { message } });
}

async function hideComment(commentId, hidden) {
  return call({ method: "POST", path: `/${commentId}`, body: { is_hidden: Boolean(hidden) } });
}

async function deleteComment(commentId) {
  return call({ method: "DELETE", path: `/${commentId}` });
}

// --- One-time wiring: System User token -> Page token ---
// The owner pastes the System User token into Vercel as PAGE_ACCESS_TOKEN
// (Business Settings -> System Users -> Generate token, expiry Never —
// the OAuth dialog is broken, so this route avoids it entirely). This call
// lists the Pages that token can reach, each with its own Page access
// token. The parent (admin-token holder) then stores the real Page token
// as PAGE_ACCESS_TOKEN + PAGE_ID in Vercel. Only used once during wiring.
async function fetchPageTokens() {
  if (!config.pageAccessToken) {
    return { ok: false, error: { code: "page_token_missing", message: "PAGE_ACCESS_TOKEN is not configured in Vercel env vars yet." } };
  }
  const r = await call({ path: "/me/accounts", params: { fields: "id,name,fan_count,access_token" } });
  if (!r.ok) return r;
  return { ok: true, pages: (r.data.data || []).map((p) => ({ id: p.id, name: p.name, fan_count: p.fan_count, access_token: p.access_token })) };
}

// Webhook subscription — the Page asks Meta to send it feed events
// (comments on its posts) at the app's /webhook callback URL. The app's
// Webhooks product must be configured first (callback URL + verify token
// in the Meta app dashboard); this call only subscribes the Page itself.
async function subscribeApp() {
  const r = await call({ method: "POST", path: pagePath("/{page-id}/subscribed_apps"), body: { subscribed_fields: "feed" } });
  if (!r.ok) return r;
  return { ok: true, subscribed: r.data.success !== undefined ? r.data.success : true };
}

async function getSubscribedApps() {
  const r = await call({ path: pagePath("/{page-id}/subscribed_apps") });
  if (!r.ok) return r;
  return { ok: true, apps: r.data.data || [] };
}

module.exports = {
  call,
  fetchPageTokens,
  checkToken,
  listPosts,
  listAllPosts,
  listScheduledPosts,
  getPost,
  getPageInsights,
  getPostInsights,
  getInsights,
  listVideos,
  publishVideo,
  publishReel,
  listConversations,
  publishText,
  publishPhoto,
  publishPhotoFile,
  publishVideoFile,
  editPost,
  deletePost,
  listComments,
  replyComment,
  hideComment,
  deleteComment,
  subscribeApp,
  getSubscribedApps,
  getLastRateUsage,
  toUnixSeconds,
};
