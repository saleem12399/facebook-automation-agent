// In-memory store for the single-Page MVP (Zen Ai Creative).
//
// LIMIT (be honest about it): a Vercel serverless instance can be recycled,
// so drafts kept only here can disappear — same known limit as the WhatsApp
// agent's store. For tomorrow's demo this is acceptable: drafts are created
// and approved in one session. Durable storage (Supabase) is Phase 7, when
// scheduled queues and client tokens must survive restarts.
//
// Approval-first is the ONLY mode in this agent: a draft does NOTHING until
// Saleem taps Approve on the exact text shown. There is no full-auto switch
// in this MVP (it comes later, per Page, only when he asks for it).
//
// Duplicate protection (T19): only a pending draft can be approved.
// Approving an already-decided draft returns "already_decided" — the same
// post is never published twice from one draft.

const drafts = new Map(); // draftId -> draft record
const agentPosts = new Map(); // postId -> {postId, draftId, createdAt, permalinkUrl}
const audit = []; // newest last; listAudit returns newest first

const settings = {
  agentEnabled: true, // master on/off for publishing (approval still required)
};

let seq = 0;
function nextId(prefix) {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}-${seq}`;
}

function addDraft({ message, photoUrl, scheduledTime, source, brief }) {
  const id = nextId("dft");
  const draft = {
    id,
    message: message || "",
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

function counts() {
  const pending = [...drafts.values()].filter((d) => d.status === "pending").length;
  return {
    drafts: drafts.size,
    pendingDrafts: pending,
    agentPosts: agentPosts.size,
    auditEntries: audit.length,
  };
}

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
  counts,
};
