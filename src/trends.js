// Web trends for the Page's niche — server-side, free, no API key.
// Source: Google News RSS (recent news in the niche) with a DuckDuckGo
// Instant Answer fallback. Results are ALWAYS labelled "web trend" in the
// dashboard — they are web news, NEVER Meta data (Meta has no trending
// topics API). Niche comes from config.pageNiche (default "entertainment").
//
// Keep it dependency-free: RSS is parsed with small regexes, and every
// fetch has a short timeout so a slow search never blocks the dashboard.

const config = require("./config");

function decodeEntities(s) {
  return String(s || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .trim();
}

function parseRssItems(xml) {
  const items = [];
  const blocks = String(xml || "").match(/<item>[\s\S]*?<\/item>/g) || [];
  for (const b of blocks) {
    const title = decodeEntities((b.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || "");
    const link = decodeEntities((b.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || "");
    const pub = decodeEntities((b.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || "");
    const cleanTitle = title.replace(/\s*-\s*[^-]+$/, "").trim();
    if (cleanTitle) items.push({ title: cleanTitle, link, publishedAt: pub, source: "web trend" });
    if (items.length >= 8) break;
  }
  return items;
}

async function fetchWithTimeout(url, ms = 8000) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { "User-Agent": "facebook-automation-agent/0.1" } });
    return res;
  } finally {
    clearTimeout(t);
  }
}

async function googleNewsTrends(query) {
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-PK&gl=PK&ceid=PK:en`;
  const res = await fetchWithTimeout(url);
  if (!res.ok) return { ok: false, reason: `news_http_${res.status}` };
  const xml = await res.text();
  return { ok: true, items: parseRssItems(xml) };
}

async function duckduckgoTrends(query) {
  const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
  const res = await fetchWithTimeout(url);
  if (!res.ok) return { ok: false, reason: `ddg_http_${res.status}` };
  const data = await res.json().catch(() => ({}));
  const items = [];
  for (const t of data.RelatedTopics || []) {
    if (t.Text) items.push({ title: String(t.Text).slice(0, 140), link: t.FirstURL || "", publishedAt: "", source: "web trend" });
    if (items.length >= 5) break;
  }
  return { ok: true, items };
}

// Trending topics in the Page's niche, from the web. Returns
// {ok, niche, items:[{title, link, publishedAt, source:"web trend"}]}.
// An empty-but-ok result means the search found nothing new — the caller
// shows the Page-data topics instead; it never invents trends.
async function getWebTrends(niche) {
  const q = `${niche || config.pageNiche || "entertainment"} trending`;
  try {
    const news = await googleNewsTrends(q);
    if (news.ok && news.items.length) return { ok: true, niche: niche || config.pageNiche, items: news.items, via: "google-news" };
    const ddg = await duckduckgoTrends(q);
    if (ddg.ok) return { ok: true, niche: niche || config.pageNiche, items: ddg.items, via: "duckduckgo" };
    return { ok: false, reason: news.reason || ddg.reason || "trend_search_failed", niche: niche || config.pageNiche, items: [] };
  } catch (e) {
    return { ok: false, reason: `trend_error_${e.message || "network"}`, niche: niche || config.pageNiche, items: [] };
  }
}

module.exports = { getWebTrends };
