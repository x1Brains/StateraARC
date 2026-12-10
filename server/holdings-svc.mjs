// Statera holdings indexer — runs on the VPS (clean IP, no serverless timeout, no RPC rate-limit wall).
// Reads a wallet's FULL bag straight from Arc: Transfer-log discovery + Uniswap-v4 pool discovery +
// Multicall3 balanceOf + on-chain metadata + V3/V2/Warp/V4 pricing. Caches each wallet's discovered
// token list so repeat loads skip the slow scan (sub-second). Key-gated; Vercel proxies to it.
import http from 'http';
import fs from 'fs';
import { spawn } from 'child_process';
import { keccak_256 } from '@noble/hashes/sha3';

const KEY = fs.readFileSync('/root/holdings-svc/key', 'utf8').trim();
const PORT = Number(process.env.PORT || 8788);
const SNAP_URL = 'https://www.stateraarc.com/tokens-snapshot.json';
const WARP_BASE = 'https://warp-arc-production.up.railway.app/api';

const RPCS = ['https://rpc.mainnet.arc.io', 'https://arc.drpc.org', 'https://arc.gateway.tenderly.co', 'https://rpc.blockdaemon.mainnet.arc.io', 'https://rpc.quicknode.mainnet.arc.io'];
const USDC = '0x3600000000000000000000000000000000000000';
const MC = '0xcA11bde05977b3631167028862bE2a173976CA11';
const V3_FACTORY = '0xf0db7b58379503491d857db50ac9ece64c653918';
const V2_FACTORY = '0x942bd5bfdc5317c5507e326f8eb4bb6058ab5c10';
const PM_V4 = '0x8366a39cc670b4001a1121b8f6a443a643e40951';
const V4_INIT = '0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const ZERO = '0x0000000000000000000000000000000000000000';

const pad = (a) => a.toLowerCase().replace('0x', '').padStart(64, '0');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hexN = (n) => '0x' + n.toString(16);
const hexToU8 = (h) => { h = h.replace(/^0x/, ''); const a = new Uint8Array(h.length / 2); for (let i = 0; i < a.length; i++) a[i] = parseInt(h.substr(i * 2, 2), 16); return a; };
const v4StateSlot = (poolId) => '0x' + Buffer.from(keccak_256(hexToU8(poolId.replace(/^0x/, '').padStart(64, '0') + (6).toString(16).padStart(64, '0')))).toString('hex');

let rr = 0, rid = 0;
async function rpc(method, params, tries = 5) {
  for (let i = 0; i < tries; i++) {
    const url = RPCS[(rr++) % RPCS.length];
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rid, method, params }), signal: AbortSignal.timeout(9000) }).then((x) => x.json());
      if (r && r.error && (r.error.code === -32005 || /rate|limit|range/i.test(r.error.message || ''))) { await sleep(250 * (i + 1)); continue; }
      return r;
    } catch { await sleep(250 * (i + 1)); }
  }
  return { error: 'exhausted' };
}
async function mapPool(items, fn, conc = 6) { const out = new Array(items.length); let i = 0; await Promise.all(Array.from({ length: Math.min(conc, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } })); return out; }
const call = (to, data) => rpc('eth_call', [{ to, data }, 'latest']);
function decStr(hex) { if (!hex || hex === '0x') return null; try { const d = hex.slice(2); if (d.length <= 128) { const s = Buffer.from(d, 'hex').toString('utf8').replace(/\0/g, '').trim(); return s || null; } const len = parseInt(d.slice(64, 128), 16); return Buffer.from(d.slice(128, 128 + len * 2), 'hex').toString('utf8').replace(/\0/g, '') || null; } catch { return null; } }
function encAggregate3(calls) { const n = calls.length; const heads = []; const tails = []; let off = n * 32; for (const c of calls) { const cd = c.data.slice(2); const cdPadded = cd + '0'.repeat((64 - (cd.length % 64)) % 64); const tuple = pad(c.target) + (1).toString(16).padStart(64, '0') + (96).toString(16).padStart(64, '0') + (cd.length / 2).toString(16).padStart(64, '0') + cdPadded; heads.push(off.toString(16).padStart(64, '0')); tails.push(tuple); off += tuple.length / 2; } return '0x82ad56cb' + (32).toString(16).padStart(64, '0') + n.toString(16).padStart(64, '0') + heads.join('') + tails.join(''); }
async function multicall(calls) { const r = await call(MC, encAggregate3(calls)); if (!r || !r.result) return calls.map(() => ({ ok: false, data: '0x' })); const d = r.result.slice(2); const arrOff = parseInt(d.slice(0, 64), 16) * 2; const n = parseInt(d.slice(arrOff, arrOff + 64), 16); const base = arrOff + 64; const out = []; for (let k = 0; k < n; k++) { const elOff = base + parseInt(d.slice(base + k * 64, base + k * 64 + 64), 16) * 2; const ok = parseInt(d.slice(elOff, elOff + 64), 16) === 1; const bytesOff = elOff + parseInt(d.slice(elOff + 64, elOff + 128), 16) * 2; const len = parseInt(d.slice(bytesOff, bytesOff + 64), 16); out.push({ ok, data: '0x' + d.slice(bytesOff + 64, bytesOff + 64 + len * 2) }); } return out; }
async function multicallChunked(calls, size = 300) { const res = []; for (let i = 0; i < calls.length; i += size) res.push(...await multicall(calls.slice(i, i + size))); return res; }

