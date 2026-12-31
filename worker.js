// ForexNews.site: one Cloudflare Worker (pages, publishing API, likes, feeds).
// Bindings: DB (D1, required), ADMIN_KEY (secret, required), MEDIA (R2, optional).
// Optional variables: CONTACT_EMAIL, SOCIAL_X, SOCIAL_TELEGRAM, SOCIAL_YOUTUBE, TE_CALENDAR_URL.

const SITE = "https://forexnews.site";
const NAME = "ForexNews.site";
const TAG = "Global Markets. Clear Insights.";
const CATS = { "forex-news": "Forex News", "market-analysis": "Market Analysis", economy: "Economy", cryptocurrency: "Cryptocurrency", commodities: "Commodities", "central-banks": "Central Banks", "trading-guides": "Trading Guides" };
const TOOLS = { "lot-size": "Lot Size Calculator", "position-size": "Position Size Calculator", margin: "Margin Calculator", "risk-reward": "Risk-to-Reward Calculator", "market-hours": "Forex Market Hours", "prop-firms": "Prop Firm Finder" };
const PER_PAGE = 12;

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS posts (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL, content TEXT NOT NULL, description TEXT NOT NULL, category TEXT NOT NULL, image TEXT NOT NULL DEFAULT '', author TEXT NOT NULL, published_at TEXT NOT NULL, updated_at TEXT NOT NULL, created_at TEXT NOT NULL, seo_title TEXT NOT NULL DEFAULT '', seo_description TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'published', breaking INTEGER NOT NULL DEFAULT 0, video TEXT NOT NULL DEFAULT '', source TEXT NOT NULL DEFAULT '', source_url TEXT NOT NULL DEFAULT '', likes INTEGER NOT NULL DEFAULT 0)",
  "CREATE INDEX IF NOT EXISTS posts_live ON posts (status, published_at DESC)",
  "CREATE TABLE IF NOT EXISTS likes (post_id INTEGER NOT NULL, visitor TEXT NOT NULL, PRIMARY KEY (post_id, visitor))",
  "CREATE TABLE IF NOT EXISTS subscribers (email TEXT PRIMARY KEY, created_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS firms (name TEXT PRIMARY KEY, data TEXT NOT NULL)",
];
let ready;
const setup = (db) => (ready ||= db.batch(SCHEMA.map((s) => db.prepare(s))).catch((e) => { ready = null; throw e; }));

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const slugify = (s) => String(s).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 90);
const isUrl = (u) => /^https:\/\/[^\s"'<>]+$/i.test(u);
const isImage = (u) => isUrl(u) || /^\/(media|images)\/[\w.-]+$/.test(u);
const now = () => new Date().toISOString();
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers } });
const text = (body, type, cache = 300) => new Response(body, { headers: { "content-type": type, "cache-control": "public, max-age=" + cache } });

async function authorised(req, env) {
  const given = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!env.ADMIN_KEY || !given) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([given, env.ADMIN_KEY].map((v) => crypto.subtle.digest("SHA-256", enc.encode(v))));
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// ---------- data ----------
const shape = (r) => r && { id: r.id, slug: r.slug, title: r.title, content: r.content, description: r.description, category: r.category, image: r.image, author: r.author, publishedAt: r.published_at, updatedAt: r.updated_at, createdAt: r.created_at, seoTitle: r.seo_title, seoDescription: r.seo_description, tags: JSON.parse(r.tags), status: r.status, breaking: !!r.breaking, video: r.video, source: r.source, sourceUrl: r.source_url, likes: r.likes };
const LIVE = "status='published' AND published_at<=?";

async function list(db, { where = "", args = [], order = "published_at DESC", limit = PER_PAGE, offset = 0 } = {}) {
  const sql = "SELECT * FROM posts WHERE " + LIVE + (where ? " AND " + where : "") + " ORDER BY " + order + " LIMIT ? OFFSET ?";
  const { results } = await db.prepare(sql).bind(now(), ...args, limit, offset).all();
  return results.map(shape);
}
function searchFilter(q) {
  const like = "%" + q.replace(/[\\%_]/g, "\\$&") + "%";
  return { where: "(title LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\' OR tags LIKE ? ESCAPE '\\')", args: [like, like, like] };
}

// Checks a request body and returns database columns, or an error message.
function validate(body, old) {
  if (!body || typeof body !== "object") return { error: "Send a JSON object." };
  const pick = (key, column, max, fallback = "") => {
    const v = body[key] === undefined ? (old ? old[column] : fallback) : body[key];
    return String(v ?? "").trim().slice(0, max);
  };
  const p = {
    title: pick("title", "title", 180), content: pick("content", "content", 60000), description: pick("description", "description", 320),
    category: pick("category", "category", 40), image: pick("image", "image", 600), author: pick("author", "author", 80),
    seo_title: pick("seoTitle", "seo_title", 180), seo_description: pick("seoDescription", "seo_description", 320),
    video: pick("video", "video", 300), source: pick("source", "source", 160), source_url: pick("sourceUrl", "source_url", 600),
    status: pick("status", "status", 12, "published"),
  };
  p.slug = slugify(pick("slug", "slug", 120) || p.title);
  for (const k of ["title", "content", "description", "author", "slug"]) if (!p[k]) return { error: "Missing field: " + k };
  if (!CATS[p.category]) p.category = slugify(p.category);
  if (!CATS[p.category]) return { error: "category must be one of: " + Object.keys(CATS).join(", ") };
  if (!["published", "draft"].includes(p.status)) return { error: "status must be published or draft" };
  if (p.image && !isImage(p.image)) return { error: "image must be an https link or /media/ path" };
  for (const k of ["video", "source_url"]) if (p[k] && !isUrl(p[k])) return { error: k + " must be an https link" };
  let tags = body.tags === undefined ? (old ? JSON.parse(old.tags) : []) : body.tags;
  if (typeof tags === "string") tags = tags.split(",");
  if (!Array.isArray(tags)) return { error: "tags must be a list" };
  p.tags = JSON.stringify([...new Set(tags.map((t) => String(t).trim().slice(0, 40)).filter(Boolean))].slice(0, 12));
  const date = body.publishedAt || (old && old.published_at) || now();
  if (isNaN(Date.parse(date))) return { error: "publishedAt is not a valid date" };
  p.published_at = new Date(date).toISOString();
  p.breaking = (body.breaking === undefined ? old?.breaking : body.breaking) ? 1 : 0;
  p.updated_at = now();
  return { post: p };
}

