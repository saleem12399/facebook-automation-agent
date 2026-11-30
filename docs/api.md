# Facebook Automation Agent — API notes (MVP, Phases 2–5 + PagePilot)

Target Page: Entertaiment Hub (~17,000 followers). Page-configurable via `PAGE_ID` + `PAGE_ACCESS_TOKEN` env vars. Never hardcode a Page.

## Auth
- Dashboard + all `/api/*` routes: `x-admin-token` header (or `?token=<admin-token>`). Token lives in Vercel env only.
- Graph API: `PAGE_ACCESS_TOKEN` (Page token, no expiry when generated properly — invalidated by password change / app removal / role loss; `/api/page` is the health check).

## Normalised error shape (PagePilot, 30 Nov 2026)
Every failure from every `/api/*` route (and from the Express error
middleware, e.g. a bad upload) returns the same envelope:
```json
{ "ok": false, "error": "<stable-code>", "category": "quota|auth|validation|network|timeout|platform|server", "provider": "gemini|facebook|system", "detail": "<human-readable>", "retryAfterSeconds": 30, "retryable": true, "rateLimited": true }
```
- Quota: `error: "quota_exceeded"`, `category: "quota"`, `provider: "gemini"|"facebook"`, `retryAfterSeconds` from Meta's `Retry-After` response header or Google's `retryDelay` (`"30s"` → `30`), `retryable: true`. Quota rejections are NEVER auto-retried — the dashboard shows a manual Retry button and respects `Retry-After`. A real 429 is also recorded as the last quota hit (see `/api/notifications`).
- Auth: `"unauthorized"` (401), `"invalid_token"` (Meta 190), `"permission_denied"` (Meta 10/200/283), `category: "auth"`.
- Timeout: `"timeout"`, `category: "timeout"` — Graph and Gemini fetches abort after 25s.
- Network: `"network_error"`, `category: "network"`. Validation: the existing codes (`empty_message`, `bad_schedule_time`, …), `category: "validation"`. Platform (Meta restriction / missing server config): `category: "platform"`.
- Every success response also carries `rateLimited: false` and `rateUsage` (the last `X-App-Usage` / `X-Business-Use-Case-Usage` headers seen from Meta, or `null`).

## Publishing flow
1. `POST /api/drafts` — `{title?, description?, message?, photoUrl?, scheduledTime?}` → draft `pending`. Every draft carries a Gemini-written **TITLE + DESCRIPTION** (owner confirmation 28 Nov ~17:24 PKT): the published message for text/photo posts is the composed `title + "\n\n" + description`; a raw `message` is still accepted for backwards compatibility.
2. `POST /api/drafts/:id/approve` — `{action: "now"}` publishes immediately; `{action: "schedule", scheduleAt}` (or a draft with `scheduledTime`) schedules on Meta via `published=false` + `scheduled_publish_time` (Unix seconds). Only `pending` drafts can be approved — a second approve returns `already_decided` (T19).
3. `POST /api/drafts/:id/reject` — stays a draft.

## Titles + descriptions (owner confirmation 28 Nov ~17:24 PKT)
- `POST /api/titles` — `{brief}` → Gemini `{title, description}` (model `gemini-3.6-flash`, 8192 tokens, no thinkingConfig). The compose form fills title + description from it; the agent publishes WITH them and can edit them back in afterwards.
- Video posts use the native title + description fields (`POST /{page-id}/videos` with `title`, `description`); text/photo posts publish the composed message. `POST /api/auto/generate` writes a title + description per topic; `POST /api/auto/run` publishes with them. `POST /api/posts/:id/edit` accepts `{title, description}` (composed into the message) or a raw `{message}` — the "likh ke update karke upload kar de" flow. Edit still works only on app-created posts (Meta rule).

## Page status — the Page under its control (owner confirmation 28 Nov ~17:24 PKT)
- `GET /api/status` — one live view: Page info + fan count, latest 5 posts with engagement, recent comments, real insights totals (views, clicks), best/worst post, average engagement per post, a plain-language verdict ("kya chal raha hai / kya nahi chal raha"), and how many recent comments are waiting for a reply. Every number comes from the live Page; without the token it returns the honest `page_not_configured` 503 instead of fake data.

