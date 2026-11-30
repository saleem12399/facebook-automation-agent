// Push subscription store — persistent, shared across serverless instances.
//
// PRIMARY: Upstash Redis via the Vercel Marketplace (env vars
// UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN, auto-injected when the
// Marketplace integration is installed; legacy KV_REST_API_URL /
// KV_REST_API_TOKEN names are accepted too). REST over HTTPS — works in
// Vercel serverless, no TCP, no connection pooling.
//
// FALLBACK when the store is not provisioned yet: NO-OP with a logged
// warning. Push sends are skipped, never crash a request, and /health
// reports push.store:false. This module NEVER pretends persistence it
// does not have, and NEVER stores subscriptions in the repo, in
// store.js, or in any user-visible file (the repo is PUBLIC).
//
// Key pattern (one key per subscription — no read-modify-write races):
//   push:subs:<base64url(sha256(endpoint))> -> JSON {endpoint, keys,
//     userAgent, createdAt, enabled}
//   push:seen:<postId>  -> ISO timestamp (scheduled-post dedupe, §3.7)
//   push:quota:<provider> -> ISO timestamp of last quota push (30-min dedupe)
//   push:sched:<postId> -> JSON {postId, title, scheduledFor, createdAt}
//     (scheduled posts waiting to go live — written at schedule time, read
//     by POST /api/push/check-scheduled; QA P1-2 fix, 30 Nov 2026)
//   push:dedupe:<name> -> ISO timestamp (generic 30-min claim, e.g. the
//     auto-run page-token-missing alert — QA P2-6 fix)

const crypto = require("crypto");
const config = require("./config");

let redis = null;
let redisTried = false;

function getRedis() {
  if (redisTried) return redis;
  redisTried = true;
  const url = config.upstashUrl;
  const token = config.upstashToken;
  if (!url || !token) {
    // eslint-disable-next-line no-console
    console.warn("pushStore: Upstash env vars not set — push subscriptions are NOT persisted (install Upstash Redis from the Vercel Marketplace, then redeploy).");
    return null;
  }
  try {
    // Lazy require so a missing package never breaks the whole app.
    const { Redis } = require("@upstash/redis");
    redis = new Redis({ url, token });
    return redis;
  } catch (e) {
    // eslint-disable-next-line no-console
    console.warn("pushStore: @upstash/redis unavailable — push subscriptions are NOT persisted.", e && e.message ? e.message : e);
    redis = null;
    return null;
  }
}

function subKey(endpoint) {
  const hash = crypto.createHash("sha256").update(String(endpoint || "")).digest();
  return `push:subs:${hash.toString("base64url")}`;
}

function isConfigured() {
  return Boolean(getRedis());
}

async function saveSubscription(sub) {
  const client = getRedis();
  if (!client) return { ok: false, reason: "store_not_configured" };
  const endpoint = sub && sub.endpoint;
  if (!endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
    return { ok: false, reason: "bad_subscription" };
  }
  const record = {
    endpoint,
    keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) },
    userAgent: String(sub.userAgent || ""),
    createdAt: new Date().toISOString(),
    enabled: sub.enabled === false ? false : true,
  };
  await client.set(subKey(endpoint), JSON.stringify(record));
  return { ok: true };
}

async function removeSubscription(endpoint) {
  const client = getRedis();
  if (!client) return { ok: false, reason: "store_not_configured" };
  const ep = typeof endpoint === "string" ? endpoint : (endpoint && endpoint.endpoint) || "";
  if (!ep) return { ok: false, reason: "bad_endpoint" };
  // DEL returns how many keys were removed (0 = nothing was stored for
  // this endpoint) — callers report that honestly instead of claiming a
  // deletion that never happened (QA P2-4 fix).
  const deleted = await client.del(subKey(ep));
  return { ok: true, deleted: typeof deleted === "number" ? deleted : 0, found: deleted > 0 };
}

async function setSubscriptionEnabled(endpoint, enabled) {
  const client = getRedis();
  if (!client) return { ok: false, reason: "store_not_configured" };
  const raw = await client.get(subKey(endpoint));
  if (!raw) return { ok: false, reason: "not_found" };
  const record = typeof raw === "string" ? JSON.parse(raw) : raw;
  record.enabled = !!enabled;
  await client.set(subKey(endpoint), JSON.stringify(record));
  return { ok: true };
}

async function listSubscriptions() {
  const client = getRedis();
  if (!client) return [];
  // Tiny dataset (one device today) — KEYS is fine; switch to SCAN if
  // this ever grows past a handful of subscriptions.
  const keys = await client.keys("push:subs:*");
  if (!keys || !keys.length) return [];
  const raws = await Promise.all(keys.map((k) => client.get(k)));
  const out = [];
  for (const raw of raws) {
    if (!raw) continue;
    try {
      const rec = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (rec && rec.endpoint && rec.keys) out.push(rec);
    } catch (e) { /* skip one corrupt record, keep the rest */ }
  }
  return out;
}

async function countSubscriptions() {
  const subs = await listSubscriptions();
  return subs.length;
}

async function hasSeen(postId) {
  const client = getRedis();
  if (!client) return false;
  const v = await client.get(`push:seen:${postId}`);
  return v !== null && v !== undefined;
}