// ---------- API ----------
async function api(req, env, url) {
  const db = env.DB, parts = url.pathname.split("/").filter(Boolean).slice(1), method = req.method;
  const [res, key, action] = parts;
  const origin = req.headers.get("origin");
  const sameSite = !origin || origin === url.origin;

  if (res === "posts" && action === "like" && method === "POST") {
    if (!sameSite) return json({ error: "Not allowed" }, 403);
    const post = await db.prepare("SELECT id FROM posts WHERE id=? AND " + LIVE).bind(Number(key), now()).first();
    if (!post) return json({ error: "Not found" }, 404);
    const cookie = (req.headers.get("cookie") || "").match(/(?:^|;\s*)fnv=([\w-]{36})/);
    const visitor = cookie ? cookie[1] : crypto.randomUUID();
    const removed = await db.prepare("DELETE FROM likes WHERE post_id=? AND visitor=?").bind(post.id, visitor).run();
    const liked = !removed.meta.changes;
    if (liked) await db.prepare("INSERT OR IGNORE INTO likes VALUES (?,?)").bind(post.id, visitor).run();
    await db.prepare("UPDATE posts SET likes=(SELECT COUNT(*) FROM likes WHERE post_id=?1) WHERE id=?1").bind(post.id).run();
    const { likes } = await db.prepare("SELECT likes FROM posts WHERE id=?").bind(post.id).first();
    return json({ liked, likes }, 200, { "set-cookie": "fnv=" + visitor + "; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax" + (url.protocol === "https:" ? "; Secure" : "") });
  }
  if (res === "subscribe" && method === "POST") {
    if (!sameSite) return json({ error: "Not allowed" }, 403);
    const body = await req.json().catch(() => ({}));
    const email = String(body.email || "").trim().toLowerCase();
    if (email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json({ error: "Enter a valid email." }, 400);
    await db.prepare("INSERT OR IGNORE INTO subscribers VALUES (?,?)").bind(email, now()).run();
    return json({ ok: true });
  }

  const admin = await authorised(req, env);
  if (res === "posts" && method === "GET") {
    if (key) {
      const row = await db.prepare("SELECT * FROM posts WHERE slug=?").bind(key).first();
      if (!row || (!admin && (row.status !== "published" || row.published_at > now()))) return json({ error: "Not found" }, 404);
      return json({ post: shape(row) });
    }
    if (admin && url.searchParams.get("all")) {
      const { results } = await db.prepare("SELECT * FROM posts ORDER BY published_at DESC LIMIT 200").all();
      return json({ posts: results.map(shape) });
    }
    const page = Math.max(1, parseInt(url.searchParams.get("page")) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(url.searchParams.get("limit")) || PER_PAGE));
    const cat = url.searchParams.get("category");
    const posts = await list(db, { where: cat ? "category=?" : "", args: cat ? [cat] : [], limit: limit + 1, offset: (page - 1) * limit });
    return json({ posts: posts.slice(0, limit), page, hasMore: posts.length > limit });
  }
  if (res === "firms" && method === "GET") {
    const { results } = await db.prepare("SELECT data FROM firms ORDER BY name").all();
    return json({ firms: results.map((r) => JSON.parse(r.data)) });
  }

  if (!admin) return json({ error: "Wrong or missing publishing key." }, 401);

  if (res === "posts" && method === "POST" && !key) {
    const { post, error } = validate(await req.json().catch(() => null));
    if (error) return json({ error }, 400);
    post.created_at = post.updated_at;
    const cols = Object.keys(post);
    try {
      const r = await db.prepare("INSERT INTO posts (" + cols.join(",") + ") VALUES (" + cols.map(() => "?").join(",") + ")").bind(...cols.map((c) => post[c])).run();
      return json({ id: r.meta.last_row_id, slug: post.slug, url: SITE + "/post/" + post.slug }, 201);
    } catch (e) {
      if (String(e).includes("UNIQUE")) return json({ error: "That slug is already used: " + post.slug }, 409);
      throw e;
    }
  }
  if (res === "posts" && key && (method === "PUT" || method === "DELETE")) {
    const old = await db.prepare("SELECT * FROM posts WHERE id=?").bind(Number(key)).first();
    if (!old) return json({ error: "Not found" }, 404);
    if (method === "DELETE") {
      await db.batch([db.prepare("DELETE FROM posts WHERE id=?").bind(old.id), db.prepare("DELETE FROM likes WHERE post_id=?").bind(old.id)]);
      return json({ ok: true });
    }
    const { post, error } = validate(await req.json().catch(() => null), old);
    if (error) return json({ error }, 400);
    const cols = Object.keys(post);
    try {
      await db.prepare("UPDATE posts SET " + cols.map((c) => c + "=?").join(",") + " WHERE id=?").bind(...cols.map((c) => post[c]), old.id).run();
    } catch (e) {
      if (String(e).includes("UNIQUE")) return json({ error: "That slug is already used." }, 409);
      throw e;
    }
    return json({ id: old.id, slug: post.slug, url: SITE + "/post/" + post.slug });
  }
  if (res === "firms" && method === "POST") {
    const f = await req.json().catch(() => null);
    if (!f?.name || !isUrl(f.website || "") || !/^\d{4}-\d{2}-\d{2}$/.test(f.verified || "") || !Array.isArray(f.plans) || !f.plans.length)
      return json({ error: "Needs name, https website, verified (YYYY-MM-DD) and at least one plan." }, 400);
    await db.prepare("INSERT OR REPLACE INTO firms VALUES (?,?)").bind(String(f.name), JSON.stringify(f)).run();
    return json({ ok: true });
  }
  if (res === "firms" && method === "DELETE" && key) {
    await db.prepare("DELETE FROM firms WHERE name=?").bind(decodeURIComponent(key)).run();
    return json({ ok: true });
  }
  if (res === "subscribers" && method === "GET") {
    const { results } = await db.prepare("SELECT * FROM subscribers ORDER BY created_at DESC").all();
    return json({ subscribers: results });
  }
  if (res === "upload" && method === "POST") {
    if (!env.MEDIA) return json({ error: "Image uploads need the R2 binding MEDIA. Paste an https image link instead." }, 400);
    const type = req.headers.get("content-type") || "";
    const ext = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" }[type];
    const data = await req.arrayBuffer();
    if (!ext || data.byteLength > 5e6) return json({ error: "JPG, PNG or WebP up to 5 MB only." }, 400);
    const name = crypto.randomUUID() + "." + ext;
    await env.MEDIA.put(name, data, { httpMetadata: { contentType: type } });
    return json({ url: "/media/" + name }, 201);
  }
  return json({ error: "Not found" }, 404);
}

// ---------- page building ----------
const MARK = '<svg viewBox="0 0 40 40" width="36" height="36" aria-hidden="true"><rect width="40" height="40" rx="11" fill="#163300"/><path d="M8 28l8-9 6 5 10-13" fill="none" stroke="#9FE870" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/><path d="M25 11h7v7" fill="none" stroke="#9FE870" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const logo = () => '<a class="logo" href="/" aria-label="ForexNews.site home">' + MARK + "<span>ForexNews<b>.site</b></span></a>";
const when = (iso) => '<time datetime="' + iso + '">' + new Date(iso).toUTCString().slice(5, 16) + "</time>";
const picture = (p, eager) => p.image ? '<img class="pic" src="' + esc(p.image) + '" alt="' + esc(p.title) + '"' + (eager ? "" : ' loading="lazy"') + ">" : '<div class="pic blank">' + MARK + "</div>";
const likeBtn = (p) => '<button class="like" data-id="' + p.id + '" aria-pressed="false" aria-label="Like"><span>♡</span> <i>' + p.likes + "</i></button>";
const card = (p) => '<div class="card"><a href="/post/' + p.slug + '">' + picture(p) + '<em class="cat">' + CATS[p.category] + "</em><h3>" + esc(p.title) + "</h3><p>" + esc(p.description) + '</p></a><div class="foot">' + when(p.publishedAt) + likeBtn(p) + "</div></div>";
const relatedCard = (p) => '<a class="card" href="/post/' + p.slug + '">' + picture(p) + "<h3>" + esc(p.title) + '</h3><div class="foot">' + when(p.publishedAt) + "<span>♡ " + p.likes + "</span></div></a>";
const grid = (posts, fn = card) => '<div class="grid">' + posts.map(fn).join("") + "</div>";
const sideList = (title, posts) => posts.length ? "<section><h2>" + title + "</h2>" + posts.map((p) => '<a class="mini" href="/post/' + p.slug + '">' + esc(p.title) + "<small>" + when(p.publishedAt) + "</small></a>").join("") + "</section>" : "";
const tv = (name, config, extra = "") => '<div class="tv ' + extra + '" data-widget="' + name + '" data-config="' + esc(JSON.stringify(config)) + '"></div>';

