# Facebook Automation Agent — API notes (MVP, Phases 2–5)

Target Page: Entertaiment Hub (~17,000 followers). Page-configurable via `PAGE_ID` + `PAGE_ACCESS_TOKEN` env vars. Never hardcode a Page.

## Auth
- Dashboard + all `/api/*` routes: `x-admin-token` header (or `?token=`). Token lives in Vercel env only.
- Graph API: `PAGE_ACCESS_TOKEN` (Page token, no expiry when generated properly — invalidated by password change / app removal / role loss; `/api/page` is the health check).

## Publishing flow (approval-first)
1. `POST /api/drafts` — `{title?, description?, message?, photoUrl?, scheduledTime?}` → draft `pending`. Every draft carries a Gemini-written **TITLE + DESCRIPTION** (owner confirmation 28 Nov ~17:24 PKT): the published message for text/photo posts is the composed `title + "\n\n" + description`; a raw `message` is still accepted for backwards compatibility.
2. `POST /api/drafts/:id/approve` — `{action: "now"}` publishes immediately; `{action: "schedule", scheduleAt}` (or a draft with `scheduledTime`) schedules on Meta via `published=false` + `scheduled_publish_time` (Unix seconds). Only `pending` drafts can be approved — a second approve returns `already_decided` (T19).
3. `POST /api/drafts/:id/reject` — stays a draft.

## Titles + descriptions (owner confirmation 28 Nov ~17:24 PKT)
- `POST /api/titles` — `{brief}` → Gemini `{title, description}` (model `gemini-3.6-flash`, 8192 tokens, no thinkingConfig). The compose form fills title + description from it; the agent publishes WITH them and can edit them back in afterwards.
- Video posts use the native title + description fields (`POST /{page-id}/videos` with `title`, `description`); text/photo posts publish the composed message. `POST /api/auto/generate` writes a title + description per topic; `POST /api/auto/run` publishes with them. `POST /api/posts/:id/edit` accepts `{title, description}` (composed into the message) or a raw `{message}` — the "likh ke update karke upload kar de" flow. Edit still works only on app-created posts (Meta rule).

## Page status — the Page under its control (owner confirmation 28 Nov ~17:24 PKT)
- `GET /api/status` — one live view: Page info + fan count, latest 5 posts with engagement, recent comments, real insights totals (views, clicks), best/worst post, average engagement per post, a plain-language verdict ("kya chal raha hai / kya nahi chal raha"), and how many recent comments are waiting for a reply. Every number comes from the live Page; without the token it returns the honest `page_not_configured` 503 instead of fake data.

## Comments — read + auto-reply (owner confirmation 28 Nov ~17:24 PKT)
- `POST /api/comments/scan` — reads recent comments on the Page's latest 5 posts (10 each), finds the ones nobody has answered yet, and — in FULL-AUTO mode with the kill switch off — replies to each with a short Gemini reply in the commenter's own language. Every auto-reply is in the audit log WITH the comment it answered, and the comment is marked replied so it is never answered twice. In approval mode (or `?dryRun=true`) the scan only LISTS unanswered comments — nothing is posted. A comment counts as answered when someone already replied to it (`comment_count > 0`) or the agent replied before. Permissions: `pages_read_user_content` + `pages_manage_engagement`.
- Manual reply/hide/delete: `POST /api/comments/:id/reply`, `POST /api/comments/:id/hide`, `DELETE /api/comments/:id` (dashboard buttons on each comment).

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
- `POST /api/auto/generate` — reads top posts + comments, asks Gemini for topics, writes a **title + description** per topic, queues them (3 by default, max 5).
- `POST /api/auto/queue` — add one item manually `{topic, title?, description?, caption?, photoUrl?, videoUrl?, kind?}` (caption is composed from title + description when not given).
- `POST /api/auto/run` — publishes the next `queued` item (text / photo / video via `file_url`), with its title + description (video: native fields; text/photo: composed message). Guards, all failing WITHOUT posting: agent disabled, mode `approval`, `autoPaused`, empty queue, token missing (item stays queued on token-missing so it can post after wiring). A posted item is never published twice.
- A daily Vercel cron (once/day on Hobby) can call `POST /api/auto/run` — Meta holds scheduled posts itself, so no tighter scheduler is needed for the MVP.

## Topics + trending (no fake Meta trending)
- `GET /api/topics` — base topics from the Page's own top-5 posts (first hashtag or first 7 words) + questions found in comments, plus Gemini expansion. `GET /api/topics/search?q=` — matches in the Page's own posts/comments + Gemini angles. Sources are labelled in the response.
- `GET /api/trends` (owner confirmation 28 Nov ~17:24 PKT) — **trending in the Page's niche, from two labelled sources**: (a) the Page's own data (top posts + comment questions, source "your Page data") and (b) **WEB SEARCH** — Google News RSS in the niche (`PAGE_NICHE`, default "entertainment"), source labelled "web trend", DuckDuckGo Instant Answer as fallback. Meta has NO trending-topics API — web trends are NEVER presented as Meta data. An empty web list means the search found nothing new; the Page-data topics are the fallback, never invented trends. Server-side, free, no API key; 8s timeout so a slow search never blocks the dashboard.

## Videos
- `GET /{page-id}/videos` lists video posts (metadata). Views + avg watch time come from `/{video-id}/insights` (`post_video_views`, `post_video_avg_time_watched`, lifetime). The dashboard says plainly: performance numbers only — the agent does not play/watch video.
- Video posts: `POST /{page-id}/videos` with `file_url` (Meta fetches the file). Reels: `POST /{page-id}/video_reels` start → upload bytes → finish (experimental, live test pending). Reels cannot be read/updated/deleted via API afterwards.

## Messages
- `GET /{page-id}/conversations` (metadata only: participants, updated_time, unread_count). Needs `pages_messaging` permission. Message content is not opened in the dashboard.
