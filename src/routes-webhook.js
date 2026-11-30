// Meta webhook — comment auto-reply WITHOUT a scan tap.
// Meta calls GET /webhook once to verify the callback URL (hub.challenge),
// then POSTs a feed event for every new comment on the Page. The handler
// replies with the same shared logic as the manual scan (commentReply.js),
// only when the auto gate is open (full-auto + kill switch off).
// This router is PUBLIC (Meta calls it without the admin token) — it never
// returns a secret, and it never acts when the gate is closed. The 200 is
// sent to Meta immediately; the reply work happens after it (Meta retries
// if we are slow, and the hasCommentReply guard prevents double-replies).

const express = require("express");
const config = require("./config");
const store = require("./store");
const { replyToComment } = require("./commentReply");

const router = express.Router();

// Verification: Meta sends hub.mode=subscribe + hub.verify_token +
// hub.challenge; echo the challenge back only when the token matches.
router.get("/", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && token && config.webhookVerifyToken && token === config.webhookVerifyToken) {
    return res.status(200).send(String(challenge));
  }
  return res.status(403).send("Forbidden");
});

router.post("/", async (req, res) => {
  res.status(200).send("EVENT_RECEIVED");
  try {
    const body = req.body || {};
    if (body.object !== "page") return;
    for (const entry of body.entry || []) {
      for (const change of entry.changes || []) {
        if (change.field !== "feed") continue;
        const v = change.value || {};
        if (v.item !== "comment" || v.verb !== "add") continue;
        const commentId = v.comment_id;
        const message = v.message || "";
        const postId = v.post_id || null;
        if (!commentId) continue;
        // Never answer the Page's own comments (incl. the agent's replies).
        if (v.sender_id && config.pageId && String(v.sender_id) === String(config.pageId)) continue;
        if (!store.settings.agentEnabled || store.settings.mode !== "auto" || store.settings.autoPaused) continue;
        const r = await replyToComment(commentId, message, postId);
        store.addAudit({ action: "webhook_comment", postId, detail: `Webhook comment ${commentId}: ${r.ok ? "replied" : `skipped (${r.reason})`}.`, result: r.ok ? "replied" : "skipped" });
        if (r.ok) void require("./push").notifyEvent("webhook_replied", {}).catch(() => {});
        // QA P2-8: the webhook path never goes through normalizeGemini, so
        // a Gemini 429 here used to land only in the audit log. Push the
        // deduped quota alert, like the scan path does.
        else if (/gemini_http_429/.test(String(r.reason || ""))) void require("./push").notifyQuota("gemini", r.retryAfterSeconds ?? null).catch(() => {});
      }
    }
  } catch (e) {
    // Never throw back at Meta — the 200 is already sent.
  }
});

module.exports = router;