function layout(env, { title, description, path, body, image, schema, type = "website", noindex, status = 200 }) {
  const canonical = SITE + path, og = image ? (image.startsWith("/") ? SITE + image : image) : SITE + "/og.png";
  const nav = ['<a href="/">Home</a>', ...Object.entries(CATS).map(([s, n]) => '<a href="/category/' + s + '">' + n + "</a>"), '<a href="/tools">Tools</a>'].join("");
  const social = [["SOCIAL_X", "X"], ["SOCIAL_TELEGRAM", "Telegram"], ["SOCIAL_YOUTUBE", "YouTube"]].filter(([k]) => isUrl(env[k] || "")).map(([k, n]) => '<a href="' + esc(env[k]) + '" rel="noopener" target="_blank">' + n + "</a>").join("");
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    "<title>" + esc(title) + '</title><meta name="description" content="' + esc(description) + '"><link rel="canonical" href="' + canonical + '">' +
    (noindex ? '<meta name="robots" content="noindex">' : "") +
    '<meta property="og:type" content="' + type + '"><meta property="og:site_name" content="' + NAME + '"><meta property="og:title" content="' + esc(title) + '"><meta property="og:description" content="' + esc(description) + '"><meta property="og:url" content="' + canonical + '"><meta property="og:image" content="' + esc(og) + '"><meta name="twitter:card" content="summary_large_image">' +
    '<link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="alternate" type="application/rss+xml" title="' + NAME + '" href="/rss.xml">' +
    '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600;800&display=swap"><link rel="stylesheet" href="/style.css">' +
    "<script>try{var t=localStorage.getItem('theme')||(matchMedia('(prefers-color-scheme: dark)').matches?'dark':'light');document.documentElement.dataset.theme=t}catch(e){}</script>" +
    (schema ? '<script type="application/ld+json">' + JSON.stringify(schema).replace(/</g, "\\u003c") + "</script>" : "") +
    '</head><body><header><div class="wrap bar"><button id="menu" class="icon" aria-label="Menu">☰</button>' + logo() +
    '<span class="live">Live Markets</span><div class="actions"><form action="/search" id="search" hidden><input name="q" type="search" placeholder="Search news" aria-label="Search news" required></form><button class="icon" id="find" aria-label="Search">⌕</button><button class="icon" id="theme" aria-label="Dark or light mode">◐</button></div></div><nav class="wrap" id="nav">' + nav + "</nav></header>" +
    '<main class="wrap">' + body + "</main>" +
    '<footer><div class="wrap"><div class="fcols"><div>' + logo() + "<p>" + TAG + '</p><form id="news"><label for="email">Newsletter</label><div><input id="email" type="email" required placeholder="Your email"><button>Subscribe</button></div><p role="status" id="newsmsg"></p></form></div>' +
    '<div><a href="/category/forex-news">Forex News</a><a href="/category/market-analysis">Market Analysis</a><a href="/tools">Trading Tools</a><a href="/calendar">Economic Calendar</a><a href="/rss.xml">RSS Feed</a></div>' +
    '<div><a href="/about">About Us</a><a href="/contact">Contact Us</a><a href="/privacy">Privacy Policy</a><a href="/terms">Terms and Conditions</a><a href="/disclaimer">Disclaimer</a>' + social + "</div></div>" +
    '<p class="fine">ForexNews.site provides financial news and educational information. Content is not investment advice. Trading forex and CFDs involves significant risk.</p></div></footer><script src="/app.js" defer></script></body></html>';
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff", "referrer-policy": "strict-origin-when-cross-origin" } });
}

// Small formatter: blank line = paragraph, "## " = heading, "- " = list, [text](https://...) = link.
function format(src) {
  const inline = (s) => esc(s).replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>").replace(/\[([^\]]+)\]\((https:\/\/[^\s)]+|\/post\/[a-z0-9-]+)\)/g, '<a href="$2">$1</a>');
  return src.replace(/\r/g, "").split(/\n\s*\n/).map((block) => {
    const b = block.trim();
    if (b.startsWith("## ")) return "<h2>" + inline(b.slice(3)) + "</h2>";
    if (b.startsWith("- ")) return "<ul>" + b.split("\n").map((l) => "<li>" + inline(l.replace(/^- /, "")) + "</li>").join("") + "</ul>";
    return b ? "<p>" + inline(b).replace(/\n/g, "<br>") + "</p>" : "";
  }).join("");
}

const TICKER = { symbols: [["FX:EURUSD", "EUR/USD"], ["FX:GBPUSD", "GBP/USD"], ["FX:USDJPY", "USD/JPY"], ["OANDA:XAUUSD", "XAU/USD"], ["BITSTAMP:BTCUSD", "BTC/USD"]].map(([proName, title]) => ({ proName, title })), displayMode: "compact" };
const chartBox = () => '<section class="box"><h2>Market chart</h2><select id="pair" aria-label="Chart symbol"><option value="FX:EURUSD">EUR/USD</option><option value="FX:GBPUSD">GBP/USD</option><option value="FX:USDJPY">USD/JPY</option><option value="OANDA:XAUUSD">XAU/USD</option><option value="BITSTAMP:BTCUSD">BTC/USD</option></select>' + tv("mini-symbol-overview", { symbol: "FX:EURUSD", height: 220, dateRange: "1M" }, "chart") + '<a id="full" href="https://www.tradingview.com/chart/?symbol=FX%3AEURUSD" target="_blank" rel="noopener">Open full chart on TradingView ↗</a></section>';
const calendar = (env, height) => (isUrl(env.TE_CALENDAR_URL || "") ? '<iframe class="cal" title="Economic calendar" loading="lazy" height="' + height + '" src="' + esc(env.TE_CALENDAR_URL) + '"></iframe>' : tv("events", { height, importanceFilter: "0,1", countryFilter: "us,eu,gb,jp,in,cn,au,ca,ch" })) +
  '<p class="note">Times follow your device. <a href="https://tradingeconomics.com/calendar" target="_blank" rel="noopener">Full data on Trading Economics ↗</a></p>';

async function home(env, url) {
  const db = env.DB, page = Math.max(1, parseInt(url.searchParams.get("page")) || 1);
  // Page 1 has the featured story plus PER_PAGE cards; later pages continue after it.
  const first = page === 1 ? (await list(db, { limit: 1 }))[0] : null;
  const more = await list(db, { limit: PER_PAGE + 1, offset: (page - 1) * PER_PAGE + 1 });
  const latest = more.slice(0, PER_PAGE);
  const [popular, trending, updated, breaking] = await Promise.all([
    list(db, { order: "likes DESC, published_at DESC", limit: 5 }),
    list(db, { where: "published_at>?", args: [new Date(Date.now() - 7 * 864e5).toISOString()], order: "likes DESC, published_at DESC", limit: 4 }),
    list(db, { order: "updated_at DESC", limit: 4 }),
    list(db, { where: "breaking=1 AND published_at>?", args: [new Date(Date.now() - 864e5).toISOString()], limit: 3 }),
  ]);
  const hero = first ? '<a class="hero" href="/post/' + first.slug + '">' + picture(first, true) + '<div><em class="cat">' + CATS[first.category] + "</em><h1>" + esc(first.title) + "</h1><p>" + esc(first.description) + "</p><small>By " + esc(first.author) + " · " + when(first.publishedAt) + "</small></div></a>" : "";
  const alert = breaking.length ? '<div class="alert"><strong>Breaking</strong>' + breaking.map((p) => '<a href="/post/' + p.slug + '">' + esc(p.title) + "</a>").join("") + "</div>" : "";
  const empty = '<div class="box"><h1>' + TAG + "</h1><p>The first stories are on the way.</p></div>";
  const pager = (page > 1 ? '<a class="btn" href="/?page=' + (page - 1) + '">Newer</a>' : "") + (more.length > PER_PAGE ? '<a class="btn" id="more" href="/?page=' + (page + 1) + '" data-page="' + (page + 1) + '">Load more</a>' : "");
  const body = alert + tv("ticker-tape", TICKER, "tape") + '<div class="cols"><div>' + (first || latest.length ? hero + '<h2 class="head">Latest Forex News</h2>' + '<div class="grid" id="latest">' + latest.map(card).join("") + "</div>" + '<div class="pager">' + pager + "</div>" : empty) +
    "</div><aside>" + sideList("Most popular", popular) + sideList("Trending this week", trending) + sideList("Recently updated", updated) + chartBox() + '<section class="box"><h2>Economic calendar</h2>' + calendar(env, 300) + '<a href="/calendar">Open calendar page</a></section></aside></div>';
  return layout(env, { title: NAME + " | " + TAG, description: "Daily forex news, currency analysis, economic updates and trading education.", path: page > 1 ? "/?page=" + page : "/", body, schema: { "@context": "https://schema.org", "@type": "NewsMediaOrganization", name: NAME, url: SITE, logo: SITE + "/og.png" } });
}

