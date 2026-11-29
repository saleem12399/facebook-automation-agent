// Google Gemini API client — caption writer for Zen Ai Creative posts.
// Free tier, Flash model. Key comes from env GEMINI_API_KEY only — never
// logged, never in the repo. If the key is missing or the API fails, the
// caller gets {ok:false, reason} and the dashboard falls back to manual text
// — the agent never invents a caption silently.
//
// Model facts (proven live with this key on the WhatsApp agent, 28 Nov 2026):
// - gemini-3.6-flash works; gemini-2.5-flash and gemini-2.0-flash return 404
//   at generateContent for this key/project. Default is gemini-3.6-flash;
//   a GEMINI_MODEL env value is used as-is, with one 404 retry on the
//   default model.
// - thinkingConfig is rejected by this API both ways (budget 0 -> 400,
//   budget 128 -> 400), so it is left OUT entirely. A large output cap
//   (8192) leaves room for thinking plus a complete reply.

const config = require("./config");

const CURRENT_MODEL = "gemini-3.6-flash";

function resolveModel(name) {
  const clean = String(name || "").trim().replace(/^models\//, "");
  return clean || CURRENT_MODEL;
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
  try {
    let res = await callGenerateContent(model, { brief: String(brief).trim() });
    if (!res.ok && res.status === 404 && model !== CURRENT_MODEL) {
      res = await callGenerateContent(CURRENT_MODEL, { brief: String(brief).trim() });
    }
    if (!res.ok) {
      let detail = "";
      try {
        const errBody = await res.json();
        detail = (errBody?.error?.message || "").slice(0, 200);
      } catch (e) { /* ignore */ }
      return { ok: false, reason: `gemini_http_${res.status}${detail ? `: ${detail}` : ""}` };
    }
    const data = await res.json();
    const text = (data?.candidates?.[0]?.content?.parts || [])
      .map((p) => p.text || "")
      .join("")
      .trim();
    if (!text) return { ok: false, reason: "gemini_empty" };
    return { ok: true, text, model };
  } catch (e) {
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
// description fields. Same model rules as captions (3.6-flash, 8192, no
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
  try {
    let res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": config.geminiApiKey },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: "You write Facebook post titles and descriptions for an entertainment Page. Return only the TITLE: and DESCRIPTION: lines." }] },
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.7, maxOutputTokens: 8192 },
      }),
    });
    if (!res.ok && res.status === 404 && model !== CURRENT_MODEL) {
      res = await callGenerateContent(CURRENT_MODEL, { brief: prompt });
    }
    if (!res.ok) {
      let detail = "";
      try {
        const errBody = await res.json();
        detail = (errBody?.error?.message || "").slice(0, 200);
      } catch (e) { /* ignore */ }
      return { ok: false, reason: `gemini_http_${res.status}${detail ? `: ${detail}` : ""}` };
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
    let res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": config.geminiApiKey },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: system }] },
        contents: [{ role: "user", parts: [{ text: String(message).slice(0, 1000) }] }],
        generationConfig: { temperature: 0.3, maxOutputTokens: 2048 },
      }),
    });
    if (!res.ok && res.status === 404 && model !== CURRENT_MODEL) {
      res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${CURRENT_MODEL}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": config.geminiApiKey },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: system }] },
          contents: [{ role: "user", parts: [{ text: String(message).slice(0, 1000) }] }],
          generationConfig: { temperature: 0.3, maxOutputTokens: 2048 },
        }),
      });
    }
    if (!res.ok) {
      let detail = "";
      try {
        const errBody = await res.json();
        detail = (errBody?.error?.message || "").slice(0, 200);
      } catch (e) { /* ignore */ }
      return { ok: false, reason: `gemini_http_${res.status}${detail ? `: ${detail}` : ""}` };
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
    return { ok: false, reason: `gemini_error_${e.message || "network"}` };
  }
}

module.exports = { generateCaption, generateTopics, generateTitleDescription, generateCommentReply, generateChatAction };
