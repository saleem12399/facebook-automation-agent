// Phone push notifications (Web Push / VAPID) — AutoPilot AI.
//
// Every function here is fire-and-forget safe: a push failure NEVER throws
// into the caller and NEVER fails or delays the publish/scan/chat response.
// Call sites use `void notifyEvent(...).catch(() => {})` next to the
// existing addAudit() calls. Sends are Promise.allSettled; dead
// subscriptions (HTTP 404/410 from the push service) are deleted quietly.
//
// VAPID details are set lazily, only when all three env vars exist;
// otherwise the module is a no-op and /health reports push.vapid:false.
// Key values are NEVER logged or returned anywhere.

const config = require("./config");
const pushStore = require("./pushStore");

let webpush = null;
let vapidReady = false;

function vapidConfigured() {
  return Boolean(config.vapidPublicKey && config.vapidPrivateKey && config.vapidSubject);
}

function getWebpush() {
  if (vapidReady) return webpush;
  if (!vapidConfigured()) return null;
  try {
    webpush = require("web-push");
    webpush.setVapidDetails(config.vapidSubject, config.vapidPublicKey, config.vapidPrivateKey);
    vapidReady = true;
    return webpush;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("push: web-push setup failed — pushes disabled.", e && e.message ? e.message : e);
    return null;
  }
}

function isPushConfigured() {
  return vapidConfigured() && pushStore.isConfigured();
}

// Send one payload to every ENABLED subscription. Returns
// {sent, failed} counts only — never subscription contents.
async function sendPushToAll(payload, onlyEndpoint) {
  const wp = getWebpush();
  if (!wp) return { sent: 0, failed: 0, skipped: "vapid_not_configured" };
  // QA P2-5: a missing store must not look like "zero subscriptions" —
  // report it, so /push/test can say so honestly.
  if (!pushStore.isConfigured()) return { sent: 0, failed: 0, skipped: "store_not_configured" };
  let subs;
  try {
    subs = await pushStore.listSubscriptions();
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("push: could not list subscriptions.", e && e.message ? e.message : e);
    return { sent: 0, failed: 0, skipped: "store_error" };
  }
  const targets = subs.filter((s) => s.enabled !== false && (!onlyEndpoint || s.endpoint === onlyEndpoint));
  if (!targets.length) return { sent: 0, failed: 0 };
  const body = JSON.stringify({
    title: payload.title || "AutoPilot AI",
    body: payload.body || "",
    url: payload.url || "/",
    tag: payload.tag || "autopilot",
  });
  const results = await Promise.allSettled(targets.map((s) => wp.sendNotification(
    { endpoint: s.endpoint, keys: s.keys },
    body,
  )));
  let sent = 0;
  let failed = 0;
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.status === "fulfilled") { sent++; continue; }
    failed++;
    const status = r.reason && r.reason.statusCode; // WebPushError.statusCode (web-push puts the HTTP status on the error itself)
    // 404/410 = subscription is dead (user cleared site data / changed
    // profile) — delete it quietly so the next send is clean.
    if (status === 404 || status === 410) {
      try { await pushStore.removeSubscription(targets[i].endpoint); } catch (e) { /* best-effort */ }
    } else {
      // eslint-disable-next-line no-console
      console.warn("push: send failed for one subscription.", status || (r.reason && r.reason.message) || "unknown");
    }
  }
  return { sent, failed };
}