async function listing(env, url, { title, path, filter, noindex }) {
  const page = Math.max(1, parseInt(url.searchParams.get("page")) || 1);
  const rows = await list(env.DB, { ...filter, limit: PER_PAGE + 1, offset: (page - 1) * PER_PAGE });
  const q = url.searchParams.get("q"), link = (n) => (q ? "/search?q=" + encodeURIComponent(q) + "&" : path + "?") + "page=" + n;
  const body = '<h1 class="head">' + esc(title) + "</h1>" + (rows.length ? grid(rows.slice(0, PER_PAGE)) : "<p>No stories here yet.</p>") + '<div class="pager">' + (page > 1 ? '<a class="btn" href="' + esc(link(page - 1)) + '">Newer</a>' : "") + (rows.length > PER_PAGE ? '<a class="btn" href="' + esc(link(page + 1)) + '">Older</a>' : "") + "</div>";
  return layout(env, { title: title + " | " + NAME, description: title + " on " + NAME, path: page > 1 ? path + "?page=" + page : path, body, noindex });
}

async function article(env, slug) {
  const row = await env.DB.prepare("SELECT * FROM posts WHERE slug=? AND " + LIVE).bind(slug, now()).first();
  if (!row) return notFound(env);
  const p = shape(row), url = SITE + "/post/" + p.slug;
  const pool = await list(env.DB, { where: "id<>?", args: [p.id], limit: 100 });
  const score = (x) => (x.category === p.category ? 2 : 0) + x.tags.filter((t) => p.tags.includes(t)).length * 3;
  const related = pool.sort((a, b) => score(b) - score(a)).slice(0, 4);
  const yt = p.video.match(/(?:youtu\.be\/|[?&]v=|shorts\/)([\w-]{11})/);
  const u = encodeURIComponent(url), t = encodeURIComponent(p.title);
  const body = '<article><em class="cat">' + CATS[p.category] + "</em><h1>" + esc(p.title) + '</h1><p class="intro">' + esc(p.description) + '</p><p class="by">By ' + esc(p.author) + "<br>Published " + when(p.publishedAt) + " · Updated " + when(p.updatedAt) + "</p>" + picture(p, true) +
    (yt ? '<iframe class="video" title="Video" allowfullscreen loading="lazy" src="https://www.youtube-nocookie.com/embed/' + yt[1] + '"></iframe>' : "") +
    '<div class="content">' + format(p.content) + "</div>" +
    (p.source ? '<p class="note">Source: ' + (p.sourceUrl ? '<a href="' + esc(p.sourceUrl) + '" target="_blank" rel="noopener">' + esc(p.source) + "</a>" : esc(p.source)) + "</p>" : "") +
    (p.tags.length ? '<p class="tags">' + p.tags.map((x) => '<a href="/search?q=' + encodeURIComponent(x) + '">' + esc(x) + "</a>").join("") + "</p>" : "") +
    '<div class="share">' + likeBtn(p) + '<a class="btn" target="_blank" rel="noopener" href="https://wa.me/?text=' + t + "%20" + u + '">WhatsApp</a><a class="btn" target="_blank" rel="noopener" href="https://twitter.com/intent/tweet?text=' + t + "&url=" + u + '">X</a><a class="btn" target="_blank" rel="noopener" href="https://t.me/share/url?url=' + u + "&text=" + t + '">Telegram</a></div></article>' +
    (related.length ? '<h2 class="head">Related posts</h2><div class="grid four">' + related.map(relatedCard).join("") + "</div>" : "");
  return layout(env, { title: (p.seoTitle || p.title) + " | " + NAME, description: p.seoDescription || p.description, path: "/post/" + p.slug, body, image: p.image, type: "article",
    schema: { "@context": "https://schema.org", "@type": "NewsArticle", headline: p.title, description: p.description, image: [p.image ? new URL(p.image, SITE).href : SITE + "/og.png"], datePublished: p.publishedAt, dateModified: p.updatedAt, author: { "@type": "Person", name: p.author }, publisher: { "@type": "Organization", name: NAME, logo: { "@type": "ImageObject", url: SITE + "/og.png" } }, mainEntityOfPage: url } });
}

// ---------- tools ----------
const field = (id, label, value = "", extra = "") => "<label>" + label + '<input id="' + id + '" type="number" step="any" min="0" value="' + value + '" ' + extra + "></label>";
const select = (id, label, options) => "<label>" + label + '<select id="' + id + '">' + options.map((o) => "<option>" + o + "</option>").join("") + "</select></label>";
const PAIRS = ["EURUSD", "GBPUSD", "AUDUSD", "NZDUSD", "USDJPY", "USDCHF", "USDCAD", "EURJPY", "GBPJPY", "EURGBP", "USDINR", "XAUUSD", "BTCUSD"];
const CCY = ["USD", "EUR", "GBP", "INR", "JPY", "AUD", "CAD", "CHF"];
const rate = () => field("rate", '<span id="ratelabel">Exchange rate</span>', "");

function toolPage(env, key) {
  const forms = {
    "lot-size": field("balance", "Account balance", 10000) + field("risk", "Risk %", 1) + field("sl", "Stop-loss (pips)", 30) + select("pair", "Currency pair", PAIRS) + select("acct", "Account currency", CCY) + rate(),
    "position-size": field("balance", "Account equity", 10000) + field("risk", "Risk %", 1) + select("pair", "Instrument", PAIRS) + field("entry", "Entry price") + field("stop", "Stop-loss price") + select("acct", "Account currency", CCY) + rate(),
    margin: select("pair", "Instrument", PAIRS) + field("lots", "Lot size", 1) + field("lev", "Leverage (1:x)", 100) + select("acct", "Account currency", CCY) + field("entry", "Current price") + rate(),
    "risk-reward": field("entry", "Entry price") + field("stop", "Stop-loss") + field("target", "Take-profit") + field("units", "Position size (units)", 10000),
  };
  let inner;
  if (forms[key]) inner = '<div class="calc" data-calc="' + key + '"><form>' + forms[key] + '</form><div class="result" id="out" aria-live="polite">Enter your numbers.</div></div><p class="note">Contract sizes and pip sizes differ between brokers. Forex lot = 100,000 units, XAU = 100 oz (pip 0.1), BTC = 1 coin (pip 1). Check with your broker.</p>';
  else if (key === "market-hours") inner = '<div id="hours">Loading clocks…</div><p class="note">Typical sessions in each city\'s own time: Sydney 07:00 to 16:00, Tokyo 09:00 to 18:00, London and New York 08:00 to 17:00, Monday to Friday. Daylight saving is applied automatically. Holidays are not included.</p>';
  else inner = '<form id="filters" class="calc"><input id="f-q" placeholder="Search firm" aria-label="Search firm"><input id="f-country" placeholder="Your country" aria-label="Your country"><input id="f-type" placeholder="Challenge type" aria-label="Challenge type">' + field("f-fee", "Max fee ($)") + field("f-size", "Min account size ($)") + field("f-target", "Max profit target %") + field("f-daily", "Min daily drawdown %") + field("f-overall", "Min overall drawdown %") + field("f-split", "Min profit split %") + '</form><div id="firms">Loading…</div><p class="note">Terms change often. Confirm on the firm\'s official website before paying.</p>';
  return layout(env, { title: TOOLS[key] + " | " + NAME, description: "Free " + TOOLS[key] + " for forex traders.", path: "/tools/" + key, body: '<h1 class="head">' + TOOLS[key] + "</h1>" + inner });
}

