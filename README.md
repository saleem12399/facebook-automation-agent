# Facebook Automation Agent

Saleem's Facebook Automation Agent — post, edit, delete, schedule and analyse Facebook Page posts through the **official Meta Graph API only**. **FULL-AUTO on the owner's own Page** (Entertaiment Hub): the agent posts by itself from its auto queue (every post carries a Gemini-written **title + description**), suggests **trending topics** in the Page's niche (Page data + labelled web search), shows the live **Page status** (what is performing / what is not), reads real insights and video performance, and **replies to comments by itself**. Approval-first stays the default for client Pages later; the dashboard has a mode toggle + kill switch (pause auto-posting at once). Every post — auto or approved — is visible in the dashboard with its text, time and live link, and written to the audit log.

**Course assignment, due Sun 29 Nov 2026** (replaces the WhatsApp agent as the submission after teacher feedback — the WhatsApp agent stays verified-working as fallback).

**Target Page: Entertaiment Hub** (~17,000 followers) — Page-configurable via env vars, never hardcoded. (Zen Ai Creative is OUT of this project.)

## Stack (free tiers only, Rs 0)
- Vercel Hobby (this service) + Meta Graph API + Google Gemini free tier (captions, titles, comment replies)
- Web trends: Google News RSS (free, no key) in the Page's niche — labelled "web trend", never Meta data
- No database in the MVP — drafts/queue/audit live in memory per serverless instance (same known limit as the WhatsApp agent; Supabase comes in Phase 7)

## Setup (parent / Meta-account side)
1. Meta app with the Facebook product + Page connected (Standard Access — own Page needs no App Review).
2. In Vercel, set these env vars (Production + Preview + Development):
   - `PAGE_ACCESS_TOKEN` — Page token for Entertaiment Hub (never in chat/files/repo)
   - `PAGE_ID` — the Page's numeric ID
   - `ADMIN_TOKEN` — dashboard sign-in token (generate a random one)
   - `GEMINI_API_KEY` — same key as the WhatsApp agent (free tier; model `gemini-3.6-flash` — 2.5/2.0-flash 404 with this key)
   - `APP_ID` (optional), `PAGE_NICHE` (optional — owner-confirmed niche/voice for captions and web-trend searches; default `entertainment` since the Page is Entertaiment Hub — confirm or change it later, never invented)
   - `GRAPH_API_VERSION` (optional, default `v26.0`)
3. Redeploy. Check `/health` — `configured.facebook` must be `true`.

## API (all `/api/*` need the `x-admin-token` header except `/health`)
| Route | What it does |
|---|---|
| `GET /health` | Service + mode (`full-auto` / `approval-first`) + configured flags + counts |
| `GET /api/page` | Token-health check: Page name, followers, or Meta's error (T16) |
| `GET /api/posts` | Live posts + engagement counts (likes/comments/shares) |
| `GET /api/posts/scheduled` | Scheduled posts on Meta |
| `GET /api/insights` | Totals + Top 5 posts + REAL Page insights (media-view metrics) |
| `GET /api/posts/:id/insights` | Per-post insights (lifetime) |
| `GET /api/videos` | Page videos + views / avg watch time (performance numbers only — the agent does not watch videos) |
| `GET /api/messages` | Conversations metadata (who + when + unread; needs `pages_messaging`) |
| `GET /api/topics` | Topic suggestions from best posts + comment questions + Gemini (no fake trending data) |
| `GET /api/topics/search?q=` | Search the Page's own posts/comments + Gemini angles |
| `GET /api/trends` | Trending in the niche: Page data + labelled web trends (Google News RSS) — never Meta data |
| `GET /api/status` | Live Page status: latest posts, recent comments, real insights, best/worst post, plain verdict |
| `POST /api/titles` | Gemini title + description from a short brief (every post carries both) |
| `POST /api/captions` | Gemini caption from a short brief |
| `POST /api/drafts` | Create a draft with title + description (text or photo URL, optional schedule 10 min–29 days) |
| `GET /api/drafts` | Approval queue (also the record of auto-posts) |
| `POST /api/drafts/:id/approve` | Publish now, or schedule on Meta (`{action:"now"\|"schedule", scheduleAt}`) — pending drafts only, never twice |
| `POST /api/drafts/:id/reject` | Reject — stays a draft, nothing posted |
| `POST /api/auto/queue` | Add a post to the auto queue (topic / title + description / photo / video) |
| `GET /api/auto/queue` | Auto queue + mode + paused state |
| `DELETE /api/auto/queue/:id` | Remove a queued (not posted) item |
| `POST /api/auto/generate` | Gemini writes a title + description per Topic → queues them (3 by default) |
| `POST /api/auto/run` | Publish the next queued item with its title + description — no approval (guards: agent off / approval mode / paused / empty queue / no token) |
| `POST /api/reels` | Publish a Reel from a public video URL (experimental — Reels can't be read back via API) |
| `POST /api/posts/:id/edit` | Edit post text — accepts `{title, description}` or `{message}` (app-created posts only — Meta's rule) |
| `DELETE /api/posts/:id` | Delete post (API may refuse — refusal + Business Suite fallback are returned honestly) |
| `GET /api/posts/:id/comments` | Comments on a post |
| `POST /api/comments/scan` | Comment auto-reply scan: finds unanswered comments, replies in full-auto mode (approval mode / dryRun only lists them) |
| `POST /api/comments/:id/reply` | Reply to a comment |
| `POST /api/comments/:id/hide` | Hide / unhide a comment |
| `DELETE /api/comments/:id` | Delete a comment |
| `GET /api/settings` | Mode (`auto` / `approval`) + kill switch (`autoPaused`) |
| `POST /api/settings` | Set mode / pause / resume |
| `GET /api/audit` | Activity log (every publish/edit/delete/approve/reject/auto-post/auto-reply) |

## Honest limits (do not promise otherwise)
- API posts to **Pages only** — never profiles or Groups.
- **Edit works only on posts the app itself created.**
- **Delete via API is restricted** — live test decides; fallback is manual delete in Business Suite.
- **Insights use June 2026 metric names** (`post_media_view`, `post_clicks`, `post_reactions_by_type_total`, `post_video_views`) — the retired `post_impressions` family fails the whole call.
- **Scheduling window: 10 min – 29 days** (validated in code).
- **Rate limits:** Page-token BUC budget scales with engaged users; usage headers are captured and shown in `/api/page` / `/api/insights` responses.
- **In-memory store:** a cold serverless instance loses drafts — create and approve in one session for the demo.

## Live tests (Phase 2–5)
Full plan T1–T20 in `../goals/facebook-automation-agent/hidden_files/phase-log.md` §9. They run AFTER the parent wires the real Page token — no live test is claimed passed before that.

## Repo / deploy
- Repo: https://github.com/saleem12399/facebook-automation-agent
- Live: https://facebook-automation-agent-two.vercel.app (the bare `facebook-automation-agent.vercel.app` belongs to someone else — never use it)
