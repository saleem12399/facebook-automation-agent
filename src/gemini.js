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
  config.pageNiche
    ? `Page niche/voice (owner-confirmed): ${config.pageNiche}`
    : "Page niche NOT confirmed yet — keep captions generic and neutral. Do NOT invent a niche, characters, a topic, or a style for the Page.",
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

module.exports = { generateCaption, generateTopics };