async function setSeen(postId) {
  const client = getRedis();
  if (!client) return { ok: false, reason: "store_not_configured" };
  await client.set(`push:seen:${postId}`, new Date().toISOString());
  return { ok: true };
}

async function getQuotaSentAt(provider) {
  const client = getRedis();
  if (!client) return null;
  const v = await client.get(`push:quota:${provider}`);
  return v ? String(v) : null;
}

async function setQuotaSentAt(provider) {
  const client = getRedis();
  if (!client) return { ok: false, reason: "store_not_configured" };
  await client.set(`push:quota:${provider}`, new Date().toISOString());
  return { ok: true };
}

// --- Scheduled posts waiting to go live (QA P1-2 fix) ---
// Written at schedule time (approve route + publishChatPost) and read by
// POST /api/push/check-scheduled, which diffs these ids against live
// posts. This is the durable source of truth the old detector lacked:
// Meta's scheduled_posts edge never overlaps the live list, and the
// in-memory drafts reset on every redeploy.

async function saveScheduled(postId, title, scheduledFor) {
  const client = getRedis();
  if (!client) return { ok: false, reason: "store_not_configured" };
  if (!postId) return { ok: false, reason: "bad_post_id" };
  await client.set(`push:sched:${postId}`, JSON.stringify({
    postId: String(postId),
    title: String(title || ""),
    scheduledFor: scheduledFor || null,
    createdAt: new Date().toISOString(),
  }));
  return { ok: true };
}

async function listScheduled() {
  const client = getRedis();
  if (!client) return [];
  const keys = await client.keys("push:sched:*");
  if (!keys || !keys.length) return [];
  const raws = await Promise.all(keys.map((k) => client.get(k)));
  const out = [];
  for (const raw of raws) {
    if (!raw) continue;
    try {
      const rec = typeof raw === "string" ? JSON.parse(raw) : raw;
      if (rec && rec.postId) out.push(rec);
    } catch (e) { /* skip one corrupt record, keep the rest */ }
  }
  return out;
}

async function removeScheduled(postId) {
  const client = getRedis();
  if (!client) return { ok: false, reason: "store_not_configured" };
  if (!postId) return { ok: false, reason: "bad_post_id" };
  await client.del(`push:sched:${postId}`);
  return { ok: true };
}

// --- Atomic dedupe claims (QA P2-1 + P2-6 fixes) ---
// SET … NX EX <ttl> claims a key only if it is absent (or expired) —
// atomic across serverless instances, so two concurrent events cannot
// both pass the check. Returns true when this caller won the claim.
// A claim is RELEASED (deleted) when the send it guarded delivered
// nothing, so a failed/empty send never suppresses the next 30 min of
// alerts. Falls back to a best-effort get+set when the server rejects
// the NX/EX options.

async function claimDedupe(key, ttlSeconds = 1800) {
  const client = getRedis();
  if (!client) return false;
  try {
    const r = await client.set(key, new Date().toISOString(), { nx: true, ex: ttlSeconds });
    return r === "OK";
  } catch (e) {
    const v = await client.get(key).catch(() => null);
    if (v) return false;
    try { await client.set(key, new Date().toISOString(), { ex: ttlSeconds }); } catch (e2) { /* best-effort */ }
    return true;
  }
}

async function clearDedupe(key) {
  const client = getRedis();
  if (!client) return { ok: false, reason: "store_not_configured" };
  await client.del(key);
  return { ok: true };
}

async function claimQuotaSentAt(provider) {
  return claimDedupe(`push:quota:${provider}`, 1800);
}

async function clearQuotaSentAt(provider) {
  return clearDedupe(`push:quota:${provider}`);
}

// --- Store reachability for /health (QA P2-9 fix) ---
// getRedis() only constructs a client — a wrong token still yields one,
// so env-presence alone cannot prove the store works. This does a cheap
// PING, cached for 60s, and NEVER blocks the caller: when the cache is
// stale a background ping refreshes it and the last known value (or
// vars-present as the provisional value before the first ping lands) is
// returned immediately. /health therefore stays fast even when Upstash
// is down. A failed ping is cached as false for 60s, not retried per call.
let pingCache = { at: 0, ok: null, pending: false };

function storeReachable() {
  const client = getRedis();
  if (!client) { pingCache = { at: 0, ok: null, pending: false }; return false; }
  const now = Date.now();
  if (pingCache.ok !== null && now - pingCache.at < 60 * 1000) return pingCache.ok;
  if (!pingCache.pending) {
    pingCache.pending = true;
    Promise.race([
      client.ping(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("ping_timeout")), 2000)),
    ]).then((res) => { pingCache = { at: Date.now(), ok: res === "PONG", pending: false }; })
      .catch(() => { pingCache = { at: Date.now(), ok: false, pending: false }; });
  }
  // Provisional until the first ping lands: vars are present, so report
  // true once; a failed ping corrects it on the next /health call.
  return pingCache.ok !== null ? pingCache.ok : true;
}

module.exports = {
  isConfigured,
  saveSubscription,
  removeSubscription,
  setSubscriptionEnabled,
  listSubscriptions,
  countSubscriptions,
  hasSeen,
  setSeen,
  getQuotaSentAt,
  setQuotaSentAt,
  claimQuotaSentAt,
  clearQuotaSentAt,
  saveScheduled,
  listScheduled,
  removeScheduled,
  claimDedupe,
  clearDedupe,
  storeReachable,
};
