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
  await client.del(subKey(ep));
  return { ok: true };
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
};
