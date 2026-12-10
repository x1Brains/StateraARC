#!/usr/bin/env node
// token-meta — logos + info (website, X, Telegram, Discord, a short about) for listed tokens. Runs on the VPS (statera-meta.timer).
// ⛔ 12-09 (owner: "some tokens don't show their metadata — logos and info"): RadarDEX was the ONLY source of a token's links and
// the logo of every token it alone knew. Its domains (radardex.pro/.app/.io) stopped resolving, so every token page lost its links.
// Sources now: GeckoTerminal token info (logo, links, description) first, DexScreener profiles fill what it lacks. Both are free
// public APIs with rate limits, so this job is gentle (~25 GeckoTerminal calls a minute) and re-checks a token every 3 days.
// Output /root/statera-live/token-meta.json → the snapshot builder takes a missing iconUrl from it (logo-cache.mjs then caches the
// PNG like any other logo) and the API adds the links + about to /v2/token/<addr>/detail. Writes nothing else.
// Usage: node token-meta.mjs [--dry] [0xaddr …]   (addresses = check just these, now)
import fs from 'node:fs';

const SNAP = process.env.SNAPSHOT || '/root/statera-live/tokens-snapshot.json';
const OUT = process.env.TOKEN_META || '/root/statera-live/token-meta.json';
const DRY = process.argv.includes('--dry');
const ONLY = process.argv.slice(2).filter((a) => /^0x[0-9a-fA-F]{40}$/.test(a)).map((a) => a.toLowerCase());
const MAX_TOKENS = 600, PER_RUN = 120, RECHECK_MS = 3 * 86400e3, GT_GAP_MS = 6500; // GeckoTerminal throttles the VPS after ~3 quick calls (measured 12-10): ~9/min
// ⛔ 12-10: the first run got throttled, spent its 15 min on 429 retries and was killed before writing anything. Now: progress is
// saved every 10 tokens, a run stops at BUDGET_MS, and a second 429 in a row ends the run (the next hourly run picks up).
const BUDGET_MS = 10 * 60e3, SAVE_EVERY = 10;
let throttled = 0;
const UA = { accept: 'application/json', 'user-agent': 'StateraArc/1.0 (+https://www.stateraarc.com)' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };

// Only plain http(s) links reach the page; a description is text only, trimmed.
const url = (u) => (typeof u === 'string' && /^https?:\/\/[^\s"'<>]+$/i.test(u.trim()) ? u.trim() : null);
const handle = (h) => (typeof h === 'string' && /^[A-Za-z0-9_.]{1,64}$/.test(h.trim()) ? h.trim() : null);
const about = (s) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, 600) || null : null);

async function gecko(a) {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(`https://api.geckoterminal.com/api/v2/networks/arc/tokens/${a}/info`, { headers: UA, signal: AbortSignal.timeout(15000) }).catch(() => null);
    if (!r) return null;
    if (r.status === 429) { if (++throttled >= 2) return 'stop'; await sleep(30000); continue; }
    throttled = 0;
    if (!r.ok) return r.status === 404 ? {} : null; // 404 = GeckoTerminal doesn't know it (a checked answer); other errors retry next run
    const x = (await r.json().catch(() => null))?.data?.attributes; if (!x) return null;
    const tw = handle(x.twitter_handle), tg = handle(x.telegram_handle);
    return { img: /missing/i.test(x.image_url || '') ? null : url(x.image_url), website: url((x.websites || [])[0]),
      twitter: tw ? `https://x.com/${tw}` : null, telegram: tg ? `https://t.me/${tg}` : null, discord: url(x.discord_url), description: about(x.description) };
  }
  return null;
}

// DexScreener: up to 30 tokens per call; the first pair carrying a profile wins.
async function dexs(addrs) {
  const out = new Map();
  for (let i = 0; i < addrs.length; i += 30) {
    const j = await fetch(`https://api.dexscreener.com/tokens/v1/arc/${addrs.slice(i, i + 30).join(',')}`, { headers: UA, signal: AbortSignal.timeout(15000) })
      .then((r) => (r.ok ? r.json() : [])).catch(() => []);
    for (const p of Array.isArray(j) ? j : []) {
      const a = String(p?.baseToken?.address || '').toLowerCase(), inf = p?.info; if (!inf || out.has(a)) continue;
      const soc = (t) => url((inf.socials || []).find((s) => s?.type === t)?.url);
      out.set(a, { img: url(inf.imageUrl), website: url((inf.websites || [])[0]?.url), twitter: soc('twitter'), telegram: soc('telegram'), discord: soc('discord') });
    }
    await sleep(1000);
  }
  return out;
}

const snap = read(SNAP, null);
if (!snap?.tokens?.length) { console.log('[token-meta] no snapshot'); process.exit(0); }
const st = read(OUT, { asOf: 0, tokens: {} });
// Tokens worth describing: Circle/Arc core + anything with a real holder base and pool, deepest first.
const pool = snap.tokens.filter((t) => !t.bad && (t.isEcosystem || ((t.holders ?? 0) >= 50 && (t.liq ?? 0) >= 1000)))
  .sort((x, y) => Number(!!y.isEcosystem) - Number(!!x.isEcosystem) || (y.liq ?? 0) - (x.liq ?? 0)) // Circle/Arc core first (ARC has no pool)
  .slice(0, MAX_TOKENS).map((t) => t.address.toLowerCase());
const now = Date.now();
const due = ONLY.length ? ONLY : pool.filter((a) => now - (st.tokens[a]?.at || 0) > RECHECK_MS)
  .sort((x, y) => (st.tokens[x]?.at || 0) - (st.tokens[y]?.at || 0)).slice(0, PER_RUN); // never checked first

const save = () => { if (!DRY) { st.asOf = Date.now(); fs.writeFileSync(OUT + '.tmp', JSON.stringify(st)); fs.renameSync(OUT + '.tmp', OUT); } };
const ds = await dexs(due);
let got = 0, failed = 0, done = 0, stopped = '';
for (const a of due) {
  if (Date.now() - now > BUDGET_MS) { stopped = 'time budget'; break; }
  const g = await gecko(a); await sleep(GT_GAP_MS);
  if (g === 'stop') { stopped = 'rate-limited'; break; }
  if (g == null) { failed++; continue; } // network/server trouble: keep what we had, retry next run
  const d = ds.get(a) || {}, m = { at: now };
  for (const k of ['img', 'website', 'twitter', 'telegram', 'discord', 'description']) m[k] = g[k] || d[k] || null;
  m.src = g.img || g.website || g.twitter || g.description ? 'geckoterminal' : Object.keys(d).length ? 'dexscreener' : null;
  if (m.src) got++;
  st.tokens[a] = m; done++;
  if (DRY) console.log(a, JSON.stringify(m).slice(0, 240));
  if (done % SAVE_EVERY === 0) save();
}
const withLogo = Object.values(st.tokens).filter((m) => m.img).length, withLinks = Object.values(st.tokens).filter((m) => m.website || m.twitter || m.telegram || m.discord).length;
console.log(`[token-meta] ${new Date(now).toISOString()} candidates ${pool.length} due ${due.length} checked ${done} found ${got} failed ${failed}${stopped ? ' stopped: ' + stopped : ''} | stored ${Object.keys(st.tokens).length} logo ${withLogo} links ${withLinks}`);
save();
