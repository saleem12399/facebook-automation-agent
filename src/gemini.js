// Google Gemini API client — caption writer for Zen Ai Creative posts.
// Free tier, Flash model. Key comes from env GEMINI_API_KEY only — never
// logged, never in the repo. If the key is missing or the API fails, the
// caller gets {ok:false, reason} and the dashboard falls back to manual text
// — the agent never invents a caption silently.
//
// Model facts (30 Nov 2026 — see phase log): gemini-3.8-flash is Google's
// current stable Flash model (released 2 Sep 2026), Featured in AI Studio,
// and it WORKS on the free tier (verified live in the AI Studio playground
// 30 Nov 2026: "Salam" -> "Walaikum Assalam..."). Do NOT use
// gemini-3.6-flash: it is PAID-only (AI Studio shows "Unlock Gemini 3.6
// Flash" and refuses to run it without a paid key / billing). Default is
// gemini-3.8-flash; a GEMINI_MODEL env value is used as-is, with one 404
// retry on the default model.
// - thinkingConfig is rejected by this API both ways (budget 0 -> 400,
//   budget 128 -> 400), so it is left OUT entirely. A large output cap
//   (8192) leaves room for thinking plus a complete reply.

const config = require("./config");

const CURRENT_MODEL = "gemini-3.8-flash";

// Every Gemini fetch aborts after 25s (contract: timeout -> category
// "timeout"). No request may hang the dashboard.
const GEMINI_TIMEOUT_MS = 25000;

// RETRY ON TRANSIENT GEMINI FAILURES (30 Nov 2026).
// Decisive diagnosis: the key is VALID and the model is right — Google
// returns HTTP 503 "This model is currently experiencing high demand"
// for gemini-3.8-flash when it is busy. 2.5/2.0-flash are RETIRED (404),
// 3.6-flash is PAID-only, so no key/model change can fix it — the only
// correct fix is to retry with backoff. A 503 is an immediate rejection
// (not a 25s hang), so a full retry cycle costs ~17s of waiting plus
// fast attempts — inside the 60s serverless budget (vercel.json
// maxDuration) and fine for the chat's live staged status.
// Retry ONLY 503 and 429 (transient). NEVER 400/401/403/404 — permanent.
// The 404-model fallback stays INSIDE each attempt (it is not a retry).
// After the delays are exhausted the caller gets the final failure
// exactly as before (red message + real error in `detail`).
const GEMINI_RETRY_DELAYS_MS = [2000, 5000, 10000]; // 3 retries = 4 attempts
// Safety valve: never start another retry once 40s of this call have
// elapsed, so a slow Google cannot push the function past its 60s cap.
const GEMINI_RETRY_BUDGET_MS = 40000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableGeminiStatus(status) {
  return status === 503 || status === 429;
}

// Read the RetryInfo wait (seconds) from a failed response body.
// Only called on a response we are about to discard (a retry), never on
// the final response the caller parses. Returns null when absent.
async function readRetryDelaySeconds(res) {
  try {
    const body = await res.json();
    return parseRetryDelaySeconds(body);
  } catch (e) {
    return null;
  }
}

// Run one Gemini request with retries on transient 503/429.
// `attempt` returns a fetch Response (it already includes the 404-model
// fallback). Returns the final Response — success, a permanent failure,
// or the last retryable failure after the delays are exhausted. The
// caller parses the body exactly as it does today, so retryAfterSeconds
// and the error detail come from the FINAL response only.
async function fetchWithGeminiRetry(attempt) {
  const startedAt = Date.now();
  let res = null;
  for (let i = 0; i <= GEMINI_RETRY_DELAYS_MS.length; i++) {
    res = await attempt();
    if (res.ok || !isRetryableGeminiStatus(res.status)) return res;
    if (i === GEMINI_RETRY_DELAYS_MS.length) return res;
    if (Date.now() - startedAt > GEMINI_RETRY_BUDGET_MS) return res;
    // 429: honour Google's RetryInfo wait when it is short; otherwise
    // use the backoff step. 503: plain backoff.
    let waitMs = GEMINI_RETRY_DELAYS_MS[i];
    if (res.status === 429) {
      const serverSecs = await readRetryDelaySeconds(res);
      if (serverSecs !== null && serverSecs > 0) {
        waitMs = Math.min(serverSecs * 1000, waitMs);
      }
    }
    await sleep(waitMs);
  }
  return res;
}