// Snapshot metadata cache (refreshed every 3 min).
let snapCache = { at: 0, meta: new Map() };
async function getMeta() {
  if (Date.now() - snapCache.at < 180000 && snapCache.meta.size) return snapCache.meta;
  // ⛔ 09-25: prices came from SNAP_URL = the static file baked into the last Vercel deploy (a ≤6h git backup since
  // the no-deploy switch) → portfolio values could be hours old. The fresh build lives on THIS box
  // (/root/statera-live, same file /api/snapshot serves) — read it from disk; the URL is only the fallback.
  try {
    let snap = null;
    try { snap = JSON.parse(fs.readFileSync('/root/statera-live/tokens-snapshot.json', 'utf8')); } catch { /* not on this box */ }
    if (!snap || !Array.isArray(snap.tokens) || snap.tokens.length < 200) snap = await fetch(SNAP_URL, { signal: AbortSignal.timeout(10000) }).then((r) => r.json());
    const m = new Map((snap.tokens || []).map((t) => [t.address.toLowerCase(), t])); snapCache = { at: Date.now(), meta: m };
  } catch { /* keep old */ }
  return snapCache.meta;
}
// Per-wallet discovered token list + v4 pools (skip the slow scan on repeat).
const listCache = new Map(); // addr -> { at, contracts:Set, v4pools:Map }
const respCache = new Map(); // addr -> { at, json } (dedupe rapid repeats)

