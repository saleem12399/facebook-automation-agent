// Shared comment-reply logic — used by the manual scan (/api/comments/scan),
// the dashboard chat ("comments check karo"), and the Meta webhook (a new
// comment arrives -> the agent replies by itself, no scan tap needed).
// The mode gate (full-auto + kill switch off) lives in the CALLERS, not
// here — a manual reply from the dashboard always works; the webhook and
// the scan only auto-reply when the gate is open.

const { generateCommentReply } = require("./gemini");
const graph = require("./graph");
const store = require("./store");

// The comments nobody has answered yet (latest 5 posts, 10 each). A comment
// counts as answered when someone already replied to it (comment_count > 0)
// or the agent replied to it before.
async function listUnanswered() {
  const posts = await graph.listPosts(5);
  if (!posts.ok) return { ok: false, error: posts.error };
  const unanswered = [];
  for (const p of posts.posts || []) {
    const c = await graph.listComments(p.id, 10);
    if (!c.ok) continue;
    for (const cm of c.comments || []) {
      if (store.hasCommentReply(cm.id)) continue;
      if ((cm.comment_count || 0) > 0) continue;
      unanswered.push({ ...cm, postId: p.id });
    }
  }
  return { ok: true, unanswered };
}

// Reply to ONE comment with a short Gemini reply in the commenter's own
// language. Never answers the same comment twice (hasCommentReply guard).
async function replyToComment(commentId, commentText, postId) {
  if (store.hasCommentReply(commentId)) return { ok: false, reason: "already_replied" };
  const g = await generateCommentReply(commentText || "");
  // Propagate the structured quota metadata (retryAfterSeconds / rateLimited)
  // so callers can record a real retry time instead of null. (PagePilot,
  // 30 Nov 2026 — the reason string alone drops the retryDelay.)
  if (!g.ok) return { ok: false, reason: g.reason, retryAfterSeconds: g.retryAfterSeconds ?? null, rateLimited: g.rateLimited || false };
  const r = await graph.replyComment(commentId, g.text);
  if (!r.ok) return { ok: false, reason: `${r.error.code}: ${r.error.message}` };
  store.markCommentReplied(commentId, r.data.id || null, g.text);
  store.addAudit({ action: "comment_auto_replied", postId: postId || null, detail: `Auto-replied to comment "${(commentText || "").slice(0, 80)}" with: "${g.text.slice(0, 80)}"`, result: "replied" });
  return { ok: true, commentId, postId: postId || null, comment: commentText || "", reply: g.text, replyId: r.data.id || null };
}

// Scan + reply to unanswered comments (capped). `prelisted` lets the caller
// reuse a list it already fetched (the scan route does this so the dry-run
// and auto paths read the same list); without it the list is fetched here.
// Capped at 10 replies per scan, and STOPS EARLY on a Gemini 429 — never
// keep burning quota after a quota hit. (PagePilot, 30 Nov 2026.)
async function scanAndReply(prelisted) {
  let unanswered = prelisted;
  if (!unanswered) {
    const l = await listUnanswered();
    if (!l.ok) return { ok: false, error: l.error };
    unanswered = l.unanswered;
  }
  const capped = (unanswered || []).slice(0, 10);
  const replied = [];
  const skipped = [];
  let stoppedOnQuota = false;
  for (const cm of capped) {
    const r = await replyToComment(cm.id, cm.message || "", cm.postId);
    if (r.ok) { replied.push(r); continue; }
    skipped.push({ commentId: cm.id, reason: r.reason });
    if (/gemini_http_429/.test(String(r.reason || ""))) {
      stoppedOnQuota = true;
      store.setLastQuotaHit("gemini", r.retryAfterSeconds ?? null);
      break;
    }
  }
  return { ok: true, unanswered: capped, replied, skipped, stoppedOnQuota };
}

module.exports = { listUnanswered, replyToComment, scanAndReply };
