// Kojelaudan uutisvälityspalvelin (Cloudflare Worker)
//
// Selain ei saa hakea Ylen, Iltalehden ja Verkkouutisten RSS-syötteitä suoraan
// (CORS-esto). Tämä Worker hakee syötteet, yhdistää ne, poistaa yli 24 tuntia
// vanhat ja palauttaa saman JSON-muodon kuin data/news.json.
// Vastaus välimuistitetaan Cloudflaren reunalla 5 minuutiksi.
//
// Osoite .../price palauttaa pörssisähkön hinnat (Nord Pool, FI, varalla Elering)
// samassa muodossa kuin data/price.json. Hinnat haetaan kerran päivässä klo 16
// Suomen aikaa, jolloin seuraavan vuorokauden hinnat ovat tiedossa.
// Käyttöönotto: ks. README.md, kohta "Uutisten välityspalvelin".

const FEEDS = {
  "Yle": ["https://yle.fi/rss/uutiset/tuoreimmat"],
  "Iltalehti": ["https://www.iltalehti.fi/rss/uutiset.xml",
                "https://www.iltalehti.fi/rss/rss.xml",
                "https://www.iltalehti.fi/rss.xml"],
  "Ilta-Sanomat": ["https://www.is.fi/rss/tuoreimmat.xml",
                   "https://www.is.fi/rss/kotimaa.xml"],
  "Verkkouutiset": ["https://www.verkkouutiset.fi/feed/"],
};
const MAX_AGE_S = 24 * 3600;   // yli vuorokauden vanhat uutiset pois
const MAX_NEWS = 300;
const CACHE_S = 300;           // reunavälimuisti 5 min
const UA = "Mozilla/5.0 (compatible; kojelauta/1.0; +https://jarippeltola.com/kojelauta/)";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", shy: "­" };
function decode(s) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] === "#") {
        const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(n) ? String.fromCodePoint(n) : m;
      }
      return ENT[e.toLowerCase()] ?? m;
    })
    .trim();
}

function tag(block, ...names) {
  for (const n of names) {
    const m = block.match(new RegExp(`<${n}(?:\\s[^>]*)?>([\\s\\S]*?)</${n}>`, "i"));
    if (m && m[1].trim()) return decode(m[1]);
    const h = block.match(new RegExp(`<${n}\\s[^>]*href="([^"]+)"`, "i"));  // Atom <link href=.../>
    if (h) return decode(h[1]);
  }
  return "";
}

function parseFeed(xml, source) {
  const blocks = xml.match(/<item[\s>][\s\S]*?<\/item>/gi) || xml.match(/<entry[\s>][\s\S]*?<\/entry>/gi) || [];
  const out = [];
  for (const b of blocks) {
    const title = tag(b, "title");
    let link = tag(b, "link");
    const date = tag(b, "pubDate", "published", "updated", "dc:date");
    if (!title || !link) continue;
    link = link.replace("?origin=rss", "");
    const t = Date.parse(date);
    out.push({ source, title: decode(title), link, ts: Number.isFinite(t) ? t / 1000 : 0 });
  }
  return out;
}

async function getSource(name, urls) {
  let lastErr = "tyhjä syöte";
  for (const url of urls) {
    try {
      const r = await fetch(url, {
        headers: { "User-Agent": UA, "Accept": "application/rss+xml, application/xml, */*" },
        cf: { cacheTtl: 120 },
      });
      if (!r.ok) { lastErr = `${r.status} ${r.statusText}`; continue; }
      const items = parseFeed(await r.text(), name);
      if (items.length) return { items };
    } catch (e) {
      lastErr = e.message;
    }
  }
  return { error: `${name}: ${lastErr}` };
}

async function buildNews() {
  const results = await Promise.all(Object.entries(FEEDS).map(([n, u]) => getSource(n, u)));
  const cutoff = Date.now() / 1000 - MAX_AGE_S;
  const seen = new Set();
  const items = results.flatMap(r => r.items || [])
    .filter(it => it.ts >= cutoff)
    .sort((a, b) => b.ts - a.ts)
    .filter(it => !seen.has(it.link) && seen.add(it.link))
    .slice(0, MAX_NEWS);
  return {
    items,
    errors: results.filter(r => r.error).map(r => r.error),
    generated: new Date().toISOString(),
  };
}

// ---------- pörssisähkö ----------
const VAT = 0.255;                 // Suomen yleinen arvonlisävero
const PRICE_HOUR = 16;             // huomisen hinnat haetaan klo 16 Suomen aikaa
const PRICE_RETRY_S = 600;         // jos huomisen hinnat puuttuvat vielä, uusi yritys 10 min päästä
const TZ = "Europe/Helsinki";

// Helsingin seinäkelloaika → UTC-millisekunnit (huomioi kesäajan)
function tzOffsetMs(ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(ms / 1000) * 1000;
}
function helsinkiParts(ms) {
  const d = new Date(ms + tzOffsetMs(ms));
  return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate(), h: d.getUTCHours() };
}
function helsinkiTime(y, m, d, h = 0) {
  const guess = Date.UTC(y, m, d, h);
  let t = guess - tzOffsetMs(guess);
  return guess - tzOffsetMs(t);
}
const isoDate = ms => new Date(ms).toISOString().slice(0, 10);