function resolveModel(name) {
  const clean = String(name || "").trim().replace(/^models\//, "");
  return clean || CURRENT_MODEL;
}

// Google returns the wait time in the 429 error body:
// error.details[] has a RetryInfo entry with retryDelay like "30s".
// Parse it ("30s" -> 30) — never guess a backoff. The retry helper
// honours it (capped at the backoff step) when retrying a 429; when
// retries are exhausted the caller still surfaces retryAfterSeconds
// and the dashboard offers a manual Retry button.
function parseRetryDelaySeconds(errBody) {
  const details = (errBody && errBody.error && errBody.error.details) || [];
  for (const d of details) {
    if (!d || typeof d !== "object") continue;
    const type = String(d["@type"] || "");
    if (!type.includes("RetryInfo")) continue;
    const m = String(d.retryDelay || "").match(/([\d.]+)\s*s/);
    if (m) return Math.ceil(parseFloat(m[1]));
  }
  return null;
}

// Read a failed Gemini response body once: human detail + retry delay.
// Returns {detail, retryAfterSeconds}.
async function readGeminiError(res) {
  let errBody = {};
  try {
    errBody = await res.json();
  } catch (e) { /* ignore — no JSON body */ }
  return {
    detail: ((errBody && errBody.error && errBody.error.message) || "").slice(0, 200),
    retryAfterSeconds: res.status === 429 ? parseRetryDelaySeconds(errBody) : null,
  };
}

function geminiHttpReason(status, detail) {
  return `gemini_http_${status}${detail ? `: ${detail}` : ""}`;
}

function isTimeoutError(e) {
  return !!e && (e.name === "AbortError" || /timed out|aborted/i.test(e.message || ""));
}

const PAGE_VOICE = [
  "Page: Entertaiment Hub — entertainment page.",
  `Page niche: ${config.pageNiche} (default "entertainment" — owner can confirm or change it).`,
  "Voice: warm, simple, engaging. Short captions, Roman Urdu or English (match the brief's language).",
  "Add 2–4 short hashtags when they fit. Never promise anything the Page cannot do. Never invent prices, dates or giveaways.",
].join("\n");

async function callGenerateContent(model, { brief }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": config.geminiApiKey },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: `You write Facebook post captions for a cute AI animal video Page.\n\n${PAGE_VOICE}\n\nWrite ONE caption only, 2–5 short lines. No preamble, no explanation.` }] },
      contents: [{ role: "user", parts: [{ text: brief }] }],
      generationConfig: { temperature: 0.7, maxOutputTokens: 8192 },
    }),
    signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
  });
}

async function generateCaption(brief) {
  if (!config.geminiApiKey) {
    return { ok: false, reason: "gemini_not_configured" };
  }
  if (!brief || !String(brief).trim()) {
    return { ok: false, reason: "empty_brief" };
  }
  const model = resolveModel(config.geminiModel);
  const briefText = String(brief).trim();
  // One attempt = the model call + the 404-model fallback (the fallback
  // is part of the attempt, NOT a retry). fetchWithGeminiRetry re-runs
  // the whole attempt on transient 503/429.
  const attempt = async () => {
    let r = await callGenerateContent(model, { brief: briefText });
    if (!r.ok && r.status === 404 && model !== CURRENT_MODEL) {
      r = await callGenerateContent(CURRENT_MODEL, { brief: briefText });
    }
    return r;
  };
  try {
    const res = await fetchWithGeminiRetry(attempt);
    if (!res.ok) {
      const parsed = await readGeminiError(res);
      return { ok: false, reason: geminiHttpReason(res.status, parsed.detail), retryAfterSeconds: parsed.retryAfterSeconds, rateLimited: res.status === 429 };
    }
    const data = await res.json();
    const text = (data?.candidates?.[0]?.content?.parts || [])
      .map((p) => p.text || "")
      .join("")
      .trim();
    if (!text) return { ok: false, reason: "gemini_empty" };
    return { ok: true, text, model };
  } catch (e) {
    if (isTimeoutError(e)) return { ok: false, reason: "timeout" };
    return { ok: false, reason: `gemini_error_${e.message || "network"}` };
  }
}