const PAGES = {
  about: ["About Us", "ForexNews.site publishes forex and global financial news, analysis and trading education."],
  contact: ["Contact Us", "Questions, corrections and business enquiries are welcome."],
  privacy: ["Privacy Policy", "## What we store\n\nIf you like a story we set a random ID cookie so the same browser counts once. If you subscribe we store your email address. Your theme choice stays in your browser.\n\n## Other services\n\nTradingView, YouTube, Google Fonts and Cloudflare may process technical data such as your IP address under their own policies.\n\n## Your choices\n\nContact us to remove your email address."],
  terms: ["Terms and Conditions", "Content is provided for information only, without any guarantee of accuracy or completeness. Do not republish our articles without permission. Third-party widgets and links are covered by their owners' terms."],
  disclaimer: ["Disclaimer", "ForexNews.site provides financial news and educational information. Content is not investment advice. Trading forex and CFDs involves significant risk, and you can lose more than you expect. Calculator results are estimates."],
};

const ADMIN = '<h1 class="head">Publishing desk</h1><div class="desk"><label>Publishing key<input id="key" type="password" autocomplete="current-password"></label><form id="editor"><input type="hidden" id="id"><label>Title<input id="title" required></label><label>Slug (blank = automatic)<input id="slug"></label><label>Short description<textarea id="description" rows="2" required></textarea></label><label>Article content<textarea id="content" rows="14" required></textarea><small>Blank line = new paragraph. ## Heading. - List item. [text](https://link)</small></label><label>Category<select id="category">' + Object.entries(CATS).map(([s, n]) => '<option value="' + s + '">' + n + "</option>").join("") + '</select></label><label>Tags (comma separated)<input id="tags"></label><label>Featured image link<input id="image"></label><label>Or upload image (needs R2)<input id="file" type="file" accept="image/jpeg,image/png,image/webp"></label><label>Author<input id="author" required value="Shivam"></label><label>Publish date (blank = now, future = scheduled)<input id="publishedAt" type="datetime-local"></label><label>SEO title<input id="seoTitle"></label><label>SEO description<input id="seoDescription"></label><label>Source name<input id="source"></label><label>Source link<input id="sourceUrl"></label><label>YouTube link<input id="video"></label><label>Status<select id="status"><option value="published">Publish</option><option value="draft">Draft</option></select></label><label class="check"><input id="breaking" type="checkbox"> Breaking news (shows for 24 hours)</label><div class="share"><button class="btn">Save article</button><button type="button" class="btn" id="clear">New article</button></div><p id="msg" role="status"></p></form><h2>Your articles</h2><button class="btn" id="load">Load list</button><div id="mine"></div><h2>Prop firms</h2><label>One firm as JSON (only verified facts)<textarea id="firm" rows="8" placeholder=\'{"name":"","website":"https://","verified":"YYYY-MM-DD","countries":"All except ...","plans":[{"type":"2-step","size":0,"fee":0,"target":0,"daily":0,"overall":0,"split":0,"rules":""}]}\'></textarea></label><button class="btn" id="addfirm">Save firm</button><h2>Move old news</h2><label>Choose your old news.json (sample stories are skipped)<input id="import" type="file" accept=".json"></label></div>';

const notFound = (env) => layout(env, { title: "Page not found | " + NAME, description: "Page not found", path: "/", body: '<h1 class="head">Page not found</h1><p><a class="btn" href="/">Back to the news</a></p>', noindex: true, status: 404 });

async function feeds(env, path) {
  const posts = await list(env.DB, { limit: path === "/rss.xml" ? 30 : 5000 });
  if (path === "/rss.xml")
    return text('<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>' + NAME + "</title><link>" + SITE + "</link><description>" + TAG + "</description>" + posts.map((p) => "<item><title>" + esc(p.title) + "</title><link>" + SITE + "/post/" + p.slug + "</link><guid>" + SITE + "/post/" + p.slug + "</guid><pubDate>" + new Date(p.publishedAt).toUTCString() + "</pubDate><description>" + esc(p.description) + "</description></item>").join("") + "</channel></rss>", "application/rss+xml; charset=utf-8");
  const fixed = ["/", "/tools", "/calendar", ...Object.keys(CATS).map((c) => "/category/" + c), ...Object.keys(TOOLS).map((t) => "/tools/" + t), ...Object.keys(PAGES).map((p) => "/" + p)];
  return text('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' + fixed.map((u) => "<url><loc>" + SITE + u + "</loc></url>").join("") + posts.map((p) => "<url><loc>" + SITE + "/post/" + p.slug + "</loc><lastmod>" + p.updatedAt + "</lastmod></url>").join("") + "</urlset>", "application/xml; charset=utf-8");
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), path = url.pathname.replace(/(.)\/$/, "$1");
    try {
      if (path === "/style.css") return text(CSS, "text/css; charset=utf-8");
      if (path === "/app.js") return text(CLIENT, "text/javascript; charset=utf-8");
      if (path === "/favicon.svg") return text(MARK.replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" '), "image/svg+xml", 86400);
      if (path === "/og.png") return text(Uint8Array.from(atob(OG), (c) => c.charCodeAt(0)), "image/png", 86400);
      if (path === "/robots.txt") return text("User-agent: *\nDisallow: /admin\nDisallow: /api/\nSitemap: " + SITE + "/sitemap.xml\n", "text/plain");
      if (path === "/admin.html") return Response.redirect(url.origin + "/admin", 301);
      if (!env.DB) return new Response("Setup needed: add the D1 binding named DB to this Worker.", { status: 503 });
      await setup(env.DB);
      if (path.startsWith("/api/")) return await api(req, env, url);
      if (path.startsWith("/media/") && env.MEDIA) {
        const obj = await env.MEDIA.get(path.slice(7));
        return obj ? new Response(obj.body, { headers: { "content-type": obj.httpMetadata.contentType, "cache-control": "public, max-age=31536000, immutable", "x-content-type-options": "nosniff" } }) : notFound(env);
      }
      if (path === "/") return await home(env, url);
      if (path === "/sitemap.xml" || path === "/rss.xml") return await feeds(env, path);
      const [, section, key, extra] = path.split("/");
      if (extra !== undefined) return notFound(env);
      if (section === "post" && key) return await article(env, key);
      if (section === "category" && Object.hasOwn(CATS, key)) return await listing(env, url, { title: CATS[key], path, filter: { where: "category=?", args: [key] } });
      if (section === "search" && !key) {
        const q = (url.searchParams.get("q") || "").trim().slice(0, 60);
        return await listing(env, url, { title: "Search: " + q, path: "/search", filter: searchFilter(q), noindex: true });
      }
      if (section === "tools") {
        if (!key) return layout(env, { title: "Trading Tools | " + NAME, description: "Free forex calculators and tools.", path, body: '<h1 class="head">Trading Tools</h1><div class="grid">' + Object.entries(TOOLS).map(([s, n]) => '<a class="card box" href="/tools/' + s + '"><h3>' + n + " →</h3></a>").join("") + "</div>" });
        return Object.hasOwn(TOOLS, key) ? toolPage(env, key) : notFound(env);
      }
      if (section === "calendar" && !key) return layout(env, { title: "Economic Calendar | " + NAME, description: "Rates, inflation, GDP, employment and central bank events.", path, body: '<h1 class="head">Economic Calendar</h1>' + calendar(env, 700) });
      if (section === "admin" && !key) return layout(env, { title: "Publishing desk | " + NAME, description: "Publishing desk", path, body: ADMIN, noindex: true });
      if (Object.hasOwn(PAGES, section) && !key) {
        const [title, content] = PAGES[section];
        const mail = section === "contact" && env.CONTACT_EMAIL ? '<p>Email: <a href="mailto:' + esc(env.CONTACT_EMAIL) + '">' + esc(env.CONTACT_EMAIL) + "</a></p>" : "";
        return layout(env, { title: title + " | " + NAME, description: title, path, body: "<article><h1>" + title + '</h1><div class="content">' + format(content) + mail + "</div></article>" });
      }
      return notFound(env);
    } catch (e) {
      console.error(e);
      return path.startsWith("/api/") ? json({ error: "Server error" }, 500) : new Response("Something went wrong. Please try again.", { status: 500 });
    }
  },
};

