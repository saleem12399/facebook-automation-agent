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
