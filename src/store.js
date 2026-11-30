// In-memory store for the single-Page MVP (Entertaiment Hub).
//
// LIMIT (be honest about it): a Vercel serverless instance can be recycled,
// so drafts kept only here can disappear — same known limit as the WhatsApp
// agent's store. For tomorrow's demo this is acceptable: drafts are created
// and approved/posted in one session. Durable storage (Supabase) is Phase 7,
// when scheduled queues and client tokens must survive restarts.
//
// MODE (owner decision, 28 Nov 2026 ~17:21 PKT): the OWNER'S own Page runs
// FULL-AUTO — the agent posts by itself from the auto queue, no approval
// gate. Client Pages later stay approval-first by default. The mode lives
// in settings.mode ('auto' | 'approval') with a kill switch
// (settings.autoPaused) that stops auto-posting immediately. The approval
// queue is KEPT: in auto mode it is the record of what was posted (every
// auto-post is visible with its text, time and live link), and in approval
// mode it is the gate. Every publish/edit/delete is written to the audit log.

const drafts = new Map(); // draftId -> draft record
const agentPosts = new Map(); // postId -> {postId, draftId, createdAt, permalinkUrl}
const audit = []; // newest last; listAudit returns newest first
const autoQueue = new Map(); // autoItemId -> auto queue item
const repliedComments = new Map(); // commentId -> {replyId, at, text}

const settings = {
  agentEnabled: true, // master on/off for publishing (auto + approval)
  mode: "auto", // 'auto' = owner Page posts by itself; 'approval' = approval-first (client Pages)
  autoPaused: false, // kill switch: true = auto-posting paused immediately
};