// Topic suggestions — built ONLY from real Page data + Gemini, never from a
// fake "trending" feed (Meta has NO trending-topics API). Inputs: the Page's
// best-performing posts and recent comments (what the audience asks about).
// Output: 5 topic ideas, each with a one-line angle. Niche comes from
// PAGE_NICHE when the owner confirms it; otherwise generic.
async function generateTopics({ topPosts, comments }) {
  if (!config.geminiApiKey) {
    return { ok: false, reason: "gemini_not_configured" };
  }
  const postLines = (topPosts || []).slice(0, 5).map((p, i) =>
    `${i + 1}. (${p.engagement || 0} engagement) ${(p.message || "").slice(0, 160)}`).join("\n");
  const commentLines = (comments || []).slice(0, 10).map((c) => `- ${(c.message || "").slice(0, 120)}`).join("\n");
  const nicheLine = config.pageNiche
    ? `Page niche (owner-confirmed): ${config.pageNiche}`
    : "Page niche not confirmed — keep topics generic entertainment, do not invent a niche.";
  const brief = [
    "Suggest 5 NEW post topics for this Facebook Page, based on what already performed well and what the audience asks about.",
    nicheLine,
    "BEST-PERFORMING POSTS:",
    postLines || "(no posts yet)",
    "RECENT COMMENTS (what the audience asks about):",
    commentLines || "(no comments yet)",
    "Return ONLY a numbered list, one topic per line, each with a short angle after a dash. No preamble.",
  ].join("\n");
  const r = await generateCaption(brief);
  if (!r.ok) return r;
  const topics = r.text.split("\n").map((l) => l.replace(/^\s*\d+[\.\)]\s*/, "").trim()).filter(Boolean).slice(0, 5);
  return { ok: true, topics, model: r.model };
}

// Title + description for a post. Every draft carries both: the title is
// the hook line, the description is the body. Text/photo posts publish
// "title + description" as the message; video posts use the native title +
// description fields. Same model rules as captions (3.8-flash, 8192, no
// thinkingConfig).
async function generateTitleDescription(brief) {
  if (!config.geminiApiKey) {
    return { ok: false, reason: "gemini_not_configured" };
  }
  if (!brief || !String(brief).trim()) {
    return { ok: false, reason: "empty_brief" };
  }
  const model = resolveModel(config.geminiModel);
  const prompt = `Write a Facebook post TITLE and DESCRIPTION for this Page.\n\n${PAGE_VOICE}\n\nBrief: ${String(brief).trim()}\n\nReturn exactly two lines:\nTITLE: <one short hook line, under 12 words>\nDESCRIPTION: <2–4 short lines, with 2–4 hashtags at the end>`;
  // One attempt = the model call + the 404-model fallback (part of the
  // attempt, NOT a retry). Retried on transient 503/429 — see
  // fetchWithGeminiRetry.
  const attempt = async () => {
    let r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": config.geminiApiKey },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: "You write Facebook post titles and descriptions for an entertainment Page. Return only the TITLE: and DESCRIPTION: lines." }] },
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.7, maxOutputTokens: 8192 },
      }),
      signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
    });
    if (!r.ok && r.status === 404 && model !== CURRENT_MODEL) {
      r = await callGenerateContent(CURRENT_MODEL, { brief: prompt });
    }
    return r;
  };
  try {
    const res = await fetchWithGeminiRetry(attempt);
    if (!res.ok) {
      const parsed = await readGeminiError(res);
      return { ok: false, reason: geminiHttpReason(res.status, parsed.detail), retryAfterSeconds: parsed.retryAfterSeconds, rateLimited: res.status === 429 };
    }
    const data = await res.json();
    const text = (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("").trim();
    if (!text) return { ok: false, reason: "gemini_empty" };
    const titleMatch = text.match(/TITLE:\s*(.+)/i);
    const descMatch = text.match(/DESCRIPTION:\s*([\s\S]+)/i);
    return {
      ok: true,
      title: (titleMatch ? titleMatch[1] : "").trim(),
      description: (descMatch ? descMatch[1] : text).trim(),
      model,
    };
  } catch (e) {
    if (isTimeoutError(e)) return { ok: false, reason: "timeout" };
    return { ok: false, reason: `gemini_error_${e.message || "network"}` };
  }
}