const CSS = String.raw`
:root{--lime:#9FE870;--dark:#163300;--bg:#F7F9F6;--card:#fff;--fg:#163300;--mute:#5D6B57;--line:#e2e8dd;--soft:#e9f8df}
:root[data-theme="dark"]{--bg:#0A1F0A;--card:#112b10;--fg:#eef7e9;--mute:#a7b8a0;--line:#24421f;--soft:#1b3a16;color-scheme:dark}
*{box-sizing:border-box}[hidden]{display:none!important}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 Inter,system-ui,sans-serif}
a{color:inherit;text-decoration:none}img{max-width:100%}
h1,h2,h3{line-height:1.2;letter-spacing:-.02em;margin:8px 0}h3{font-size:18px}
.wrap{max-width:1280px;margin:auto;padding-left:16px;padding-right:16px}
header{position:sticky;top:0;z-index:9;background:var(--card);border-bottom:1px solid var(--line)}
.bar{display:flex;align-items:center;gap:12px;padding-top:10px;padding-bottom:10px}
.logo{display:flex;align-items:center;gap:8px;font-weight:800;font-size:22px;letter-spacing:-.04em;white-space:nowrap}.logo b{color:#4f9a1f}
.live{font-size:12px;font-weight:600;background:var(--soft);border-radius:99px;padding:2px 10px;white-space:nowrap}.live:before{content:"●";color:#3f9b0b;margin-right:5px}
.actions{margin-left:auto;display:flex;gap:6px;align-items:center}
button,input,select,textarea{font:inherit;color:var(--fg);background:var(--card);border:1px solid var(--line);border-radius:12px;padding:8px 12px}
button{cursor:pointer;transition:.2s}:focus-visible{outline:3px solid var(--lime);outline-offset:2px}
.icon{border-radius:99px;width:40px;height:40px;padding:0}#menu{display:none}
nav{display:flex;gap:4px;overflow-x:auto;white-space:nowrap;padding-bottom:8px;font-size:14px;font-weight:600}
nav a{padding:4px 12px;border-radius:99px}nav a:hover,nav a.on{background:var(--lime);color:#163300}
.alert{margin-top:16px;background:var(--dark);color:#fff;border-radius:14px;padding:12px 16px;display:flex;flex-wrap:wrap;gap:8px 20px}.alert strong{color:var(--lime)}
.tape{margin-top:12px;min-height:46px}
.cols{display:grid;grid-template-columns:minmax(0,1fr) 300px;gap:32px;margin-top:16px}
.hero{display:block;background:var(--card);border-radius:24px;overflow:hidden;border:1px solid var(--line)}.hero>div{padding:24px}.hero h1{font-size:clamp(28px,4vw,44px)}
.pic{display:block;width:100%;aspect-ratio:16/9;object-fit:cover}.blank{background:linear-gradient(135deg,#163300,#2f5c10);display:grid;place-items:center}
.cat{display:inline-block;font-style:normal;font-size:12px;font-weight:600;background:var(--soft);border-radius:99px;padding:2px 10px;margin-top:8px}
.head{margin:28px 0 14px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:20px}
.card{display:flex;flex-direction:column;background:var(--card);border:1px solid var(--line);border-radius:18px;overflow:hidden;transition:.2s}.card:hover{transform:translateY(-3px);box-shadow:0 10px 24px #16330018}
.card h3,.card p,.card .cat{margin-left:14px;margin-right:14px}.card p{color:var(--mute);font-size:14px}.card.box{padding:20px}
.foot{margin-top:auto;display:flex;justify-content:space-between;align-items:center;padding:10px 14px;font-size:13px;color:var(--mute)}
.like{border-radius:99px;padding:4px 14px}.like i{font-style:normal}.like[aria-pressed="true"]{background:var(--lime);color:#163300}
aside section{margin-bottom:24px}.mini{display:block;font-weight:600;font-size:14px;border-bottom:1px solid var(--line);padding:8px 0}.mini small{display:block;color:var(--mute);font-weight:400}
.box{background:var(--card);border:1px solid var(--line);border-radius:18px;padding:14px}
.chart{height:220px;overflow:hidden}.cal{width:100%;border:0}.note{font-size:13px;color:var(--mute)}.note a,.content a,#full{text-decoration:underline}
.btn{display:inline-block;background:var(--lime);color:#163300;border:0;border-radius:99px;padding:9px 20px;font-weight:600}
.pager,.share,.tags{display:flex;flex-wrap:wrap;gap:10px;justify-content:center;margin:24px 0}.share,.tags{justify-content:flex-start}.tags a{background:var(--soft);border-radius:99px;padding:2px 12px;font-size:13px}
article{max-width:740px;margin:28px auto}article h1{font-size:clamp(30px,5vw,46px)}.intro{font-size:20px;color:var(--mute)}.by{font-size:14px;color:var(--mute)}article>.pic{border-radius:20px}.content{font-size:18px;line-height:1.75}.video{width:100%;aspect-ratio:16/9;border:0;margin-top:16px}
.four{grid-template-columns:repeat(auto-fill,minmax(220px,1fr))}.four h3{font-size:16px;margin-top:12px}
.calc,.desk{display:grid;gap:20px;max-width:780px}.calc{grid-template-columns:repeat(auto-fit,minmax(260px,1fr));align-items:start}
.calc form,#editor{display:grid;gap:12px}label{display:grid;gap:4px;font-weight:600;font-size:14px}.check{display:flex;gap:8px}
.result{background:var(--dark);color:#fff;border-radius:18px;padding:20px}.result b{display:block;font-size:26px;color:var(--lime);margin-bottom:8px}
#hours,#firms{display:grid;gap:14px;margin:16px 0}.open{border-color:#4f9a1f;background:var(--soft)}
.mine{display:flex;gap:8px;align-items:center;justify-content:space-between;border-bottom:1px solid var(--line);padding:8px 0}
footer{margin-top:56px;background:#163300;color:#fff;padding:36px 0}footer .logo b{color:var(--lime)}
.fcols{display:grid;grid-template-columns:2fr 1fr 1fr;gap:28px}.fcols a:not(.logo){display:block;padding:3px 0}#news div{display:flex;gap:8px;max-width:380px}#news input{min-width:0;flex:1;color:#163300;background:#fff}#news button{background:var(--lime);color:#163300}.fine{font-size:13px;color:#c8d8c0;border-top:1px solid #ffffff22;padding-top:16px}
@media(max-width:900px){.cols,.fcols{grid-template-columns:minmax(0,1fr)}#menu{display:block}nav{display:none}nav.show{display:grid;grid-template-columns:1fr 1fr}.live{display:none}.logo{font-size:19px}#search input{width:36vw}}
`;