## Comments — read + auto-reply (owner confirmation 28 Nov ~17:24 PKT)
- `POST /api/comments/scan` — reads recent comments on the Page's latest 5 posts (10 each), finds the ones nobody has answered yet, and — in FULL-AUTO mode with the kill switch off — replies to each with a short Gemini reply in the commenter's own language. Every auto-reply is in the audit log WITH the comment it answered, and the comment is marked replied so it is never answered twice. In approval mode (or `?dryRun=true`) the scan only LISTS unanswered comments — nothing is posted. A comment counts as answered when someone already replied to it (`comment_count > 0`) or the agent replied before. Permissions: `pages_read_user_content` + `pages_manage_engagement`. Scan cap (PagePilot, 30 Nov 2026): at most 10 replies per scan, and the scan STOPS EARLY on a Gemini 429 (no more quota burned; the hit is recorded as the last quota hit and the response carries `stoppedOnQuota: true`). The Meta webhook path still uses the uncapped shared scan in `commentReply.js`.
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
- `POST /api/auto/run` — publishes the next `queued` item (text / photo / video via `file_url`), with its title + description (video: native fields; text/photo: composed message). Guards, all failing WITHOUT posting: agent disabled, mode `approval`, `autoPaused`, empty queue, token missing (item stays queued on token-missing so it can post after wiring). A posted item is never published twice. Every run — success or failure — is recorded in `store.lastAutoRun` (`{at, result, error}`), surfaced by `GET /api/overview`.
- A daily Vercel cron (once/day on Hobby) can call `POST /api/auto/run` — Meta holds scheduled posts itself, so no tighter scheduler is needed for the MVP.

## Topics + trending (no fake Meta trending)
- `GET /api/topics` — base topics from the Page's own top-5 posts (first hashtag or first 7 words) + questions found in comments, plus Gemini expansion. `GET /api/topics/search?q=` — matches in the Page's own posts/comments + Gemini angles. Sources are labelled in the response.
- `GET /api/trends` (owner confirmation 28 Nov ~17:24 PKT) — **trending in the Page's niche, from two labelled sources**: (a) the Page's own data (top posts + comment questions, source "your Page data") and (b) **WEB SEARCH** — Google News RSS in the niche (`PAGE_NICHE`, default "entertainment"), source labelled "web trend", DuckDuckGo Instant Answer as fallback. Meta has NO trending-topics API — web trends are NEVER presented as Meta data. An empty web list means the search found nothing new; the Page-data topics are the fallback, never invented trends. Server-side, free, no API key; 8s timeout so a slow search never blocks the dashboard.

## Videos
- `GET /{page-id}/videos` lists video posts (metadata). Views + avg watch time come from `/{video-id}/insights` (`post_video_views`, `post_video_avg_time_watched`, lifetime). The dashboard says plainly: performance numbers only — the agent does not play/watch video.
- Video posts: `POST /{page-id}/videos` with `file_url` (Meta fetches the file). Reels: `POST /{page-id}/video_reels` start → upload bytes → finish (experimental, live test pending). Reels cannot be read/updated/deleted via API afterwards.

## Messages
- `GET /{page-id}/conversations` (metadata only: participants, updated_time, unread_count). Needs `pages_messaging` permission. Message content is not opened in the dashboard.