const BIG_RPCS = ['https://arc.gateway.tenderly.co', 'https://rpc.blockdaemon.mainnet.arc.io'];
const BIG = 95000n, SMALL = 9500n;
async function bigLogs(params, seed) {
  for (let i = 0; i < 4; i++) {
    const url = BIG_RPCS[(seed + i) % BIG_RPCS.length];
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rid, method: 'eth_getLogs', params: [params] }), signal: AbortSignal.timeout(15000) }).then((x) => x.json());
      if (r && Array.isArray(r.result)) return r.result;
    } catch { /* next node */ }
    await sleep(300 * (i + 1));
  }
  return null;
}
/** getLogs over [from, to]: big ranges first, anything that fails re-done in small ranges with retries. Returns ranges still missing. */
async function scanRange(from, to, filter, onLogs, deadline) {
  if (from >= to) return 0;
  const big = []; for (let f = from; f < to; f += BIG) big.push([f, f + BIG > to ? to : f + BIG]);
  const small = [];
  await mapPool(big, async ([f, t], k) => {
    const r = Date.now() < deadline ? await bigLogs({ ...filter, fromBlock: hexN(f), toBlock: hexN(t) }, k) : null;
    if (r) onLogs(r); else for (let x = f; x < t; x += SMALL) small.push([x, x + SMALL > t ? t : x + SMALL]);
  }, 4);
  let todo = small;
  for (let pass = 0; pass < 5 && todo.length && Date.now() < deadline; pass++) {
    const failed = [];
    await mapPool(todo, async (rg) => { if (Date.now() > deadline) { failed.push(rg); return; } const r = await rpc('eth_getLogs', [{ ...filter, fromBlock: hexN(rg[0]), toBlock: hexN(rg[1]) }]); if (Array.isArray(r.result)) onLogs(r.result); else failed.push(rg); }, pass === 0 ? 6 : 3);
    todo = failed;
  }
  return todo.length;
}
// Shared Uniswap v4 pool registry: token -> [{ poolId, other, isC0 }], covering blocks [v4g.from, v4g.to].
const v4g = { from: null, to: null, map: new Map(), seen: new Set() };
let v4Busy = Promise.resolve();
function addV4(logs) {
  for (const l of logs) {
    const poolId = l.topics[1]; if (!poolId || v4g.seen.has(poolId)) continue; v4g.seen.add(poolId);
    const c0 = ('0x' + (l.topics[2] || '').slice(-40)).toLowerCase(), c1 = ('0x' + (l.topics[3] || '').slice(-40)).toLowerCase();
    (v4g.map.get(c0) || v4g.map.set(c0, []).get(c0)).push({ poolId, other: c1, isC0: true });
    (v4g.map.get(c1) || v4g.map.set(c1, []).get(c1)).push({ poolId, other: c0, isC0: false });
  }
}
function v4Registry(from, head, deadline) {
  // serialised: two wallets scanning at once must not both fill the same gap
  v4Busy = v4Busy.then(async () => {
    const f = { address: PM_V4, topics: [V4_INIT] };
    if (v4g.from == null) { if ((await scanRange(from, head, f, addV4, deadline)) === 0) { v4g.from = from; v4g.to = head; } return; }
    if (from < v4g.from && (await scanRange(from, v4g.from, f, addV4, deadline)) === 0) v4g.from = from;   // older wallet: extend back
    if (head > v4g.to && (await scanRange(v4g.to, head, f, addV4, deadline)) === 0) v4g.to = head;       // new blocks only
  }).catch(() => {});
  return v4Busy.then(() => v4g.map);
}