async function fetchJson(url, tries = 3) {
  for (let n = 1; ; n++) {
    try {
      const r = await fetch(url, { headers: { "User-Agent": UA, "Accept": "application/json" } });
      if (r.status === 204) return null;                 // päivän hintoja ei vielä julkaistu
      if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
      return await r.json();
    } catch (e) {
      if (n >= tries) throw e;
      await new Promise(res => setTimeout(res, 2000 * n));
    }
  }
}

async function nordPoolDay(date) {           // date = CET-toimituspäivä "YYYY-MM-DD"
  const j = await fetchJson("https://dataportal-api.nordpoolgroup.com/api/DayAheadPrices" +
    `?date=${date}&market=DayAhead&deliveryArea=FI&currency=EUR`);
  if (!j) return [];
  return (j.multiAreaEntries || [])
    .filter(e => e.entryPerArea && e.entryPerArea.FI != null)
    .map(e => [Date.parse(e.deliveryStart), Date.parse(e.deliveryEnd), e.entryPerArea.FI]);
}

async function elering(startMs, endMs) {
  const j = await fetchJson("https://dashboard.elering.ee/api/nps/price" +
    `?start=${new Date(startMs).toISOString()}&end=${new Date(endMs).toISOString()}`);
  const rows = ((j && j.data && j.data.fi) || []).sort((a, b) => a.timestamp - b.timestamp);
  return rows.map((r, i) => {
    const s = r.timestamp * 1000;
    const t = i + 1 < rows.length ? rows[i + 1].timestamp * 1000 : s + 15 * 60000;
    return [s, t, r.price];
  });
}

function covers(points, a, b) {              // kattavatko hinnat välin a–b aukottomasti?
  let t = a;
  for (const s of [...points.keys()].sort((x, y) => x - y)) {
    if (s > t) return false;
    t = Math.max(t, s + points.get(s).minutes * 60000);
    if (t >= b) return true;
  }
  return t >= b;
}

async function buildPrice(now = Date.now()) {
  const { y, m, d } = helsinkiParts(now);
  const dayStart = helsinkiTime(y, m, d), tomorrow = helsinkiTime(y, m, d + 1), end = helsinkiTime(y, m, d + 2);
  const points = new Map(), problems = [];
  let source = "Nord Pool";
  const add = ([s, t, eurMwh]) => {
    if (s < dayStart || s >= end || points.has(s)) return 0;
    let c = eurMwh / 10;                     // €/MWh → c/kWh
    if (c > 0) c *= 1 + VAT;                 // ALV vain positiiviseen hintaan
    points.set(s, { start: new Date(s).toISOString(), minutes: Math.round((t - s) / 60000), price: Math.round(c * 1000) / 1000 });
    return 1;
  };
  // Nord Poolin toimituspäivä on CET-päivä → eilinen, tänään ja huominen kattavat Suomen vuorokaudet
  for (const k of [-1, 0, 1]) {
    const date = isoDate(Date.UTC(y, m, d + k));
    try { (await nordPoolDay(date)).forEach(add); }
    catch (e) { problems.push(`Nord Pool ${date}: ${e.message}`); }
  }
  if (problems.length || !covers(points, dayStart, end)) {
    try { if ((await elering(dayStart, end)).map(add).some(Boolean)) source = "Nord Pool / Elering"; }
    catch (e) { problems.push(`Elering: ${e.message}`); }
  }
  const okToday = covers(points, dayStart, tomorrow);
  return {
    points: [...points.keys()].sort((a, b) => a - b).map(k => points.get(k)),
    vat: VAT, source,
    hasTomorrow: covers(points, tomorrow, end),
    errors: okToday ? [] : (problems.length ? problems : ["tämän päivän hinnoissa on aukkoja"]),
    generated: new Date(now).toISOString(),
  };
}

// Kuinka kauan hinnat pidetään muistissa: seuraavaan klo 16 asti, mutta jos klo 16 jälkeen
// huomisen hinnat puuttuvat vielä, yritetään uudelleen 10 minuutin päästä.
function priceTtl(data, now = Date.now()) {
  const { y, m, d, h } = helsinkiParts(now);
  if (data.errors.length) return PRICE_RETRY_S;
  if (h >= PRICE_HOUR && !data.hasTomorrow) return PRICE_RETRY_S;
  const next = helsinkiTime(y, m, h >= PRICE_HOUR ? d + 1 : d, PRICE_HOUR);
  return Math.max(60, Math.round((next - now) / 1000));
}

// ---------- reititys ----------
async function cached(ctx, key, build, ttl) {
  const cache = caches.default;
  const hit = await cache.match(key);
  if (hit) return hit;
  const data = await build();
  const headers = { ...CORS, "Content-Type": "application/json; charset=utf-8" };
  const body = JSON.stringify(data);
  ctx.waitUntil(cache.put(key, new Response(body, { headers: { ...headers, "Cache-Control": `public, max-age=${ttl(data)}` } })));
  return new Response(body, { headers: { ...headers, "Cache-Control": "no-cache" } });
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: CORS });
    const url = new URL(request.url);
    if (url.pathname.replace(/\/+$/, "") === "/price")
      return cached(ctx, new Request(new URL("/price-v1", url).toString()), () => buildPrice(), d => priceTtl(d));
    return cached(ctx, new Request(new URL("/news", url).toString()), buildNews, () => CACHE_S);
  },
};

// testejä varten
export { buildPrice, priceTtl, helsinkiTime, helsinkiParts };