## Dashboard chat (POST /api/chat, POST /api/chat/stream, POST /api/chat/:id/cancel)
- `POST /api/chat` — `{message, history?}` (history: last 6 messages, `{who:"you"|"agent", text}`). Gemini routes the instruction to ONE action (`post_now`, `draft_post`, `schedule_post`, `scan_comments`, `show_status`, `show_trends`, `suggest_topics`, `queue_auto`, `run_auto`, `pause`, `resume`, `edit_post`, `delete_post`, `delete_old`, `answer`); the server executes it and answers in simple Roman Urdu. Delete is the only destructive action — it always asks first and waits for a `"haan"` on the NEXT message (in-memory `pendingChatAction`; a stateless history fallback re-lists old posts when the instance recycled). Response: `{ok:true, reply, action, result?}`. A Gemini failure returns the normalised envelope plus a Roman Urdu `reply` (`"Gemini se baat nahi ho rahi — thodi der baad phir likho."`).
- `POST /api/chat/stream` — Server-Sent Events (`Content-Type: text/event-stream`), same routing + execution as `/api/chat`. Events, in order:
  - `job` `{jobId}` — emitted first; use it for cancel.
  - `stage` `{stage:"thinking"|"working"|"executing", label}`
  - `step` `{step, total, label, state:"active"|"done"|"failed"}` — steps complete ONLY after the execution returns successfully.
  - `delta` `{text}` — streamed reply text, **`answer` actions ONLY**, real Gemini `streamGenerateContent` (`alt=sse`). Tool actions never get deltas.
  - `result` `{reply, action, result}` — final reply. When Gemini streaming is unavailable (no key, 429, 404, network), the full reply arrives as this single `result` with `streamFallback: true` (and `streamError`) — never fake deltas.
  - `error` `{error, category, provider, detail, retryAfterSeconds, retryable, rateLimited}` — e.g. `quota_exceeded` from a Gemini 429, or `cancelled`.
  - `done` `{jobId}` — always last.
  Falls back to `POST /api/chat` if SSE fails. `delete_post` still asks for confirmation first (as a `result` with the question); a pending `"haan"/"nahi"` is handled in-stream (in-memory pending only — the stateless history fallback stays on `POST /api/chat`).
- `POST /api/chat/:id/cancel` — best-effort cancel: sets an in-memory flag in the job registry; execution checks it between steps and aborts. Returns `{ok:true, cancelled, id, note}` — `cancelled:false` means no running job with that id (it may already have finished). Serverless caveat: the flag lives in one instance only, and an in-flight Graph/Gemini fetch is not killed mid-flight — closing the SSE connection is the primary cancel.

## Uploads from the owner's phone
- `POST /api/upload/photo` — `{title?, description?, message?, imageData, filename?}` where `imageData` is a base64 data URL (`image/jpeg|png|webp|gif`, max 8 MB decoded). Decoded server-side and forwarded to Meta `/{page-id}/photos` as multipart `source`. Publishes NOW (no schedule yet). Returns `{ok:true, postId, permalink}`. Validation failures (`empty_message`, `empty_image`, `bad_image`, `image_too_large`) are 400s in the normalised envelope; a Meta refusal is a 503 in the envelope and is written to the audit log as `upload_failed`.
- `POST /api/upload/video` — multipart/form-data, field `video`, `{title?, description?}` (at least one required). Video files only, max 50 MB (multer, memory storage — no disk writes, serverless-safe). Forwarded to Meta `/{page-id}/videos` as multipart `source`; publishes NOW as a regular Page video post (Reels stay URL-based). Returns `{ok:true, postId, permalink}`. A non-video file returns `400 not_a_video` in the JSON envelope (Express error middleware — never an HTML 500); oversize returns `400 file_too_large`.

## Webhook (comment auto-reply, no scan tap)
- `POST /api/webhook/subscribe` — subscribes the Page to `feed` webhook events (`/{page-id}/subscribed_apps`, `subscribed_fields: "feed"`). The Meta app's Webhooks product must be configured first (callback URL `https://facebook-automation-agent-two.vercel.app/webhook` + `WEBHOOK_VERIFY_TOKEN` in the Meta app dashboard). Returns `{ok:true, subscribed, webhookConfigured}`. Writes `webhook_subscribed` to the audit log.
- `GET /api/webhook/status` — returns `{ok:true, webhookConfigured, subscribedApps}` (from `/{page-id}/subscribed_apps`). Note the platform limit: the app is Unpublished, so Meta sends only test events — no real comment event arrives until App Review + Business Verification. Scan-based replies (`POST /api/comments/scan`) are the honest path until then.