let seq = 0;
function nextId(prefix) {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq}`;
}

function addDraft({ message, title, description, photoUrl, scheduledTime, source, brief }) {
  const id = nextId("dft");
  const draft = {
    id,
    message: message || "",
    title: title || "",
    description: description || "",
    photoUrl: photoUrl || "",
    type: photoUrl ? "photo" : "text",
    scheduledTime: scheduledTime || null, // ISO string or null (publish now)
    source: source || "manual", // "manual" or "gemini"
    brief: brief || "",
    status: "pending", // pending | approved | rejected | published | scheduled | failed
    createdAt: new Date().toISOString(),
    decidedAt: null,
    postId: null,
    permalinkUrl: null,
    error: null,
  };
  drafts.set(id, draft);
  return draft;
}

function getDraft(id) {
  return drafts.get(id) || null;
}

function listDrafts(limit = 50) {
  return [...drafts.values()]
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    .slice(0, limit);
}

function setDraftStatus(id, status, extra = {}) {
  const draft = drafts.get(id);
  if (!draft) return null;
  draft.status = status;
  draft.decidedAt = new Date().toISOString();
  Object.assign(draft, extra);
  return draft;
}

function recordAgentPost({ postId, draftId, permalinkUrl }) {
  if (!postId) return;
  agentPosts.set(postId, { postId, draftId: draftId || null, createdAt: new Date().toISOString(), permalinkUrl: permalinkUrl || "" });
}

function isAgentPost(postId) {
  return agentPosts.has(postId);
}

function listAgentPosts() {
  return [...agentPosts.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

function addAudit({ action, draftId, postId, detail, result }) {
  const entry = {
    at: new Date().toISOString(),
    actor: "admin",
    action,
    draftId: draftId || null,
    postId: postId || null,
    detail: detail || "",
    result: result || "",
  };
  audit.push(entry);
  if (audit.length > 200) audit.splice(0, audit.length - 200);
  return entry;
}

function listAudit(limit = 50) {
  return [...audit].reverse().slice(0, limit);
}

// --- Auto queue (full-auto mode) ---
// An auto item is a post the agent will publish by itself: {topic, brief,
// caption, photoUrl?, videoUrl?, kind: 'text'|'photo'|'video',
// status: queued|posted|failed, createdAt, postedAt, postId, permalinkUrl,
// error}. The agent builds the queue from Topics (Gemini + Page data);
// POST /api/auto/run publishes the next queued item. A posted item is never
// published twice (status gate, same duplicate protection as drafts).

function addAutoItem({ topic, brief, title, description, caption, photoUrl, videoUrl, kind }) {
  const id = nextId("auto");
  const item = {
    id,
    topic: topic || "",
    brief: brief || "",
    title: title || "",
    description: description || "",
    caption: caption || "",
    photoUrl: photoUrl || "",
    videoUrl: videoUrl || "",
    kind: kind || (videoUrl ? "video" : photoUrl ? "photo" : "text"),
    status: "queued",
    createdAt: new Date().toISOString(),
    postedAt: null,
    postId: null,
    permalinkUrl: null,
    error: null,
  };
  autoQueue.set(id, item);
  return item;
}

function getAutoItem(id) {
  return autoQueue.get(id) || null;
}

function listAutoQueue(limit = 50) {
  return [...autoQueue.values()]
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
    .slice(0, limit);
}

function nextQueuedAutoItem() {
  return [...autoQueue.values()]
    .filter((i) => i.status === "queued")
    .sort((a, b) => (a.createdAt < b.createdAt ? 1 : 0))[0] || null;
}

function setAutoItemStatus(id, status, extra = {}) {
  const item = autoQueue.get(id);
  if (!item) return null;
  item.status = status;
  if (status === "posted") item.postedAt = new Date().toISOString();
  Object.assign(item, extra);
  return item;
}

function removeAutoItem(id) {
  return autoQueue.delete(id);
}

// Comment auto-reply tracking: a comment counts as answered when it is in
// this map OR its comment_count is > 0 (someone already replied) — the
// scanner never double-replies.
function markCommentReplied(commentId, replyId, text) {
  repliedComments.set(commentId, { replyId: replyId || null, at: new Date().toISOString(), text: text || "" });
}

function hasCommentReply(commentId) {
  return repliedComments.has(commentId);
}

function listRepliedComments(limit = 50) {
  return [...repliedComments.entries()].reverse().slice(0, limit).map(([commentId, v]) => ({ commentId, ...v }));
}

function counts() {
  const pending = [...drafts.values()].filter((d) => d.status === "pending").length;
  const queued = [...autoQueue.values()].filter((i) => i.status === "queued").length;
  return {
    drafts: drafts.size,
    pendingDrafts: pending,
    agentPosts: agentPosts.size,
    auditEntries: audit.length,
    autoQueued: queued,
    autoPosted: [...autoQueue.values()].filter((i) => i.status === "posted").length,
  };
}

// Dashboard chat: one pending destructive action at a time (currently only
// delete). The chat asks "yeh post delete kar dun?", the owner's next
// "haan" executes it, "nahi" cancels it. In-memory like everything else
// here — a redeploy clears it (safe: nothing executes without a fresh yes).
let pendingChatAction = null;
function setPendingChatAction(a) { pendingChatAction = a; }
function getPendingChatAction() { return pendingChatAction; }
function clearPendingChatAction() { pendingChatAction = null; }

// --- PagePilot state (added 30 Nov 2026) ---
// lastAutoRun: result of the most recent runNextAutoItem() call, success
// OR failure — never invented, only set from a real run.
// lastQuotaHit: set ONLY from a real 429 (Graph or Gemini), never
// fabricated — the dashboard's quota banner reads this.
// notificationsRead: ids the owner marked read (in-memory).
// jobRegistry: running chat jobs, for best-effort cancel
// (POST /api/chat/:id/cancel sets the flag; execution checks it between
// steps. Serverless caveat: the flag lives in this instance only —
// closing the SSE connection is the primary cancel).
let lastAutoRun = { at: null, result: null, error: null };
function setLastAutoRun(result, error) {
  lastAutoRun = { at: new Date().toISOString(), result: result || null, error: error || null };
}
function getLastAutoRun() { return { ...lastAutoRun }; }

let lastQuotaHit = { provider: null, at: null, retryAfterSeconds: null };
function setLastQuotaHit(provider, retryAfterSeconds) {
  lastQuotaHit = { provider: provider || null, at: new Date().toISOString(), retryAfterSeconds: retryAfterSeconds ?? null };
}
function getLastQuotaHit() { return { ...lastQuotaHit }; }

const notificationsRead = new Set();
function markNotificationsRead(ids) {
  for (const id of ids || []) notificationsRead.add(String(id));
}
function isNotificationRead(id) { return notificationsRead.has(String(id)); }

const jobRegistry = new Map(); // jobId -> {cancelled:boolean, at}
function registerJob(id) {
  const job = { cancelled: false, at: new Date().toISOString() };
  jobRegistry.set(id, job);
  return job;
}
function getJob(id) { return jobRegistry.get(id) || null; }
function cancelJob(id) {
  const job = jobRegistry.get(id);
  if (!job) return false;
  job.cancelled = true;
  return true;
}
function removeJob(id) { return jobRegistry.delete(id); }

module.exports = {
  settings,
  addDraft,
  getDraft,
  listDrafts,
  setDraftStatus,
  recordAgentPost,
  isAgentPost,
  listAgentPosts,
  addAudit,
  listAudit,
  addAutoItem,
  getAutoItem,
  listAutoQueue,
  nextQueuedAutoItem,
  setAutoItemStatus,
  removeAutoItem,
  markCommentReplied,
  hasCommentReply,
  listRepliedComments,
  counts,
  setPendingChatAction,
  getPendingChatAction,
  clearPendingChatAction,
  setLastAutoRun,
  getLastAutoRun,
  setLastQuotaHit,
  getLastQuotaHit,
  markNotificationsRead,
  isNotificationRead,
  registerJob,
  getJob,
  cancelJob,
  removeJob,
};