async function scanWallet(addr) {
  const head = BigInt((await rpc('eth_blockNumber', [])).result || '0x0');
  if (head === 0n) throw new Error('no head');
  // Wallet's active range. arc-scan /txs is page-capped so its "oldest" starts too late for active
  // wallets → scan back a full chain-lifetime floor (Arc is only days old) to catch every earlier buy.
  let oldest = null, page = '', guard = 0;
  do {
    const j = await fetch(`https://api.arc-scan.org/v1/address/${addr}/txs?limit=100${page ? '&page=' + page : ''}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(8000) }).then((r) => r.json()).catch(() => ({}));
    const items = j.items || []; if (items.length) oldest = items[items.length - 1].block;
    page = j.page && j.page.next ? j.page.next : ''; guard++;
  } while (page && guard < 15);
  const LIFETIME = 1000000n;
  const floor = head > LIFETIME ? head - LIFETIME : 0n;
  const from = oldest != null ? (BigInt(oldest) < floor ? BigInt(oldest) : floor) : floor;
  // 09-24 SPEED (a never-seen EMPTY wallet took 68s): two changes, same answers.
  // 1) Transfer logs in 95k-block ranges on the RPCs that allow them (~11 calls instead of ~105); a big range that
  //    fails is split back into 9.5k ranges on the normal pool, so coverage never shrinks.
  // 2) The v4 PoolManager Initialize scan is the SAME for every wallet - it is now one shared registry that only
  //    scans blocks it has not seen, instead of re-reading the whole window for each new wallet.
  const contracts = new Set([USDC]);
  const started = Date.now();
  const [txMiss, v4pools] = await Promise.all([
    scanRange(from, head, { topics: [TRANSFER, null, '0x' + pad(addr)] }, (logs) => { for (const l of logs) contracts.add((l.address || '').toLowerCase()); }, started + 60000),
    v4Registry(from, head, started + 80000),
  ]);
  contracts.delete(''); contracts.delete(ZERO);
  return { head, contracts, v4pools, txMiss };
}

async function buildHoldings(addr) {
  const meta = await getMeta();
  // Discovery (cached per wallet — the slow part), then fresh balances + prices each time.
  let disc = listCache.get(addr);
  let fromScan = false;
  if (!disc || Date.now() - disc.at > 1200000) { const s = await scanWallet(addr); disc = { at: Date.now(), contracts: s.contracts, v4pools: s.v4pools }; if (s.txMiss === 0) listCache.set(addr, disc); fromScan = true; }
  const contracts = disc.contracts, v4pools = disc.v4pools;
  const list = [...contracts];

  const nativeRaw = BigInt((await rpc('eth_getBalance', [addr, 'latest'])).result || '0x0');
  const nativeUsdc = Number(nativeRaw) / 1e18;
  const scanList = list.filter((a) => a !== USDC);
  const balRes = await multicallChunked(scanList.map((a) => ({ target: a, data: '0x70a08231' + pad(addr) })));
  const held = [];
  if (nativeUsdc > 0) held.push({ address: USDC, raw: nativeRaw, native: true });
  scanList.forEach((a, i) => { const b = balRes[i]; if (b && b.ok && b.data.length >= 66) { const raw = BigInt(b.data.slice(0, 66)); if (raw > 0n) held.push({ address: a, raw }); } });

  const unknown = held.filter((h) => !meta.has(h.address));
  if (unknown.length) {
    const calls = [];
    for (const h of unknown) calls.push({ target: h.address, data: '0x95d89b41' }, { target: h.address, data: '0x06fdde03' }, { target: h.address, data: '0x313ce567' });
    const mr = await multicallChunked(calls, 150);
    unknown.forEach((h, i) => { const sym = decStr(mr[i * 3]?.data), nm = decStr(mr[i * 3 + 1]?.data); const decHex = mr[i * 3 + 2]?.data; const dec = decHex && decHex !== '0x' ? parseInt(decHex.slice(0, 66), 16) : 18; h.on = { symbol: sym, name: nm, decimals: Number.isFinite(dec) && dec <= 36 ? dec : 18 }; });
  }

  const PX_MAX = 1e6;
  const sane = (p) => (p != null && isFinite(p) && p > 0 && p < PX_MAX ? p : null);

  // V3/V2 USDC pool price for unknowns.
  const priceMap = new Map();
  if (unknown.length) {
    const poolCalls = [];
    for (const h of unknown) { for (const fee of [10000, 3000, 500, 100]) poolCalls.push({ target: V3_FACTORY, data: '0x1698ee82' + pad(h.address) + pad(USDC) + fee.toString(16).padStart(64, '0'), _t: h.address }); poolCalls.push({ target: V2_FACTORY, data: '0xe6a43905' + pad(h.address) + pad(USDC), _t: h.address }); }
    const pr = await multicallChunked(poolCalls, 200);
    const poolOf = new Map();
    poolCalls.forEach((c, i) => { if (poolOf.has(c._t)) return; const d = pr[i]; if (!d || !d.ok || d.data.length < 66) return; const p = ('0x' + d.data.slice(26, 66)).toLowerCase(); if (p !== ZERO) poolOf.set(c._t, p); });
    const ptoks = [...poolOf.entries()];
    const priceCalls = [];
    for (const [tok, pool] of ptoks) { priceCalls.push({ target: USDC, data: '0x70a08231' + pad(pool), _t: tok, _k: 'usdc' }); priceCalls.push({ target: pool, data: '0x0dfe1681', _t: tok, _k: 't0' }); priceCalls.push({ target: pool, data: '0x3850c7bd', _t: tok, _k: 'slot0' }); priceCalls.push({ target: tok, data: '0x70a08231' + pad(pool), _t: tok, _k: 'tokbal' }); }
    const cr = await multicallChunked(priceCalls, 200);
    const grp = new Map();
    priceCalls.forEach((c, i) => { const g = grp.get(c._t) || {}; g[c._k] = cr[i]; grp.set(c._t, g); });
    for (const [tok, g] of grp) {
      const dec = meta.get(tok)?.decimals ?? unknown.find((u) => u.address === tok)?.on?.decimals ?? 18;
      const usdcBal = g.usdc?.ok && g.usdc.data.length >= 66 ? Number(BigInt(g.usdc.data.slice(0, 66))) / 1e6 : 0;
      const t0 = g.t0?.ok && g.t0.data.length >= 66 ? ('0x' + g.t0.data.slice(26, 66)).toLowerCase() : null;
      const usdcIsToken0 = t0 === USDC; let price = null;
      if (g.slot0?.ok && g.slot0.data.length >= 66) { const sqrtP = BigInt(g.slot0.data.slice(0, 66)); if (sqrtP > 0n) { const ratio = (Number(sqrtP) / 2 ** 96) ** 2; const dexp = 10 ** (dec - 6); if (isFinite(ratio) && ratio > 0) price = (usdcIsToken0 ? 1 / ratio : ratio) * dexp; } }
      if (price == null && usdcBal > 0) { const tokBal = g.tokbal?.ok && g.tokbal.data.length >= 66 ? Number(BigInt(g.tokbal.data.slice(0, 66))) / 10 ** dec : 0; if (tokBal > 0) price = usdcBal / tokBal; }
      if (price != null && isFinite(price) && price > 0) priceMap.set(tok, price);
    }
  }

  // Warp curve price for anything still unpriced.
  const warpPrice = new Map();
  const stillUnpriced = held.filter((h) => h.address !== USDC && meta.get(h.address)?.price == null && !priceMap.has(h.address));
  await mapPool(stillUnpriced, async (h) => { try { const w = await fetch(`${WARP_BASE}/tokens/${h.address}`, { signal: AbortSignal.timeout(6000) }).then((r) => r.json()); const raw = w?.price ?? w?.data?.price; const n = Number(raw); if (raw != null && isFinite(n) && n > 0) { const dec = meta.get(h.address)?.decimals ?? h.on?.decimals ?? 18; warpPrice.set(h.address, n * Math.pow(10, dec - 18)); } } catch { /* */ } }, 6);

  // V4 pricing (non-USDC pairs), hop quote currency to USD.
  const v4Price = new Map();
  const needV4 = held.filter((h) => h.address !== USDC && meta.get(h.address)?.price == null && !priceMap.has(h.address) && !warpPrice.has(h.address) && v4pools.has(h.address));
  if (needV4.length) {
    const usdOf = async (a) => { if (a === USDC) return 1; const s = sane(meta.get(a)?.price) ?? sane(priceMap.get(a)) ?? sane(warpPrice.get(a)); if (s != null) return s; try { const w = await fetch(`${WARP_BASE}/tokens/${a}`, { signal: AbortSignal.timeout(6000) }).then((r) => r.json()); const n = Number(w?.price ?? w?.data?.price); if (isFinite(n) && n > 0) { const dec = meta.get(a)?.decimals ?? 18; return n * Math.pow(10, dec - 18); } } catch { /* */ } return null; };
    for (const h of needV4) {
      const cands = v4pools.get(h.address); if (!cands) continue;
      for (const { poolId, other, isC0 } of cands) {
        const otherUsd = await usdOf(other); if (otherUsd == null) continue;
        const s0 = await call(PM_V4, '0x1e2eaeaf' + v4StateSlot(poolId).slice(2)); if (!s0 || !s0.result || s0.result === '0x') continue;
        let sqrtP; try { sqrtP = BigInt(s0.result) & ((1n << 160n) - 1n); } catch { continue; } if (sqrtP <= 0n) continue;
        const ratio = (Number(sqrtP) / 2 ** 96) ** 2;
        const decTok = meta.get(h.address)?.decimals ?? h.on?.decimals ?? 18;
        const decOther = other === USDC ? 6 : (meta.get(other)?.decimals ?? 18);
        const price = (isC0 ? ratio : 1 / ratio) * Math.pow(10, decTok - decOther) * otherUsd;
        if (isFinite(price) && price > 0) { v4Price.set(h.address, price); break; }
      }
    }
  }

  const holdings = held.map((h) => {
    const m = meta.get(h.address);
    const decimals = h.native ? 6 : (m?.decimals ?? h.on?.decimals ?? 18);
    const amount = Number(h.raw) / 10 ** (h.native ? 18 : decimals);
    let price = h.address === USDC ? 1 : (sane(m?.price) ?? sane(priceMap.get(h.address)) ?? sane(warpPrice.get(h.address)) ?? sane(v4Price.get(h.address)));
    let usd = price != null ? amount * price : null;
    if (usd != null && usd > 1e9) { price = null; usd = null; }
    return { address: h.address, symbol: h.native ? 'USDC' : (m?.symbol ?? h.on?.symbol ?? '?'), name: h.native ? 'USD Coin' : (m?.name ?? h.on?.name ?? m?.symbol ?? h.on?.symbol ?? ''), decimals, amount, price: price ?? null, usd, iconUrl: m?.iconUrl ?? null };
  }).filter((h) => h.amount > 0).filter((h) => !(h.usd == null && h.amount < 1e-6));
  holdings.sort((a, b) => (b.usd ?? -1) - (a.usd ?? -1));
  const total = holdings.reduce((s, h) => s + (h.usd ?? 0), 0);
  return { address: addr, count: holdings.length, total, holdings, cached: !fromScan, generatedAt: Date.now() };
}

const inflight = new Map(); // addr -> Promise (coalesce concurrent identical requests)
const logoMiss = new Set();  // tokens with a background logo fetch in flight (capped, see /logo route)
const ipHits = new Map();   // naive per-IP rate limit (internet-facing via Tailscale funnel)
const MAX_SCANS = 6;        // cap concurrent COLD scans so nobody can overload the box
http.createServer(async (req, res) => {
  try {
    if (req.headers['x-relay-key'] !== KEY) { res.writeHead(403).end('nope'); return; }
    // TOKEN SNAPSHOT (09-24): the site reads the screener list from here through /api/snapshot, so a fresh build no
    // longer needs a Vercel DEPLOY (Hobby deploy limit blocked the good list for a day). Written by
    // /root/vps-snapshot-push.sh only when a build has >= 500 tokens. Not rate-limited: Vercel edge-caches it.
    if (/\/snapshot$/.test(new URL(req.url, 'http://x').pathname)) {
      try {
        const f = '/root/statera-live/tokens-snapshot.json', st = fs.statSync(f);
        res.writeHead(200, { 'content-type': 'application/json', 'x-snapshot-age': String(Math.round((Date.now() - st.mtimeMs) / 1000)) }).end(fs.readFileSync(f));
      } catch { res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'no snapshot yet' })); }
      return;
    }
    // TOKEN LOGO (09-25) for the share cards: /root/statera-live/logos/<addr>.png, made by scripts/logo-cache.mjs (192px
    // PNG — IPFS/WebP/SVG logos pre-converted, since the card renderer can't draw WebP and IPFS is too slow for a crawl).
    // A miss answers 404 at once and kicks a background fetch for that one token, so the NEXT card has it.
    { const m = new URL(req.url, 'http://x').pathname.match(/\/logo\/(0x[0-9a-fA-F]{40})$/);
      if (m) {
        const a = m[1].toLowerCase(), f = `/root/statera-live/logos/${a}.png`;
        if (fs.existsSync(f)) { res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' }).end(fs.readFileSync(f)); return; }
        if (!logoMiss.has(a) && logoMiss.size < 20) {
          logoMiss.add(a);
          const cp = spawn('node', ['/root/statera-repo/scripts/logo-cache.mjs', a], { stdio: 'ignore', detached: true });
          cp.on('exit', () => setTimeout(() => logoMiss.delete(a), 10 * 60e3)); cp.unref();
        }
        res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"no logo yet"}'); return;
      } }
    const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?').toString().split(',')[0];
    const now = Date.now(); const w = ipHits.get(ip) || { n: 0, t: now };
    if (now - w.t > 60000) { w.n = 0; w.t = now; } w.n++; ipHits.set(ip, w);
    if (w.n > 60) { res.writeHead(429).end('slow down'); return; }
    const u = new URL(req.url, 'http://x');
    const addr = (u.searchParams.get('addr') || '').toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(addr)) { res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'bad address' })); return; }
    const cached = respCache.get(addr);
    if (cached && Date.now() - cached.at < 45000) { res.writeHead(200, { 'content-type': 'application/json' }).end(cached.json); return; }
    let p = inflight.get(addr);
    if (!p) {
      // Only cap NEW cold work (a cached-list recompute is cheap, but a fresh scan is heavy).
      const willScan = !(listCache.get(addr) && Date.now() - listCache.get(addr).at <= 1200000);
      if (willScan && inflight.size >= MAX_SCANS) { res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'busy' })); return; }
      p = buildHoldings(addr).finally(() => inflight.delete(addr)); inflight.set(addr, p);
    }
    const data = await p;
    const json = JSON.stringify(data);
    respCache.set(addr, { at: Date.now(), json });
    res.writeHead(200, { 'content-type': 'application/json' }).end(json);
  } catch (e) { res.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'holdings failed: ' + (e?.message || String(e)) })); }
}).listen(PORT, '0.0.0.0', () => console.log('holdings-svc on :' + PORT));