// Notification copy: short title + 1 short line, Roman Urdu where it fits.
// `kind` maps to the copy; `data` carries the title/detail. Unknown kinds
// fall back to a plain title/body so a new trigger never crashes.
const COPY = {
  published: (d) => ({ title: "Post live ho gayi", body: short(d.title || d.detail || "", 100), tag: "published" }),
  scheduled: (d) => ({ title: "Post schedule ho gayi", body: short(d.when || d.title || "", 100), tag: "scheduled" }),
  scheduled_live: (d) => ({ title: "Scheduled post live ho gayi", body: short(d.title || "", 100), tag: "scheduled-live" }),
  photo_uploaded: (d) => ({ title: "Photo post live ho gayi", body: short(d.title || "", 100), tag: "published" }),
  video_uploaded: (d) => ({ title: "Video post live ho gayi", body: short(d.title || "", 100), tag: "published" }),
  reel_published: (d) => ({ title: "Reel live ho gayi", body: short(d.title || "", 100), tag: "published" }),
  auto_posted: (d) => ({ title: "Auto-post live ho gayi", body: short(d.title || "", 100), tag: "auto-posted" }),
  auto_failed: (d) => ({ title: "Auto-post nahi hui", body: short(d.detail || "Dobara try karo.", 120), tag: "auto-failed" }),
  publish_failed: (d) => ({ title: "Post nahi hui", body: short(d.detail || "Dobara try karo.", 120), tag: "publish-failed" }),
  comments_scanned: (d) => ({
    title: "Comments check ho gaya",
    body: d.count > 0 ? `${d.count} comment ka jawab de diya` : "Koi naya comment nahi mila",
    tag: "comments",
  }),
  comment_replied: (d) => ({ title: "Comment ka jawab de diya", body: short(d.detail || "", 100), tag: "comment" }),
  webhook_replied: (d) => ({ title: "Naye comment ka jawab de diya", body: short(d.detail || "", 100), tag: "comment" }),
  edited: (d) => ({ title: "Post update ho gayi", body: short(d.title || "", 100), tag: "edited" }),
  deleted: (d) => ({ title: "Post delete ho gayi", body: (d.count > 1 ? `${d.count} posts delete ho gayin` : short(d.title || "", 100)) + (d.failed ? ` — ${d.failed} nahi hui` : ""), tag: "deleted" }),
  edit_failed: (d) => ({ title: "Edit nahi hui", body: short(d.detail || "Dobara try karo.", 120), tag: "edit-failed" }),
  delete_failed: (d) => ({ title: "Delete nahi hui", body: short(d.detail || "Business Suite se manually delete karo.", 120), tag: "delete-failed" }),
  quota_gemini: (d) => ({ title: "Gemini quota khatam ho gaya", body: d.retryAfterSeconds ? `Thodi der baad phir try karo — retry after ${d.retryAfterSeconds}s` : "Thodi der baad phir try karo.", tag: "quota-gemini" }),
  quota_facebook: (d) => ({ title: "Facebook limit lag gayi", body: d.retryAfterSeconds ? `Retry after ${d.retryAfterSeconds}s — phir try karo` : "Thodi der baad phir try karo.", tag: "quota-facebook" }),
};

function short(text, max) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  return `${t.slice(0, max - 1).trim()}…`;
}

async function notifyEvent(kind, data) {
  try {
    if (!vapidConfigured() || !pushStore.isConfigured()) return { sent: 0, failed: 0, skipped: true };
    const make = COPY[kind];
    const payload = make ? make(data || {}) : { title: "AutoPilot AI", body: short((data && (data.detail || data.title)) || "", 120), tag: "autopilot" };
    return await sendPushToAll(payload);
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("push: notifyEvent failed (never throws).", e && e.message ? e.message : e);
    return { sent: 0, failed: 0, skipped: "error" };
  }
}

// Quota pushes: max 1 per provider per 30 minutes (dedupe key lives in the
// persistent store, so a redeploy does not re-push the same quota hit).
// QA P2-1 fix: the 30-min key is claimed ATOMICALLY (SET NX EX 1800) so two
// concurrent quota events cannot both push — and it is stamped only by a
// send that actually delivered: when nothing was sent (zero subscriptions
// or a failed send) the claim is released, so the next quota event inside
// the 30 min can still alert instead of being silently suppressed.

async function notifyQuota(provider, retryAfterSeconds) {
  try {
    if (!vapidConfigured() || !pushStore.isConfigured()) return { sent: 0, failed: 0, skipped: true };
    const claimed = await pushStore.claimQuotaSentAt(provider);
    if (!claimed) return { sent: 0, failed: 0, skipped: "deduped" };
    const r = await notifyEvent(provider === "gemini" ? "quota_gemini" : "quota_facebook", { retryAfterSeconds });
    if (!r || r.sent === 0) {
      try { await pushStore.clearQuotaSentAt(provider); } catch (e) { /* best-effort */ }
    }
    return r;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("push: notifyQuota failed (never throws).", e && e.message ? e.message : e);
    return { sent: 0, failed: 0, skipped: "error" };
  }
}

// Deduplicated event push (QA P2-6 fix): same claim-then-release pattern
// as notifyQuota, for non-quota alerts that must not repeat while a
// condition persists (e.g. the auto-run page-token-missing alert, fired
// by a pinger every 15 min). `dedupeKey` is a short stable name.
async function notifyEventDeduped(kind, data, dedupeKey, ttlSeconds) {
  try {
    if (!vapidConfigured() || !pushStore.isConfigured()) return { sent: 0, failed: 0, skipped: true };
    const claimed = await pushStore.claimDedupe(`push:dedupe:${dedupeKey}`, ttlSeconds || 1800);
    if (!claimed) return { sent: 0, failed: 0, skipped: "deduped" };
    const r = await notifyEvent(kind, data);
    if (!r || r.sent === 0) {
      try { await pushStore.clearDedupe(`push:dedupe:${dedupeKey}`); } catch (e) { /* best-effort */ }
    }
    return r;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("push: notifyEventDeduped failed (never throws).", e && e.message ? e.message : e);
    return { sent: 0, failed: 0, skipped: "error" };
  }
}

module.exports = {
  vapidConfigured,
  isPushConfigured,
  sendPushToAll,
  notifyEvent,
  notifyEventDeduped,
  notifyQuota,
};