// Short reply to a comment, in the comment's own language (Roman Urdu,
// English, or Urdu script — match what the commenter used). Warm, human,
// one or two lines. Never argue, never promise anything, never share links.
async function generateCommentReply(commentText) {
  if (!config.geminiApiKey) {
    return { ok: false, reason: "gemini_not_configured" };
  }
  const r = await generateCaption(
    `Reply to this Facebook comment in the SAME language the commenter used (Roman Urdu, English, or Urdu script). ` +
    `Keep it warm and human, 1–2 short lines. If it is a question you cannot answer, say you will check with the Page owner. ` +
    `Never argue, never promise anything, never share links.\n\nComment: ${String(commentText || "").slice(0, 500)}`
  );
  return r;
}

// Dashboard chat router: the owner types an instruction in Roman Urdu /
// English ("Fajr par post karo", "comments check karo", "pause karo") and
// Gemini turns it into ONE action (JSON) + a short Roman Urdu reply.
// This function never touches Facebook — the caller executes the action.
async function generateChatAction(message, nowIso, history) {
  if (!config.geminiApiKey) {
    return { ok: false, reason: "gemini_not_configured" };
  }
  // Yaaddasht: pehle wali baat-cheet (last 6) — taaki "usko delete kar do",
  // "ek-ek karke delete kar do" ya caption wale message ka matlab samajh aaye.
  const hist = Array.isArray(history) ? history.slice(-6) : [];
  const histText = hist.length
    ? "Pehli wali baat-cheet (context — is se samjho user kis cheez ki taraf ishara kar raha hai):\n" + hist.map((h) => `${h.who === "you" ? "User" : "Agent"}: ${String(h.text || "").slice(0, 200)}`).join("\n")
    : "Pehli wali baat-cheet: (koi nahi)";
  const system = [
    "You are the router for a Facebook Page automation agent. The owner (Saleem) types an instruction in Roman Urdu or English.",
    "Page: Entertaiment Hub (Islamic/educational reminders, ~18,000 followers). Owner speaks Roman Urdu — every reply must be simple Roman Urdu, 1–3 short lines.",
    `Current time: ${nowIso} (Asia/Karachi, PKT = UTC+5).`,
    histText,
    "Agar user abhi dikhai gayi list ke baad 'ek-ek karke delete kar do' / 'haan' kehta hai, to wo CONFIRMATION hai — caller usko handle karta hai; tum dobara delete_old mat bulao. Sirf FRESH request par delete_old use karo.",
    "Return EXACTLY ONE JSON object and nothing else. Use only these actions:",
    '{"action":"post_now","params":{"topic":"..."},"reply":"..."} — write + publish a post NOW about the topic.',
    '{"action":"draft_post","params":{"topic":"..."},"reply":"..."} — write a post but only save it as a draft (do not publish).',
    '{"action":"schedule_post","params":{"topic":"...","when_iso":"2026-11-29T21:00:00+05:00"},"reply":"..."} — schedule a post for when_iso (at least 10 minutes from now, within 29 days; convert vague times like "kal subah 9 baje" using the current time above; if no time is given, use "answer" and ask for the time).',
    '{"action":"scan_comments","params":{},"reply":"..."} — check new comments and reply to the unanswered ones.',
    '{"action":"show_status","params":{},"reply":"..."} — show the Page status (posts, engagement, unanswered comments).',
    '{"action":"show_trends","params":{},"reply":"..."} — show what is trending on the Page + web.',
    '{"action":"suggest_topics","params":{},"reply":"..."} — suggest new post topics from the Page\'s own data.',
    '{"action":"queue_auto","params":{"count":3},"reply":"..."} — write + queue N auto-posts (default 3, max 5).',
    '{"action":"run_auto","params":{},"reply":"..."} — publish the next queued auto-post now.',
    '{"action":"pause","params":{},"reply":"..."} — pause auto-posting (kill switch).',
    '{"action":"resume","params":{},"reply":"..."} — resume auto-posting.',
    '{"action":"edit_post","params":{"match":"...","title":"...","description":"..."},"reply":"..."} — edit the latest post whose text contains "match". If the user did not give the new text, use "answer" and ask what to change.',
    '{"action":"delete_post","params":{"match":"..."},"reply":"..."} — delete ONE specific post the owner NAMED (a word or text from it). Use this ONLY when the owner names a post. (The caller asks for confirmation first — just name the post.)',
    '{"action":"delete_old","params":{},"reply":"..."} — delete the OLD posts one by one. Use this when the owner says delete old posts / all posts / one by one / "saari delete karo" / "purani posts delete karo" / "bari bari delete karo" WITHOUT naming a specific post. NEVER ask for a keyword — the server lists the old posts and asks for one confirmation, then deletes them one by one.',
    '{"action":"answer","params":{"text":"..."},"reply":"..."} — no Facebook action; just answer the question or ask for the missing detail. Use this for greetings, questions about the agent, and anything unclear.',
    "Rules: only ONE action. Never invent a topic, a time, or a post to delete. A bare 'haan/yes/ok' with no pending action is 'answer' — ask what to do.",
  ].join("\n");
  try {
    const model = resolveModel(config.geminiModel);
    // Built once and reused by every attempt (a string body is safe to
    // send repeatedly). One attempt = the model call + the 404-model
    // fallback; retried on transient 503/429 — see fetchWithGeminiRetry.
    const chatBody = JSON.stringify({
      system_instruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: String(message).slice(0, 1000) }] }],
      generationConfig: { temperature: 0.3, maxOutputTokens: 2048 },
    });
    const attempt = async () => {
      let r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": config.geminiApiKey },
        body: chatBody,
        signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
      });
      if (!r.ok && r.status === 404 && model !== CURRENT_MODEL) {
        r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${CURRENT_MODEL}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": config.geminiApiKey },
          body: chatBody,
          signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
        });
      }
      return r;
    };
    const res = await fetchWithGeminiRetry(attempt);
    if (!res.ok) {
      const parsed = await readGeminiError(res);
      return { ok: false, reason: geminiHttpReason(res.status, parsed.detail), retryAfterSeconds: parsed.retryAfterSeconds, rateLimited: res.status === 429 };
    }
    const data = await res.json();
    const text = (data?.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("").trim();
    if (!text) return { ok: false, reason: "gemini_empty" };
    const start = text.indexOf("{");
    const end = text.lastIndexOf("}");
    if (start === -1 || end <= start) return { ok: true, action: "answer", params: { text }, reply: text };
    try {
      const parsed = JSON.parse(text.slice(start, end + 1));
      if (!parsed || typeof parsed.action !== "string") throw new Error("no action");
      return { ok: true, action: parsed.action, params: parsed.params || {}, reply: parsed.reply || "" };
    } catch (e) {
      return { ok: true, action: "answer", params: { text }, reply: text };
    }
  } catch (e) {
    if (isTimeoutError(e)) return { ok: false, reason: "timeout" };
    return { ok: false, reason: `gemini_error_${e.message || "network"}` };
  }
}

