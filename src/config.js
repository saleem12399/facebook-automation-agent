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
  // Default model: gemini-3.6-flash — the ONLY name proven live with this
  // key (gemini-2.5-flash 404s at generateContent for this key/project).
  // Use the GEMINI_MODEL env value as-is when set.
  geminiApiKey: env("GEMINI_API_KEY"),
  geminiModel: env("GEMINI_MODEL", "gemini-3.6-flash"),

  // Dashboard admin token — set in Vercel env only.
  adminToken: env("ADMIN_TOKEN"),

  // Meta webhook verify token — the secret Meta uses to verify the
  // /webhook callback URL (Webhooks product). Set in Vercel env only;
  // the SAME value is pasted into the Meta app dashboard.
  webhookVerifyToken: env("WEBHOOK_VERIFY_TOKEN"),
};

config.isConfigured = {
  facebook: () => Boolean(config.pageAccessToken && config.pageId),
  pageToken: () => Boolean(config.pageAccessToken),
  pageId: () => Boolean(config.pageId),
  gemini: () => Boolean(config.geminiApiKey),
  admin: () => Boolean(config.adminToken),
  webhook: () => Boolean(config.webhookVerifyToken),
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