// Browser script (no backticks inside).
const CLIENT = String.raw`
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var all = function (s, r) { return Array.prototype.slice.call((r || document).querySelectorAll(s)); };
  var el = function (tag, text, cls) { var e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (cls) e.className = cls; return e; };
  if (location.hash.indexOf("#post/") === 0) location.replace("/post/" + encodeURIComponent(location.hash.slice(6)));

  function localTimes() { all("time[datetime]").forEach(function (t) { t.textContent = new Date(t.dateTime).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }); }); }
  function widget(box) {
    var cfg = JSON.parse(box.dataset.config), s = document.createElement("script");
    cfg.colorTheme = document.documentElement.dataset.theme === "dark" ? "dark" : "light"; cfg.locale = "en"; cfg.width = "100%"; cfg.isTransparent = true;
    box.innerHTML = '<div class="tradingview-widget-container__widget"></div>';
    s.src = "https://s3.tradingview.com/external-embedding/embed-widget-" + box.dataset.widget + ".js"; s.textContent = JSON.stringify(cfg); box.appendChild(s);
  }
  function liked() { try { return JSON.parse(localStorage.getItem("liked") || "[]"); } catch (e) { return []; } }
  function paint(b, on) { b.setAttribute("aria-pressed", on); b.querySelector("span").textContent = on ? "♥" : "♡"; }
  function markLikes() { var l = liked(); all(".like").forEach(function (b) { paint(b, l.indexOf(b.dataset.id) > -1); }); }
  document.addEventListener("click", function (e) {
    var b = e.target.closest(".like"); if (!b || b.disabled) return;
    b.disabled = true;
    fetch("/api/posts/" + b.dataset.id + "/like", { method: "POST" }).then(function (r) { if (!r.ok) throw 0; return r.json(); }).then(function (d) {
      var l = liked().filter(function (i) { return i !== b.dataset.id; }); if (d.liked) l.push(b.dataset.id);
      try { localStorage.setItem("liked", JSON.stringify(l)); } catch (x) {}
      paint(b, d.liked); b.querySelector("i").textContent = d.likes;
    }).catch(function () {}).then(function () { b.disabled = false; });
  });
  $("menu").onclick = function () { $("nav").classList.toggle("show"); };
  $("find").onclick = function () { var f = $("search"); f.hidden = !f.hidden; if (!f.hidden) f.q.focus(); };
  $("theme").onclick = function () {
    var t = document.documentElement.dataset.theme === "dark" ? "light" : "dark"; document.documentElement.dataset.theme = t;
    try { localStorage.setItem("theme", t); } catch (e) {} all(".tv").forEach(widget);
  };
  all("#nav a").forEach(function (a) { if (a.pathname === location.pathname) a.className = "on"; });
  $("news").onsubmit = function (e) {
    e.preventDefault();
    fetch("/api/subscribe", { method: "POST", body: JSON.stringify({ email: $("email").value }) }).then(function (r) { return r.json(); }).then(function (d) { $("newsmsg").textContent = d.ok ? "You are subscribed." : d.error; });
  };
  if ($("pair") && $("full")) $("pair").onchange = function () {
    var box = document.querySelector(".chart"), c = JSON.parse(box.dataset.config); c.symbol = this.value; box.dataset.config = JSON.stringify(c); widget(box);
    $("full").href = "https://www.tradingview.com/chart/?symbol=" + encodeURIComponent(this.value);
  };
  if ($("more")) $("more").onclick = function (e) {
    e.preventDefault(); var a = this;
    fetch("/?page=" + a.dataset.page).then(function (r) { return r.text(); }).then(function (h) {
      var d = new DOMParser().parseFromString(h, "text/html");
      all("#latest .card", d).forEach(function (c) { $("latest").appendChild(c); });
      if (d.getElementById("more")) { a.dataset.page++; a.href = "/?page=" + a.dataset.page; } else a.remove();
      localTimes(); markLikes();
    });
  };

  // calculators
  var calc = document.querySelector("[data-calc]");
  if (calc) {
    var num = function (id) { return $(id) ? parseFloat($(id).value) : NaN; };
    var fmt = function (n, d) { return n.toLocaleString("en-US", { maximumFractionDigits: d === undefined ? 2 : d }); };
    var run = function () {
      var kind = calc.dataset.calc, out = $("out"), show = function (main, lines) { out.textContent = ""; out.appendChild(el("b", main)); (lines || []).forEach(function (l) { out.appendChild(el("div", l)); }); };
      var need = function () { return Array.prototype.every.call(arguments, function (v) { return v > 0 && isFinite(v); }); };
      if (kind === "risk-reward") {
        var en = num("entry"), st = num("stop"), tg = num("target"), un = num("units");
        if (!need(en, st, tg, un)) return show("Fill all fields");
        if ((en - st) * (tg - en) <= 0) return show("Check prices", ["Stop-loss and take-profit must be on opposite sides of entry."]);
        var risk = Math.abs(en - st), rew = Math.abs(tg - en);
        return show("1 : " + fmt(rew / risk), [(en > st ? "Buy" : "Sell") + " trade", "Risk: " + fmt(risk, 5) + " per unit", "Reward: " + fmt(rew, 5) + " per unit", "Potential loss: " + fmt(risk * un) + " (quote currency)", "Potential profit: " + fmt(rew * un) + " (quote currency)"]);
      }
      var pair = $("pair").value, base = pair.slice(0, 3), quote = pair.slice(3), acct = $("acct").value;
      var contract = base === "XAU" ? 100 : base === "BTC" ? 1 : 100000, pip = base === "XAU" ? 0.1 : base === "BTC" ? 1 : quote === "JPY" ? 0.01 : 0.0001;
      if (pair === "USDINR") pip = 0.01;
      var direct = kind === "margin" && base === acct, same = quote === acct || direct;
      $("rate").parentNode.hidden = same; $("ratelabel").textContent = "Rate: 1 " + quote + " = how many " + acct + "?";
      var conv = same ? 1 : num("rate");
      if (!need(conv)) return show("Enter the exchange rate");
      if (kind === "margin") {
        var units = num("lots") * contract, price = direct ? 1 : num("entry"), lev = num("lev");
        if (!need(units, price, lev)) return show("Fill all fields");
        var notional = units * price * conv;
        return show(fmt(notional / lev) + " " + acct, ["Required margin", "Notional value: " + fmt(notional) + " " + acct]);
      }
      var bal = num("balance"), pct = num("risk");
      if (!need(bal, pct) || pct > 100) return show("Enter balance and risk");
      var money = bal * pct / 100;
      var dist = kind === "lot-size" ? num("sl") * pip : Math.abs(num("entry") - num("stop"));
      if (!need(dist)) return show("Enter your stop-loss");
      var lots = Math.floor(money / (dist * conv * contract) * 100 + 1e-7) / 100, u = lots * contract;
      var lines = ["Units: " + fmt(u), "Risk amount: " + fmt(money) + " " + acct];
      if (kind === "lot-size") lines.push("Pip value: " + fmt(lots * contract * pip * conv) + " " + acct);
      if (!lots) lines.push("Risk is too small for 0.01 lot.");
      show(fmt(lots) + " lots", lines);
    };
    calc.addEventListener("input", run); calc.querySelector("form").onsubmit = function (e) { e.preventDefault(); }; run();
  }

  // market hours
  if ($("hours")) {
    var S = [["Sydney", "Australia/Sydney", 7, 16], ["Tokyo", "Asia/Tokyo", 9, 18], ["London", "Europe/London", 8, 17], ["New York", "America/New_York", 8, 17]];
    var parts = function (d, tz) { var o = {}; new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric" }).formatToParts(d).forEach(function (p) { o[p.type] = +p.value; }); return o; };
    var utc = function (y, m, d, h, tz) { var g = Date.UTC(y, m - 1, d, h), p = parts(new Date(g), tz); return new Date(g - (Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - g)); };
    var tick = function () {
      var now = new Date(), box = $("hours"), open = []; box.textContent = "";
      S.forEach(function (s) {
        var p = parts(now, s[1]), win;
        for (var i = -1; i < 8; i++) {
          var day = new Date(Date.UTC(p.year, p.month - 1, p.day + i)), wd = day.getUTCDay();
          if (wd === 0 || wd === 6) continue;
          var y = day.getUTCFullYear(), m = day.getUTCMonth() + 1, d = day.getUTCDate();
          win = [utc(y, m, d, s[2], s[1]), utc(y, m, d, s[3], s[1])];
          if (win[1] > now) break;
        }
        var on = now >= win[0]; if (on) open.push(s[0]);
        var c = el("div", undefined, "box" + (on ? " open" : ""));
        var f = { weekday: "short", hour: "2-digit", minute: "2-digit" };
        c.appendChild(el("h3", s[0] + ": " + (on ? "Open" : "Closed")));
        c.appendChild(el("div", "City time: " + now.toLocaleTimeString([], { timeZone: s[1] })));
        c.appendChild(el("div", "Your time: opens " + win[0].toLocaleString([], f) + ", closes " + win[1].toLocaleString([], f)));
        box.appendChild(c);
      });
      box.insertBefore(el("p", open.length > 1 ? "Overlap now: " + open.join(" + ") : "No session overlap right now."), box.firstChild);
    };
    tick(); setInterval(tick, 1000);
  }

  // prop firm finder
  if ($("firms")) fetch("/api/firms").then(function (r) { return r.json(); }).then(function (d) {
    var draw = function () {
      var q = $("f-q").value.toLowerCase(), co = $("f-country").value.toLowerCase(), ty = $("f-type").value.toLowerCase(), box = $("firms"); box.textContent = "";
      var rules = [["f-fee", "fee", -1], ["f-size", "size", 1], ["f-target", "target", -1], ["f-daily", "daily", 1], ["f-overall", "overall", 1], ["f-split", "split", 1]];
      d.firms.forEach(function (f) {
        if (f.name.toLowerCase().indexOf(q) < 0 || String(f.countries || "").toLowerCase().indexOf(co) < 0) return;
        var plans = f.plans.filter(function (p) { return String(p.type).toLowerCase().indexOf(ty) > -1 && rules.every(function (r) { var v = parseFloat($(r[0]).value); return isNaN(v) || (p[r[1]] - v) * r[2] >= 0; }); });
        if (!plans.length) return;
        var c = el("div", undefined, "box"); c.appendChild(el("h3", f.name));
        c.appendChild(el("div", "Countries: " + (f.countries || "not stated") + " · Last verified " + f.verified));
        plans.forEach(function (p) { c.appendChild(el("p", p.type + " | $" + p.size + " account | Fee $" + p.fee + " | Target " + p.target + "% | Daily DD " + p.daily + "% | Max DD " + p.overall + "% | Split " + p.split + "%. " + (p.rules || ""))); });
        var a = el("a", "Official website ↗", "btn"); if (/^https:/.test(f.website)) a.href = f.website; a.target = "_blank"; a.rel = "noopener"; c.appendChild(a); box.appendChild(c);
      });
      if (!box.firstChild) box.appendChild(el("p", d.firms.length ? "No firm matches these filters." : "No verified firms have been added yet."));
    };
    $("filters").addEventListener("input", draw); $("filters").onsubmit = function (e) { e.preventDefault(); }; draw();
  });

  // publishing desk
  if ($("editor")) {
    var F = ["title", "slug", "description", "content", "category", "tags", "image", "author", "seoTitle", "seoDescription", "source", "sourceUrl", "video", "status"];
    try { $("key").value = sessionStorage.getItem("key") || ""; } catch (e) {}
    var call = function (path, method, body, type) {
      try { sessionStorage.setItem("key", $("key").value); } catch (e) {}
      var h = { authorization: "Bearer " + $("key").value }; if (type) h["content-type"] = type;
      return fetch(path, { method: method, headers: h, body: body }).then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.error); return d; }); });
    };
    var say = function (t) { $("msg").textContent = t; };
    var fail = function (e) { say(e.message); alert(e.message); };
    var reset = function () { var a = $("author").value; $("editor").reset(); $("author").value = a; $("id").value = ""; };
    $("clear").onclick = function () { reset(); say(""); };
    $("editor").onsubmit = function (e) {
      e.preventDefault(); var p = {}; F.forEach(function (k) { p[k] = $(k).value; }); p.breaking = $("breaking").checked;
      if ($("publishedAt").value) p.publishedAt = new Date($("publishedAt").value).toISOString();
      var btn = e.target.querySelector("button"); btn.disabled = true; say("Saving…");
      var file = $("file").files[0];
      (file ? call("/api/upload", "POST", file, file.type).then(function (d) { p.image = d.url; $("image").value = d.url; $("file").value = ""; }) : Promise.resolve())
        .then(function () { var id = $("id").value; return call("/api/posts" + (id ? "/" + id : ""), id ? "PUT" : "POST", JSON.stringify(p), "application/json"); })
        .then(function (d) { reset(); say("Saved: " + d.url); }).catch(fail).then(function () { btn.disabled = false; });
    };
    var load = function () {
      call("/api/posts?all=1", "GET").then(function (d) {
        $("mine").textContent = "";
        d.posts.forEach(function (p) {
          var row = el("div", undefined, "mine"), state = p.status === "draft" ? "Draft" : new Date(p.publishedAt) > new Date() ? "Scheduled" : "Live";
          row.appendChild(el("span", state + " · " + p.title));
          var ed = el("button", "Edit"), rm = el("button", "Delete"), g = el("span");
          ed.onclick = function () {
            reset(); F.forEach(function (k) { $(k).value = k === "tags" ? p.tags.join(", ") : p[k]; }); $("id").value = p.id; $("breaking").checked = p.breaking;
            var t = new Date(p.publishedAt); $("publishedAt").value = new Date(t - t.getTimezoneOffset() * 60000).toISOString().slice(0, 16); $("title").scrollIntoView({ block: "center" });
          };
          rm.onclick = function () { if (rm.textContent !== "Confirm?") { rm.textContent = "Confirm?"; return; } call("/api/posts/" + p.id, "DELETE").then(load).catch(fail); };
          g.appendChild(ed); g.appendChild(rm); row.appendChild(g); $("mine").appendChild(row);
        });
      }).catch(fail);
    };
    $("load").onclick = load;
    $("addfirm").onclick = function () { var v = $("firm").value; try { JSON.parse(v); } catch (e) { return fail(new Error("The firm text is not valid JSON.")); } call("/api/firms", "POST", v, "application/json").then(function () { alert("Firm saved."); }).catch(fail); };
    $("import").onchange = function () {
      this.files[0].text().then(function (t) {
        var map = { Economy: "economy", "Central Banks": "central-banks", Commodities: "commodities", "Gold & Silver": "commodities", Cryptocurrency: "cryptocurrency", Analysis: "market-analysis" };
        var old = JSON.parse(t).posts.filter(function (p) { return !p.sample; }), done = 0;
        return old.reduce(function (chain, p) {
          return chain.then(function () {
            return call("/api/posts", "POST", JSON.stringify({ title: p.title, slug: p.id, content: p.body, description: p.summary, category: map[p.category] || "forex-news", image: p.image && p.image.indexOf("https:") === 0 ? p.image : "", author: p.author, publishedAt: p.published, tags: [p.topic], source: p.source, sourceUrl: p.sourceUrl, video: p.video }), "application/json").then(function () { done++; }).catch(function () {});
          });
        }, Promise.resolve()).then(function () { alert("Moved " + done + " of " + old.length + " stories."); });
      }).catch(fail);
    };
  }
  localTimes(); markLikes(); all(".tv").forEach(widget);
})();
`;

const OG = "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";
