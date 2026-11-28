# Facebook Automation Agent

Saleem's Facebook Automation Agent — post, edit, delete, schedule and analyse Facebook Page posts through the **official Meta Graph API only**. Approval-first: nothing is published, edited or deleted until Saleem approves the exact post in the dashboard.

**Course assignment, due Sun 29 Nov 2026** (replaces the WhatsApp agent as the submission after teacher feedback — the WhatsApp agent stays verified-working as fallback).

**Target Page: Entertaiment Hub** (~17,000 followers) — Page-configurable via env vars, never hardcoded. (Zen Ai Creative is OUT of this project.)

## Stack (free tiers only, Rs 0)
- Vercel Hobby (this service) + Meta Graph API + Google Gemini free tier (captions)
- No database in the MVP — drafts/queue/audit live in memory per serverless instance (same known limit as the WhatsApp agent; Supabase comes in Phase 7)

## Setup (parent / Meta-account side)
1. Meta app with the Facebook product + Page connected (Standard Access — own Page needs no App Review).
2. In Vercel, set these env vars (Production + Preview + Development):
   - `PAGE_ACCESS_TOKEN` — Page token for Entertaiment Hub (never in chat/files/repo)
   - `PAGE_ID` — the Page's numeric ID
   - `ADMIN_TOKEN` — dashboard sign-in token (generate a random one)
   - `GEMINI_API_KEY` — same key as the WhatsApp agent (free tier; model `gemini-3.6-flash` — 2.5/2.0-flash 404 with this key)
   - `APP_ID` (optional), `PAGE_NICHE` (optional — owner-confirmed niche/voice for captions; empty = generic, never invented)
   - `GRAPH_API_VERSION` (optional, default `v26.0`)
3. Redeploy. Check `/health` — `configured.facebook` must be `true`.

## API (all `/api/*` need the `x-admin-token` header except `/health`)
| Route | What it does |
|---|---|
| `GET /health` | Service + mode (`approval-first`) + configured flags + counts |
| `GET /api/page` | Token-health check: Page name, followers, or Meta's error (T16) |
| `GET /api/posts` | Live posts + engagement counts (likes/comments/shares) |
| `GET /api/posts/scheduled` | Scheduled posts on Meta |
| `GET /api/insights` | Totals + Top 5 posts + REAL Page insights (media-view metrics) |
| `GET /api/posts/:id/insights` | Per-post insights (lifetime) |
| `POST /api/captions` | Gemini caption from a short brief |
| `POST /api/drafts` | Create a draft (text or photo URL, optional schedule 10 min–29 days) |
| `GET /api/drafts` | Approval queue |
| `POST /api/drafts/:id/approve` | Publish now, or schedule on Meta (`{action:"now"\|"schedule", scheduleAt}`) — pending drafts only, never twice |
| `POST /api/drafts/:id/reject` | Reject — stays a draft, nothing posted |
| `POST /api/posts/:id/edit` | Edit post text (app-created posts only — Meta's rule) |
| `DELETE /api/posts/:id` | Delete post (API may refuse — refusal + Business Suite fallback are returned honestly) |
| `GET /api/posts/:id/comments` | Comments on a post |
| `POST /api/comments/:id/reply` | Reply to a comment |
| `POST /api/comments/:id/hide` | Hide / unhide a comment |
| `DELETE /api/comments/:id` | Delete a comment |
| `GET /api/audit` | Activity log (every publish/edit/delete/approve/reject) |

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