## Global search (PagePilot, 30 Nov 2026)
- `GET /api/search?q=&type=&limit=&offset=` — substring, case-insensitive, paginated search across: live Page posts (`post`), drafts (`draft`), auto queue (`queue`), scheduled posts (`scheduled`, both in-memory drafts and Meta's `scheduled_posts`), audit/activity (`activity`), comments on the top posts (`comment`), topics/ideas from top posts (`topic`). `type` defaults to `all` (plurals accepted: `posts`, `drafts`, …; unknown type → `400 bad_type`). `limit` defaults to 20, max 25. Returns `{ok, query, total, results:[{type, id, title, excerpt, date, status, postId?, actions?}], nextOffset}` (`nextOffset: null` when there is no next page). Live fetches are bounded (one `listPosts(50)` + comments on the top 3 posts, one `listScheduledPosts(25)`) so it stays well under 10s; a live failure never kills the search — in-memory results still return with a `note`.

## Overview aggregate (PagePilot, 30 Nov 2026)
- `GET /api/overview` — one call for the dashboard Overview page. Returns `{ok, overview:{facebookConnected, agentEnabled, mode, autoPaused, postsToday, scheduledCount, draftsCount, pendingDrafts, commentsReceived, repliesSent, automation:{status, lastRunAt, lastRunResult, lastRunError, queueLength, nextItem}, recentActivity:[5], pendingActions:[], failedOperations:[], notes:[]}}`.
  - `postsToday` = latest 25 live posts filtered by the PKT date; `null` (with a note) when the live call fails — never a 0 dressed as real.
  - `commentsReceived` is always `null` with a note: the API only ever reads comments on the latest 5 posts, so no Page-wide total exists.
  - `repliesSent` / `failedOperations` / `recentActivity` are scanned from the audit log (last 200 entries, in-memory cap).
  - `automation.status` is `disabled | paused | approval | ready | empty`; `lastRunAt`/`lastRunResult`/`lastRunError` come from `store.lastAutoRun`, set on EVERY `runNextAutoItem()` call (success or failure).

## Notifications (PagePilot, 30 Nov 2026)
- `GET /api/notifications` — derived from the audit log (failures, quota hits, replies sent, publishes) + the last real quota hit. Returns `{ok, notifications:[{id, at, severity, kind, title, detail, read}], unreadCount}` (newest 50; `severity` is `info|warning|error`, `kind` is `failure|quota|publish|reply|draft|delete|automation|<audit action>`). Read state is the in-memory `notificationsRead` set — a redeploy clears it.
- `POST /api/notifications/read` — `{ids:[...]}` marks those read, or `{all:true}` marks all current ones read. Returns `{ok:true, read:<count|"all">}`. Empty body → `400 empty_ids`.

## Phone push notifications (Web Push / VAPID, 30 Nov 2026)
- Web Push with VAPID (`web-push` 4.0.0). Service worker `public/sw.js` (served at `/sw.js`) shows the notification on a `push` event; tapping it opens/focuses the dashboard. Client subscribes in `public/index.html` (Settings → "Phone notifications" card) after login; permission is only ever asked from a tap, never on load.
- Subscriptions live in **Upstash Redis** (Vercel Marketplace, free, no card) via `src/pushStore.js` — one key per subscription (`push:subs:<sha256(endpoint)>`), plus `push:seen:<postId>` (scheduled-post dedupe), `push:quota:<provider>` (30-min quota-push dedupe, claimed atomically with `SET NX EX 1800` and released when a send delivers nothing), `push:sched:<postId>` (scheduled posts waiting to go live — written at schedule time, diffed against live posts by `/push/check-scheduled`), and `push:dedupe:<name>` (generic 30-min claim, e.g. the auto-run page-token-missing alert). Env vars `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` (legacy `KV_REST_API_*` names accepted). If the store is not provisioned, push sends are skipped (never crash a request) and `/health` reports `push.store:false`; the Settings card shows the one-time install step. Never stored in the repo (it is public), in-memory, or in `localStorage` (except the client's own endpoint/denied flags).
- VAPID keys live in Vercel env (`VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT=mailto:salemjan089@gmail.com`) — never in the repo, chat, or any file. `/health` reports `push:{vapid, store}` booleans only; `push.store` means the store was REACHABLE (a cheap PING, cached 60s, never blocking `/health`), not just "env vars present" — before the first ping lands after a cold start it provisionally reports vars-present.
- `GET /api/push/vapid-key` — **public** (no admin token; the public key is public by design). Returns `{ok:true, vapidPublicKey}` or 503 `push_not_configured`.
- `POST /api/push/subscribe` — admin-gated. Body = PushSubscription JSON `{endpoint, keys:{p256dh, auth}}` (+ `userAgent`). Upsert by endpoint hash. Returns `{ok:true, subscribed:true}`; 503 `push_store_not_configured` when Upstash is not installed.
- `POST /api/push/unsubscribe` — admin-gated. Body `{endpoint}`. Deletes the subscription. Returns `{ok:true, unsubscribed, found}` — `found:false` when nothing was stored for that endpoint (no deletion claimed); 503 `push_store_not_configured` when Upstash is not installed.
- `POST /api/push/enabled` — admin-gated. Body `{endpoint, enabled}`. Toggles sends per subscription without unsubscribing (re-enabling is instant). 503 `push_store_not_configured` when the store is absent; 404 when the subscription itself is unknown.
- `GET /api/push/status` — admin-gated. Returns `{ok:true, configured, storeConfigured, subscriptions, enabled}` (counts only, never subscription contents). With `?endpoint=…` it also returns `device:{subscribed, enabled}` for that device — the Settings toggle reads this, so turning it OFF stays OFF.
- `POST /api/push/test` — admin-gated. Sends a REAL test push to all enabled subscriptions (or only `body.endpoint`). Returns `{ok:true, sent, failed}` (counts only); when nothing could be sent the `note` says why — VAPID keys missing, store not installed, or no subscriptions.
- `POST /api/push/check-scheduled` — admin-gated (header `x-admin-token` or `?token=<admin-token>`). Diffs the PERSISTED scheduled list (`push:sched:<postId>`, written into the Upstash store at schedule time by the approve route and by chat scheduling) against live posts (latest 50); pushes once per newly published post. Dedupe: a post is marked `push:seen` only AFTER a push actually delivered (`sent > 0`) — if nothing was sent, the record is kept and the next pinger run retries. Records for posts Meta no longer knows (deleted/expired schedule) are pruned; transient Graph failures never prune. Returns `{ok:true, newlyPublished:[{postId, title}], waiting}`. Drive it with a free cron-job.org pinger every 15 min (see checklist); Vercel Hobby cron is once/day only, so it is only a backup (up to 24 h delay). Until a pinger is enabled, scheduled-post notifications may lag until the next dashboard visit. Note: posts scheduled outside this app (e.g. directly in Business Suite) are not in the persisted list and are not detected.
- Triggers (fire-and-forget `notifyEvent` next to the existing audit calls; a push failure never fails the request): draft approve publish/schedule, photo/video upload publish, chat publish/schedule, Reel publish, auto-post success/failure, comments scan complete (not dry-run) + manual reply + webhook reply, chat edit/delete/bulk-delete completions, publish/edit/delete failures. Quota pushes hook the central `normalizeGraph`/`normalizeGemini` 429 paths with a 30-min per-provider dedupe. Interactive composer failures (`/api/captions`, `/api/titles`) never push — the user is looking at the dashboard. Dead subscriptions (404/410 from the push service) are deleted quietly on send.
- **APK limitation (honest):** Web Push does NOT work inside the FB AutoPilot APK — Android WebView has no Push API. The Settings card detects this (`PushManager` missing) and says so plainly, pointing Saleem to Android Chrome. Native APK push (Capacitor PushNotifications + FCM) is a separate follow-up build, not this one.
- The in-app Notifications page (`GET /api/notifications`, audit-derived) is reused — every push event already has an audit entry, so the in-app list and the phone alert agree; no second notifications system was built.