// Streaming chat answer (PagePilot chat stream, POST /api/chat/stream).
// Real streaming only: streamGenerateContent with alt=sse, text is emitted
// to onDelta(chunk) as it arrives — never re-emitted from a finished reply
// (no fake streaming). Used ONLY for `answer` actions; tool actions never
// get deltas. If streaming is unavailable (no key, 429, 404, network) the
// caller falls back to the full reply as a single `result` event.
// Returns {ok:true, text} or {ok:false, reason, retryAfterSeconds,
// rateLimited}. Keeps the 404-model fallback; the INITIAL stream
// response is retried on transient 503/429 with backoff (see
// fetchWithGeminiRetry) — a mid-stream failure cannot be retried
// (deltas already sent) and is flagged by the caller instead.
async function generateChatAnswerStream(message, history, onDelta) {
  if (!config.geminiApiKey) {
    return { ok: false, reason: "gemini_not_configured" };
  }
  const hist = Array.isArray(history) ? history.slice(-6) : [];
  const histText = hist.length
    ? "Pehli wali baat-cheet:\n" + hist.map((h) => `${h.who === "you" ? "User" : "Agent"}: ${String(h.text || "").slice(0, 200)}`).join("\n")
    : "Pehli wali baat-cheet: (koi nahi)";
  const system = [
    "You are the agent for the Facebook Page Entertaiment Hub (Islamic/educational reminders, ~18,000 followers). The owner (Saleem) speaks Roman Urdu.",
    "Answer his question or chat with him in simple Roman Urdu, 1–3 short lines. Never invent a post, a number, or a time. If you do not know, say so plainly.",
    histText,
  ].join("\n");
  const body = {
    system_instruction: { parts: [{ text: system }] },
    contents: [{ role: "user", parts: [{ text: String(message).slice(0, 1000) }] }],
    generationConfig: { temperature: 0.5, maxOutputTokens: 1024 },
  };
  const streamUrl = (model) => `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse`;
  const model = resolveModel(config.geminiModel);
  async function doStream(m) {
    return fetch(streamUrl(m), {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": config.geminiApiKey },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(GEMINI_TIMEOUT_MS),
    });
  }
  try {
    // Retry applies ONLY to the initial stream response — once the
    // stream starts (res.ok) and deltas flow, a mid-stream failure
    // cannot be retried (deltas already sent); the caller flags it.
    const res = await fetchWithGeminiRetry(async () => {
      let r = await doStream(model);
      if (!r.ok && r.status === 404 && model !== CURRENT_MODEL) {
        r = await doStream(CURRENT_MODEL);
      }
      return r;
    });
    if (!res.ok) {
      const parsed = await readGeminiError(res);
      return { ok: false, reason: geminiHttpReason(res.status, parsed.detail), retryAfterSeconds: parsed.retryAfterSeconds, rateLimited: res.status === 429 };
    }
    if (!res.body || typeof res.body.getReader !== "function") {
      return { ok: false, reason: "gemini_stream_unavailable" };
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        let chunk;
        try {
          chunk = JSON.parse(payload);
        } catch (e) {
          continue;
        }
        const piece = (chunk?.candidates?.[0]?.content?.parts || [])
          .map((p) => p.text || "")
          .join("");
        if (piece) {
          text += piece;
          if (typeof onDelta === "function") {
            try {
              onDelta(piece);
            } catch (e) { /* a failing callback must not kill the stream */ }
          }
        }
      }
    }
    if (!text.trim()) return { ok: false, reason: "gemini_empty" };
    return { ok: true, text: text.trim() };
  } catch (e) {
    if (isTimeoutError(e)) return { ok: false, reason: "timeout" };
    return { ok: false, reason: `gemini_error_${e.message || "network"}` };
  }
}

module.exports = { generateCaption, generateTopics, generateTitleDescription, generateCommentReply, generateChatAction, generateChatAnswerStream };
