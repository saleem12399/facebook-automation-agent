# Facebook Automation Agent — API notes (MVP, Phases 2–5)

Target Page: Entertaiment Hub (~17,000 followers). Page-configurable via `PAGE_ID` + `PAGE_ACCESS_TOKEN` env vars. Never hardcode a Page.

## Auth
- Dashboard + all `/api/*` routes: `x-admin-token` header (or `?token=`). Token lives in Vercel env only.
- Graph API: `PAGE_ACCESS_TOKEN` (Page token, no expiry when generated properly — invalidated by password change / app removal / role loss; `/api/page` is the health check).

## Publishing flow (approval-first)
1. `POST /api/drafts` — `{message, photoUrl?, scheduledTime?}` → draft `pending`.
2. `POST /api/drafts/:id/approve` — `{action: "now"}` publishes immediately; `{action: "schedule", scheduleAt}` (or a draft with `scheduledTime`) schedules on Meta via `published=false` + `scheduled_publish_time` (Unix seconds). Only `pending` drafts can be approved — a second approve returns `already_decided` (T19).
3. `POST /api/drafts/:id/reject` — stays a draft.

## Scheduling window
Validated server-side: at least 10 minutes ahead, at most 29 days ahead. Outside the window → `400 schedule_too_soon` / `schedule_too_far` (T18 expects the far-side rejection).

## Edit / delete
- Edit: `POST /{post-id}` with `{message}`. Works only on app-created posts (Meta rule) — the dashboard marks agent posts with a badge; a refusal returns Meta's error code/message.
- Delete: `DELETE /{post-id}`. Restricted by Meta ("only select developers") — live test T10/T11 decides; a refusal returns the error + the Business Suite manual fallback.

## Insights (real — Page is above 100 likes)
- Page: `GET /{page-id}/insights?metric=post_media_view,post_clicks,post_reactions_by_type_total,post_video_views&period=days_28`.
- Post: same metrics, `period=lifetime`.
- Metric names live in `src/config.js` — never use the retired `post_impressions` family (fails the whole call since June 2026).
- Engagement counts (likes/comments/shares) come from the post object, not insights.

## Rate limits
- Page token: BUC 4,800 calls/24h × engaged users. `X-Business-Use-Case-Usage` / `X-App-Usage` headers are captured per call (`graph.getLastRateUsage()`); errors 32/80001 are surfaced with `rateLimited: true` — no blind retries.

## Gemini captions
- Model `gemini-3.6-flash` (2.5/2.0-flash 404 with this key). `maxOutputTokens: 8192`, NO `thinkingConfig` (returns 400). System prompt: generic/neutral voice + `PAGE_NICHE` env when the owner confirms the niche — never invent one.

## Mode: full-auto (owner Page) vs approval-first (client Pages)
- Owner decision 28 Nov 2026: Entertaiment Hub runs FULL-AUTO. `store.settings.mode` is `'auto'` by default; `'approval'` is the client-Page default. `POST /api/settings` switches mode; `autoPaused: true` is the kill switch (stops auto-posting at once without changing the mode). `/health.mode` reports `full-auto` or `approval-first`.
- The approval queue is kept in both modes: in auto mode it is the visible record; in approval mode it is the gate. Every auto-post is in the audit log with text, time and live link.

## Auto engine
- `POST /api/auto/generate` — reads top posts + comments, asks Gemini for topics, writes a caption per topic, queues them (3 by default, max 5).
- `POST /api/auto/queue` — add one item manually `{topic, caption, photoUrl?, videoUrl?, kind?}`.
- `POST /api/auto/run` — publishes the next `queued` item (text / photo / video via `file_url`). Guards, all failing WITHOUT posting: agent disabled, mode `approval`, `autoPaused`, empty queue, token missing (item stays queued on token-missing so it can post after wiring). A posted item is never published twice.
- A daily Vercel cron (once/day on Hobby) can call `POST /api/auto/run` — Meta holds scheduled posts itself, so no tighter scheduler is needed for the MVP.

## Topics (no fake trending)
- `GET /api/topics` — base topics from the Page's own top-5 posts (first hashtag or first 7 words) + questions found in comments, plus Gemini expansion. `GET /api/topics/search?q=` — matches in the Page's own posts/comments + Gemini angles. Sources are labelled in the response. Meta has NO trending-topics API — nothing here claims to be a trend feed. Web search for trends is NOT wired in the MVP (if added later, it must be labelled "web search", not Meta data).

## Videos
- `GET /{page-id}/videos` lists video posts (metadata). Views + avg watch time come from `/{video-id}/insights` (`post_video_views`, `post_video_avg_time_watched`, lifetime). The dashboard says plainly: performance numbers only — the agent does not play/watch video.
- Video posts: `POST /{page-id}/videos` with `file_url` (Meta fetches the file). Reels: `POST /{page-id}/video_reels` start → upload bytes → finish (experimental, live test pending). Reels cannot be read/updated/deleted via API afterwards.

## Messages
- `GET /{page-id}/conversations` (metadata only: participants, updated_time, unread_count). Needs `pages_messaging` permission. Message content is not opened in the dashboard.
