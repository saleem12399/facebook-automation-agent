// Environment configuration.
// SECURITY: values are NEVER logged. Only booleans (configured / not) are
// exposed via /health. All keys live in Vercel env vars — never in the repo,
// never in chat, never in the dashboard UI.
//
// PAGE_ACCESS_TOKEN / PAGE_ID are wired by the parent (Meta-account side)
// after the Meta app + Page connection is done. Until then /health honestly
// reports facebook: false and the dashboard shows "not connected".

function env(name, fallback = "") {
  const v = process.env[name];
  return v === undefined || v === "" ? fallback : v;
}

const config = {
  // Meta Graph API — Page access token for Entertaiment Hub (single-Page MVP).
  pageAccessToken: env("PAGE_ACCESS_TOKEN"),
  pageId: env("PAGE_ID"),
  // Optional: Meta app id (used by the token-health check display only).
  appId: env("APP_ID"),

  // Optional: short description of the Page's niche/voice (owner-confirmed).
  // Used by Gemini captions/topics and by web-trend searches. Default is
  // "entertainment" (the Page is Entertaiment Hub); the owner can confirm
  // or change it later. The agent must NEVER invent a different niche.
  pageNiche: env("PAGE_NICHE", "entertainment"),

  // Graph API version — pinned in every request (see phase log §4).
  graphApiVersion: env("GRAPH_API_VERSION", "v26.0"),

  // Google Gemini API — same key as the WhatsApp agent (free tier).
  // Default model: gemini-3.8-flash — Google's current stable Flash model,
  // Featured in AI Studio, works on the free tier (verified in the AI Studio
  // playground 30 Nov 2026). Do NOT use gemini-3.6-flash: it is PAID-only
  // (AI Studio "Unlock Gemini 3.6 Flash" — needs a paid key / billing).
  // Use the GEMINI_MODEL env value as-is when set.
  geminiApiKey: env("GEMINI_API_KEY"),
  geminiModel: env("GEMINI_MODEL", "gemini-3.8-flash"),

  // Dashboard admin token — set in Vercel env only.
  adminToken: env("ADMIN_TOKEN"),

  // Meta webhook verify token — the secret Meta uses to verify the
  // /webhook callback URL (Webhooks product). Set in Vercel env only;
  // the SAME value is pasted into the Meta app dashboard.
  webhookVerifyToken: env("WEBHOOK_VERIFY_TOKEN"),

  // Phone push notifications (Web Push / VAPID, 30 Nov 2026). The public
  // key is served to the client; the private key NEVER leaves Vercel env.
  vapidPublicKey: env("VAPID_PUBLIC_KEY"),
  vapidPrivateKey: env("VAPID_PRIVATE_KEY"),
  vapidSubject: env("VAPID_SUBJECT"),

  // Upstash Redis (Vercel Marketplace) — persistent push-subscription
  // store. Accepts the new UPSTASH_* names or the legacy KV_* names.
  upstashUrl: env("UPSTASH_REDIS_REST_URL", env("KV_REST_API_URL")),
  upstashToken: env("UPSTASH_REDIS_REST_TOKEN", env("KV_REST_API_TOKEN")),
};

config.isConfigured = {
  facebook: () => Boolean(config.pageAccessToken && config.pageId),
  pageToken: () => Boolean(config.pageAccessToken),
  pageId: () => Boolean(config.pageId),
  gemini: () => Boolean(config.geminiApiKey),
  admin: () => Boolean(config.adminToken),
  webhook: () => Boolean(config.webhookVerifyToken),
  // Push: VAPID keys set + a persistent store reachable (booleans only —
  // never a key value). pushStore() here means "env vars present" and is
  // used to gate the push endpoints (503 when absent). /health's
  // push.store instead reports live REACHABILITY via
  // pushStore.storeReachable() (cheap cached PING — QA P2-9 fix).
  pushVapid: () => Boolean(config.vapidPublicKey && config.vapidPrivateKey && config.vapidSubject),
  pushStore: () => Boolean(config.upstashUrl && config.upstashToken),
};

// Insight metric names live in config, not code — Meta retired old reach
// metrics (post_impressions etc.) on ALL API versions in June 2026, and a
// request naming one retired metric fails the WHOLE call. These are the
// media-view replacements (phase log §4). Entertaiment Hub has ~17,000
// followers, so insights are REAL here — the dashboard shows actual
// reach/engagement, never invented numbers.
config.insightMetrics = ["post_media_view", "post_clicks", "post_reactions_by_type_total", "post_video_views", "post_video_avg_time_watched"];

// Scheduling window (conservative, phase log §4): 10 min – 29 days ahead.
config.scheduleMinMinutes = 10;
config.scheduleMaxDays = 29;

module.exports = config;
