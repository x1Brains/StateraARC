import { useEffect, useMemo, useState } from 'react';
import { TokenLogo } from './TokenLogo';
import { PriceChart } from './PriceChart';
import { MoneyFlowCard, ProfitCard, TopTraders, LiveTrades } from './TokenInsights';
import { TokenLinks } from './TokenLinks';
import { fetchWarpToken, type WarpToken } from '../lib/warp';
import { usd, tprice, compact, fetchTokenTransfers, fetchRadarTokenDetail, fetchRadarHolders, fetchRadarSwaps, fetchPoolTrades, fetchOnchainPoolStats, fetchAllOnchainPools, fetchOnchainDayStats, fetchOnchainMakers24, resolveMakers, fetchTokenHolders, fetchTokenBurn, fetchTokenDecimals, primePool, tokenShareUrl, type DayStats, type TokenTransfer, type RadarTokenDetail, type RadarHolder, type RadarSwap, type OnchainPool } from '../lib/arc';
import type { Token } from '../lib/arc';
import { v2Enabled, v2TokenDetail, v2Trades, v2WalletSwaps, v2History, v2MakerTrades, type V2TokenDetail, type V2Trades, type V2HistTrade } from '../lib/v2';
import { isStateraImpersonator, stateraHasToken, ABANDONED, NO_POOL_YET, NATIVE_USDC_ADDR } from '../lib/rules';
import { fetchWalletTokenTrades, type WalletTrade } from '../lib/arc';
import { IconArrowLeft, IconArrowRight, IconExternal, IconCheck, IconCopy, IconChevronDown, IconX, IconLink, IconCamera } from './icons';
import { useNames, displayName } from '../lib/names';

// Pre-public (chain 5042) token detail. Source: arc-scan.org REST /tokens/{a} (UNOFFICIAL indexer,
// reliable, unverified aggregates). No internal on-chain detail — 5042 has no Blockscout API and the
// arc-scan.org website is Cloudflare-gated, so we render from the REST payload we can trust to fetch.
const REST = 'https://api.arc-scan.org/v1';

interface Detail {
  symbol: string; name: string; decimals: number; standard: string;
  holders: number | null; supply: string | null; transfers24h: number | null;
  creator: string | null; size: number | null; lookalike: boolean; reservedName: boolean;
  reservedCheck: string | null;
}

// Hover text for the "Holders $0.10+" stat (09-30 owner: the old text always said "most of them dust" — ARGUS is 15,449 of
// 20,755 = 74% ABOVE ten cents). States the real split, both parts from the same on-chain holder count.
function holdersTip(h: { over: number; total: number | null; minUsd: number; capped: boolean }, fallbackTotal: number | null): string {
  const total = h.total ?? fallbackTotal;
  const over = `${h.over.toLocaleString()}${h.capped ? '+' : ''}`;
  if (total == null || total <= 0 || h.capped) return `${over} wallets hold at least $${h.minUsd.toFixed(2)} of this token.`;
  const under = Math.max(0, total - h.over);
  // one decimal near the ends — GLITCH's 244 of 64,790 is 0.4%, not '0%'
  const pct = (n: number) => { const v = (n / total) * 100; return `${v > 0 && v < 1 ? v.toFixed(1) : v > 99 && v < 100 ? v.toFixed(1) : Math.round(v)}%`; };
  return `${over} of ${total.toLocaleString()} holders (${pct(h.over)}) hold at least $${h.minUsd.toFixed(2)} of it; ${under.toLocaleString()} (${pct(under)}) hold less than that.`;
}

const VENUE_NAME: Record<string, string> = { V4: 'Uniswap V4', V3: 'Uniswap V3', V2: 'Uniswap V2', WarpV2: 'Warp V2', Warp: 'Warp curve', Aero: 'Aerodrome', Archery: 'Archery', UniV2: 'Uniswap V2' };
export function PremainDetail({ address, seed, ready = true, onBack, onTrade, wallet, onConnect }: { address: string; seed?: Token; ready?: boolean; onBack: () => void; onTrade?: (t: { address: string; symbol: string; name?: string; price?: number | null }) => void; wallet?: string | null; onConnect?: () => void }) {
  const [d, setD] = useState<Detail | null>(null);
  const [warp, setWarp] = useState<WarpToken | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [rd, setRd] = useState<RadarTokenDetail | null>(null);
  const [meta, setMeta] = useState<V2TokenDetail['meta']>(null); // links + about (token-meta.mjs via /detail)
  const [holders, setHolders] = useState<RadarHolder[] | null>(null);
  const [holderCount, setHolderCount] = useState<number | null>(null);
  const [txs, setTxs] = useState<TokenTransfer[] | null>(null);
  const [swaps, setSwaps] = useState<RadarSwap[] | null>(null);
  const [ocPool, setOcPool] = useState<{ tvl: number | null; reserveQuote: number | null; reserveBase: number | null; pool?: string | null; price?: number | null } | null>(null);
  const [ocPools, setOcPools] = useState<OnchainPool[] | null>(null);
  const [dayStats, setDayStats] = useState<DayStats | null>(null);
  const [dec, setDec] = useState<number | null>(null); // token decimals actually used for every on-chain read
  const [locks, setLocks] = useState<V2TokenDetail['locks']>(null);
  const [holdersOver, setHoldersOver] = useState<V2TokenDetail['holdersOver']>(null);
  const [chainHolders, setChainHolders] = useState<number | null>(null); // our own on-chain index's holder count
  const [burn, setBurn] = useState<{ burnt: number; supply: number | null; pct: number | null } | null>(null);
  const [tab, setTab] = useState<'txns' | 'traders' | 'holders' | 'mine'>('txns');
  // 10-20: the swap store's live feed (filters, any age, maker per row); false = store unreachable → the old 24h table
  const [storeTx, setStoreTx] = useState(v2Enabled);
  // a wallet picked from the feed / Top traders / Money flow: its trades are plotted on the chart and filter the feed
  const [makerSel, setMakerSel] = useState<string | null>(null);
  const [makerTrades, setMakerTrades] = useState<WalletTrade[] | null>(null);
  useEffect(() => { setMakerSel(null); setStoreTx(v2Enabled); }, [address]);
  useEffect(() => {
    if (!makerSel) { setMakerTrades(null); return; }
    let alive = true;
    v2MakerTrades(address, makerSel).then((t) => { if (alive) setMakerTrades(t.map((x) => ({ ts: x.time, side: x.side, qty: x.amount, usd: x.usd, price: x.price, tx: x.tx }))); }).catch(() => { if (alive) setMakerTrades([]); });
    return () => { alive = false; };
  }, [address, makerSel]);
  const pickMaker = (w: string | null) => { setMakerSel(w); if (w) setTab('txns'); };
  // The connected wallet's own buys/sells of this token (rebuilt in this browser from its transactions) — listed in
  // "My trades" and marked on the chart.
  const [mine, setMine] = useState<WalletTrade[] | null>(null);
  // 10-20: trades older than the 24h list, paged from the swap store ("Load older trades")
  const [olderTx, setOlderTx] = useState<{ rows: V2HistTrade[]; more: boolean; busy: boolean; err?: boolean }>({ rows: [], more: true, busy: false });
  const [txFilter, setTxFilter] = useState<'all' | 'buy' | 'sell'>('all');
  useEffect(() => { setOlderTx({ rows: [], more: true, busy: false }); }, [address, txFilter]);
  // Trades paging (10-02): the detail carries the newest 100 + the day's counts; any other page / filter asks the server.
  const [tradeSum, setTradeSum] = useState<{ total: number; buys: number; sells: number; since: number | null } | null>(null);
  const [txPage, setTxPage] = useState(0);
  const [biggest, setBiggest] = useState<V2TokenDetail['biggest']>(null);
  const [bigWin, setBigWin] = useState<'h1' | 'h12' | 'h24'>('h24');
  const [pageRows, setPageRows] = useState<{ key: string; d: V2Trades } | null>(null);
  // 09-30 owner: the pools list is always shown OPEN; only with 4+ pools can it be collapsed (and it starts open then too)
  const [poolsOpen, setPoolsOpen] = useState(true);
  useEffect(() => { setPoolsOpen(true); }, [address]);
  const [calcAmt, setCalcAmt] = useState('');
  // Loading scene (owner 09-29: "a nice loading scene … Statera fading in and out"): the page stays hidden behind the
  // breathing S until its first chain data lands, then fades in whole — no panels jumping in one by one. Never longer
  // than 6.5 s: whatever has arrived by then is shown.
  const [loadTimedOut, setLoadTimedOut] = useState(false);
  useEffect(() => { setLoadTimedOut(false); const t = setTimeout(() => setLoadTimedOut(true), 2500); return () => clearTimeout(t); }, [address]);

  // Warp (chain 5042) price/mcap + it backs the candlestick chart below.
  useEffect(() => {
    let alive = true; setWarp(null);
    fetchWarpToken(address).then((w) => { if (alive) setWarp(w); });
    return () => { alive = false; };
  }, [address]);

  // DEX-style detail: RadarDEX token stats (buys/sells/burned/change) + rich holders (with pool/dev
  // flags + accurate %), plus recent on-chain transfers (mainnet RPC).
  useEffect(() => {
    // ⛔ 09-25: on a DIRECT load (every visitor arriving from a shared link) this ran before the token list had loaded,
    // so `seed` — which carries the token's real pool — was undefined and every read fell back to pool DISCOVERY. For EURC
    // that picked the pool with the most USDC, which has no swaps: empty 24h stats after 13.9s, 5m/6h change never shown.
    // Wait for the list (`ready`, well under a second) so every visitor gets the snapshot's pool.
    if (!ready) return;
    setTradeSum(null); setTxPage(0); setPageRows(null); setBiggest(null);
    let alive = true; setRd(null); setMeta(null); setHolders(null); setHolderCount(null); setTxs(null); setSwaps(null); setOcPool(null); setOcPools(null); setDayStats(null); setBurn(null); setDec(null); setLocks(null); setHoldersOver(null); setChainHolders(null);
    // Prime the pool cache from the snapshot so every panel skips the slow ~900k-block pool-discovery scan.
    if (seed && (seed.pool || seed.poolId || seed.v4PoolId || seed.v2Pairs?.length)) primePool(address, { pool: seed.pool, poolId: seed.poolId, usdcIsC0: seed.usdcIsC0, v4PoolId: seed.v4PoolId, v4UsdcIsC0: seed.v4UsdcIsC0, v2Pairs: seed.v2Pairs });
    // 09-29: the chart mounts once `dec` is known — it waited for the whole detail response (up to ~10 s on a cold token)
    // although the list row already carries the decimals (the same value the server uses). Start it now.
    if (seed?.decimals != null) setDec(seed.decimals);
    (async () => {
      // ⛔ ON-CHAIN IS PRIMARY (owner, 09-24). Every market number on this page is read from the chain first;
      // RadarDEX / Warp only fill what the chain can't give (socials, deployer, 5m change when a coin has no
      // swaps…). Before 09-25 this page asked RadarDEX first and only went on-chain when RadarDEX had nothing.
      // Decimals: RadarDEX / snapshot if known, else read from the contract — never a guessed 18 (an 8-dec coin
      // like cirBTC read with 18 is 10^10 off).
      const rdP = fetchRadarTokenDetail(address).catch(() => null);
      // v2: the VPS computes all of the chain reads below ONCE for every visitor (server/token-detail.ts — the same
      // functions), ~30 KB instead of ~450–650 RPC calls / up to 15 MB in this tab. Any failure → the in-tab path below.
      if (v2Enabled) {
        const v = await v2TokenDetail(address).catch(() => null);
        if (!alive) return;
        if (v) {
          // Stay current while the page is open: re-read every 10 s and take any newer copy (the server recomputes a token at
          // most every 10 s, and a stale copy it served triggers that refresh). v1 froze these panels at page-open time.
          let lastAt = v.at;
          const poll = setInterval(() => {
            if (!alive) { clearInterval(poll); return; }
            v2TokenDetail(address).then((f) => {
              if (!alive || f.at <= lastAt) return;
              lastAt = f.at;
              setOcPool(f.ocPool); setOcPools(f.ocPools); setDayStats(f.dayStats); setBurn(f.burn); setTxs(f.txs ?? []);
              if (f.locks) setLocks(f.locks); if (f.holdersOver) setHoldersOver(f.holdersOver); if (f.holderCount) setChainHolders(f.holderCount);
              if (f.holders && f.holders.length) setHolders(f.holders);
              if (f.swaps && f.swaps.length) setSwaps(f.swaps);
              if (f.trades) setTradeSum(f.trades);
              if (f.biggest) setBiggest(f.biggest);
            }).catch(() => {});
          }, 10_000);
          setDec(v.dec); setMeta(v.meta ?? null);
          rdP.then((detail) => { if (alive) setRd(detail); });
          // extended contract details from OUR chain read; arc-scan only if the chain read is missing
          if (v.contract) setD({ symbol: v.contract.symbol || seed?.symbol || '?', name: (v.contract.name || seed?.name || '').trim(),
            decimals: v.contract.decimals ?? v.dec, standard: 'erc20', holders: v.holderCount ?? seed?.holders ?? null,
            supply: v.contract.supply != null ? String(v.contract.supply) : null, transfers24h: v.contract.transfers24h,
            creator: v.contract.creator, size: v.contract.size, lookalike: !!v.lookalike, reservedName: false, reservedCheck: null } as any);
          else setScanFallback((x) => x + 1);
          setOcPool(v.ocPool); setOcPools(v.ocPools); setDayStats(v.dayStats); setBurn(v.burn); setTxs(v.txs ?? []); setLocks(v.locks ?? null); setHoldersOver(v.holdersOver ?? null); setChainHolders(v.holderCount ?? null);
          if (v.holders && v.holders.length) setHolders(v.holders);
          else fetchRadarHolders(address, v.dec, 100).then((h) => { if (alive) { setHolders(h.holders); if (h.holderCount != null) setHolderCount(h.holderCount); } }).catch(() => { if (alive) setHolders([]); });
          if (v.trades) setTradeSum(v.trades);
          if (v.biggest) setBiggest(v.biggest);
          if (v.swaps && v.swaps.length) setSwaps(v.swaps);
          else fetchRadarSwaps(address, v.dec, 50).catch(() => [] as RadarSwap[]).then((r) => { if (alive) setSwaps(r); });
          return;
        }
      }
      fetchTokenTransfers(address, 18, 40).then((t) => { if (alive) setTxs(t); }).catch(() => { if (alive) setTxs([]); });
      const dec = seed?.decimals ?? (await fetchTokenDecimals(address)) ?? (await rdP)?.decimals ?? 18;
      if (!alive) return;
      setDec(dec);
      rdP.then((detail) => { if (alive) setRd(detail); });
      fetchOnchainPoolStats(address, dec).then((s) => { if (alive) setOcPool(s); }).catch(() => {});
      fetchAllOnchainPools(address, dec).then((ps) => { if (alive) setOcPools(ps); }).catch(() => {});
      fetchOnchainDayStats(address, dec).then((s) => {
        if (!alive) return; setDayStats(s);
        fetchOnchainMakers24(address).then((m) => { if (alive && m != null) setDayStats((d) => (d ? { ...d, makers24: m.makers, makersSample: m.sample, makersIsFloor: m.sample < m.total } : d)); }).catch(() => {}); // fills in after
      }).catch(() => {});
      fetchTokenBurn(address, dec).then((b) => { if (alive) setBurn(b); }).catch(() => {});
      // Holders: arc-scan FIRST (its balances match the chain: cirBTC top holder 3,358.29 / 4,820.89 on-chain supply =
      // 69.66%, exactly its share). RadarDEX only when arc-scan has nothing — its shares were garbage (cirBTC top holder
      // "1,433%" on 09-28, from a stale ~232 BTC total). Shares are recomputed from the on-chain supply below anyway.
      fetchTokenHolders(address, 100).catch(() => []).then(async (a) => {
        if (a.length) { if (alive) setHolders(a.map((x) => ({ rank: x.rank, address: x.address, amount: x.balance, percent: x.share, isPool: x.isContract, isDeployer: false }))); return; }
        const h = await fetchRadarHolders(address, dec, 100);
        if (alive) { setHolders(h.holders); if (h.holderCount != null) setHolderCount(h.holderCount); }
      }).catch(() => { if (alive) setHolders([]); });
      // Trades: the pool's own on-chain Swap events first; RadarDEX's indexed swaps only if the chain read is empty.
      fetchPoolTrades(address, dec, 40).catch(() => [] as RadarSwap[]).then(async (oc) => {
        if (oc && oc.length) {
          if (!alive) return;
          // Rows first, maker blank ("…") — the swap's own sender is the ROUTER, and showing it even briefly invites a
          // wrong copy — then the real wallets (tx.origin) fill in.
          setSwaps(oc.map((x) => ({ ...x, trader: '' })));
          resolveMakers(oc.map((x) => ({ ...x }))).then((r) => { if (alive) setSwaps(r); }).catch(() => {});
          return;
        }
        const r = await fetchRadarSwaps(address, dec, 50).catch(() => [] as RadarSwap[]);
        if (alive) setSwaps(r);
      });
    })();
    return () => { alive = false; };
  }, [address, ready]); // eslint-disable-line

  useEffect(() => {
    if (!wallet || dec == null) { setMine(null); return; }
    let alive = true; setMine(null);
    // 10-20: the swap store first — every swap in ALL of the wallet's transactions (exact price + time), not just the newest 160
    // receipts read in this tab; falls back to the in-tab read when the store is unreachable or the wallet is still building.
    const viaStore = v2Enabled ? v2WalletSwaps(wallet, address).then((r) => {
      if (r.building || !Array.isArray(r.swaps)) throw new Error('building');
      const by = new Map<string, WalletTrade>();
      for (const x of r.swaps) {
        const k = x.tx + ':' + x.side, cur = by.get(k);
        if (cur) { cur.qty += x.amount; cur.usd += x.usd; cur.price = cur.qty > 0 ? cur.usd / cur.qty : cur.price; }
        else by.set(k, { ts: x.ts * 1000, side: x.side, qty: x.amount, usd: x.usd, price: x.price, tx: x.tx });
      }
      return [...by.values()].sort((p1, p2) => p2.ts - p1.ts);
    }) : Promise.reject(new Error('v2 off'));
    viaStore.catch(() => fetchWalletTokenTrades(wallet, address, dec)).then((t) => { if (alive) setMine(t); }).catch(() => { if (alive) setMine([]); });
    return () => { alive = false; };
  }, [wallet, address, dec]);

  // 09-30: extended contract details now come from OUR chain read (v2 detail .contract); arc-scan's REST is only the
  // fallback — called from the v2 handler when the chain read is missing, or here when v2 is off.
  const [scanFallback, setScanFallback] = useState(0);
  useEffect(() => {
    let alive = true;
    setD(null); setErr(null);
    if (v2Enabled && !scanFallback) return () => { alive = false; };
    (async () => {
      // This only adds EXTENDED contract details (creator, size, lookalike flags). Price/liq/mcap/holders
      // come from the screener seed and are unaffected if this flaky indexer (arc-scan.org) is down —
      // so we retry quietly and, on failure, show a soft note instead of a scary error.
      for (let i = 0; i < 3; i++) {
        try {
          const r = await fetch(`${REST}/tokens/${address}`, { headers: { accept: 'application/json' } });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const j = await r.json();
          const t = j.token || {};
          if (!alive) return;
          setD({
            symbol: t.symbol || seed?.symbol || '?', name: (t.name || seed?.name || '').trim(),
            decimals: t.decimals ?? 18, standard: t.standard || 'erc20',
            holders: j.holders != null ? Number(j.holders) : (seed?.holders ?? null),
            supply: j.total_supply?.formatted ?? null,
            transfers24h: j.transfers_24h != null ? Number(j.transfers_24h) : null,
            creator: j.contract?.creation?.creator?.address ?? null,
            size: j.contract?.size ?? null,
            lookalike: !!t.unverified_lookalike, reservedName: !!t.shares_reserved_name,
            reservedCheck: t.reserved_name_check ?? null,
          });
          return; // got it
        } catch {
          if (i < 2) await new Promise((res) => setTimeout(res, 500 * (i + 1)));
          else if (alive) setErr('detail-unavailable');
        }
      }
    })();
    return () => { alive = false; };
  }, [address, scanFallback]); // eslint-disable-line

  // Share: a freshly stamped url per click (see tokenShareUrl) so X/Discord/Telegram crawl the card at the LIVE price.
  const [linkCopied, setLinkCopied] = useState(false);
  // Snapshot: fetch the image first and save it only if it IS an image (09-29: a server error made the plain download link
  // save 'report.txt'). Busy / error states on the button.
  const [snap, setSnap] = useState<'idle' | 'busy' | 'err'>('idle');
  const downloadSnapshot = async () => {
    if (snap === 'busy') return;
    setSnap('busy');
    try {
      const r = await fetch(`/api/report?token=${address.toLowerCase()}&download=1&t=${Date.now()}`);
      const ct = r.headers.get('content-type') || '';
      if (!r.ok || !ct.startsWith('image/')) throw new Error(`snapshot ${r.status}`);
      const blob = await r.blob();
      const name = (r.headers.get('content-disposition') || '').match(/filename="([^"]+)"/)?.[1] || `statera-${sym}-snapshot.png`;
      const url = URL.createObjectURL(blob), a = document.createElement('a');
      a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      setSnap('idle');
    } catch { setSnap('err'); setTimeout(() => setSnap('idle'), 4000); }
  };
  const copyLink = () => { navigator.clipboard?.writeText(tokenShareUrl(address)).then(() => { setLinkCopied(true); setTimeout(() => setLinkCopied(false), 1400); }).catch(() => {}); };
  const postToX = () => {
    const chgS = chg != null ? ` (${chg >= 0 ? '+' : ''}${chg.toFixed(1)}% 24h)` : '';
    const text = `$${sym}${px != null ? ` · ${tprice(px)}${chgS}` : ''} on Arc — live chart, pools & trades on StateraArc`;
    window.open(`https://x.com/intent/post?text=${encodeURIComponent(text)}&url=${encodeURIComponent(tokenShareUrl(address))}`, '_blank', 'noopener,noreferrer');
  };
  const copy = () => { navigator.clipboard?.writeText(address).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1200); }).catch(() => {}); };
  const fmtNum = (n: number | null) => (n == null ? '—' : n.toLocaleString());

  const sym = d?.symbol || seed?.symbol || '?';
  const name = d?.name || seed?.name || '';
  // Price/liq/mcap: prefer the screener SEED (RadarDEX — decimals-aware, correct for 8/6-dec tokens
  // like cirBTC/WBTC), then Warp. ⚠️ Warp's API reports price IGNORING token decimals, so an 8-dec
  // token (cirBTC) comes back 10^(18-8)=10^10 too high — never trust warp.price over the seed.
  const supplyNum = d?.supply ? Number(d.supply) : (seed?.totalSupply != null ? Number(seed.totalSupply) : null);
  // Snapshot rows priced from the chain are on-chain values (≤30 min old); indexer-priced rows are not.
  const chainSeed = seed?.priceFrom === 'chain' ? seed : undefined;
  // Price: the pool RIGHT NOW (slot0 / V4 StateView) first. A live read >20x off the snapshot's chain price is a
  // bad read (wrong pool / decimals), not a market move — then the snapshot's on-chain price stands.
  const livePx = ocPool?.price != null && isFinite(ocPool.price) && ocPool.price > 0
    && !(seed?.price && (ocPool.price / seed.price > 20 || seed.price / ocPool.price > 20)) ? ocPool.price : null;
  const px = livePx ?? seed?.price ?? warp?.price ?? null;
  const reserveBase = rd?.reserveBase ?? ocPool?.reserveBase ?? null;
  const reserveQuote = rd?.reserveQuote ?? ocPool?.reserveQuote ?? null;
  const bothSides = reserveQuote != null && reserveBase != null && px != null ? reserveQuote + reserveBase * px : null; // full pool value
  // ⛔ Pick the first POSITIVE value — a near-empty pool made bothSides compute to a spurious 0, and `??`
  // treats 0 as valid, so a real $6M liquidity showed $0. On-chain TVL (ocPool) is verified-accurate.
  const firstPos = (...v: (number | null | undefined)[]) => v.find((x) => x != null && isFinite(x) && x > 0) ?? null;
  // seed.liq is the indexer's aggregate across the token's pools (matches the screener) — prefer it; fall
  // back to on-chain reserves for coins with no seed. (bothSides can be a spurious 0 from a near-empty pool.)
  const liq = firstPos(seed?.liq, bothSides, ocPool?.tvl, rd?.liquidityTotal, warp?.liquidity);
  // (market cap is decided below, once the on-chain supply/burn is known — 10-26)
  // 24h volume: the indexer's on-chain figure summed across ALL the token's pools, then this page's own on-chain scan
  // (primary pool only), then the indexers.
  // 10-26: a row the server measures (liqUsdc set) shows the screener's 24h volume — every counted pool, wash volume
  // already dropped by the hard rules — and never falls through to a one-pool scan that would bring the wash number back.
  const vol = seed?.liqUsdc != null ? (seed.volume24h ?? null)
    : firstPos(chainSeed?.volume24h, dayStats?.volume24h, rd?.volume24, seed?.volume24h, warp?.volume24h);
  const burnedPct = burn?.pct ?? rd?.burnedPct ?? null; // burn %: on-chain null/dead balances first, RadarDEX backup
  const burnedSupply = burn ? (burn.burnt > 0 ? burn.burnt : null) : (rd?.burnedSupply ?? null);
  const chg = dayStats?.change24h ?? chainSeed?.change24h ?? rd?.change24h ?? seed?.change24h ?? null;
  // 5m / 1h / 6h / 24h bar: this page's on-chain swap scan first, RadarDEX only for a window the chain can't answer.
  const chgBar = {
    '5m': dayStats?.change5m ?? rd?.change5m ?? null,
    '1h': dayStats?.change1h ?? chainSeed?.change1h ?? rd?.change1h ?? null,
    '6h': dayStats?.change6h ?? rd?.change6h ?? null,
    '24h': chg,
  };
  // Holder count: on-chain (arc-scan) and Warp agree and are ground truth; RadarDEX's count is stale/
  // partial (it only lists ~50 rows and undercounted ARGUS 12k vs the real 18k), so it goes LAST — else
  // it loaded late and OVERRODE the correct number, making the header flip 18k -> 12k.
  const holdersTotal = chainHolders ?? d?.holders ?? warp?.holders ?? seed?.holders ?? holderCount ?? null;
  // Buy/sell pressure (24h) + top-10 concentration for the DEX-style panels.
  // Buy/sell/txns/makers: RadarDEX first, else count the ACTUAL on-chain trades (so a coin RadarDEX shows
  // 0 for — cirBTC etc. — still reflects its real recent activity instead of a broken all-zero panel).
  // TRUE 24h buy/sell/txn/maker counts come from our own on-chain scan (fetchOnchainDayStats) FIRST — it
  // reads the whole 24h window and its makers = distinct tx.origin (real wallets), not a router. RadarDEX
  // is next, and the last-40-trades sample is the final fallback while the 24h scan is still loading. A
  // legit 0 (e.g. a buy-only/honeypot token with 0 sells) is a real value, so only null falls through.
  // ⛔ Browser tab title follows the token on screen. The server writes the title only on a full page load (api/token.js),
  // so moving to another token inside the app left the OLD token's name + price in the tab (owner 09-25: copied the
  // wrong token because of it). Set it here, live, and whenever the price/24h change updates.
  useEffect(() => {
    const chgS = chg != null && isFinite(chg) && Math.abs(chg) < 1e5 ? ` (${chg >= 0 ? '+' : ''}${chg.toFixed(1)}% 24h)` : '';
    document.title = `$${sym}${px != null ? ` · ${tprice(px)}${chgS}` : ''} — StateraArc`;
  }, [sym, px, chg]);

  const pickNum = (...v: (number | null | undefined)[]) => { const f = v.find((x) => x != null && isFinite(x as number)); return f == null ? null : (f as number); };
  const ocBuys = swaps ? swaps.filter((s) => s.side === 'buy').length : null;
  const ocSells = swaps ? swaps.filter((s) => s.side === 'sell').length : null;
  const buys = pickNum(dayStats?.buys24, rd?.buys24, ocBuys);
  const sells = pickNum(dayStats?.sells24, rd?.sells24, ocSells);
  const buyPct = buys != null && sells != null && buys + sells > 0 ? (buys / (buys + sells)) * 100 : null;
  const txnsF = pickNum(dayStats?.txns24, rd?.txns24, swaps && swaps.length ? swaps.length : null);
  const makersF = pickNum(dayStats?.makers24, rd?.traders24, swaps && swaps.length ? new Set(swaps.map((s) => s.trader)).size : null);
  // Clamp each holder % to [0,100] and cap the top-10 sum at 100 — a bad share (arc-scan) made it read 235%.
  // Holder % = balance / ON-CHAIN totalSupply (burn.supply) whenever we have it — never a source's own percent. A share
  // that is still impossible (> 100%, or the top 10 summing past 100%) means the list is bad: blank it ("—"), never clamp
  // it to 100 (the clamp hid RadarDEX's 1,433% as a believable "100%").
  const holderPct = (h: RadarHolder): number | null => { const sup = burn?.supply; const p = sup && sup > 0 && h.amount != null && isFinite(h.amount) ? (h.amount / sup) * 100 : h.percent; return p != null && isFinite(p) && p >= 0 && p <= 100.5 ? Math.min(100, p) : null; };
  const top10 = useMemo(() => {
    if (!holders || !holders.length) return null;
    const pct = (h: RadarHolder) => (burn?.supply && burn.supply > 0 && h.amount != null && isFinite(h.amount) ? (h.amount / burn.supply) * 100 : h.percent);
    const top = holders.slice(0, 10).map(pct);
    if (top.some((p) => p == null || !isFinite(p) || p < 0 || p > 100.5)) return null;
    const sum = top.reduce<number>((s, p) => s + (p ?? 0), 0);
    return sum <= 100.5 ? Math.min(100, sum) : null;
  }, [holders, burn]);

  // ── Pools for this token + TRUE aggregate liquidity ──────────────────────────────────────────────
  // Only pools with real depth (≥ $100, the indexer's discovery floor) count — a dust pool ($4.71) is
  // noise: it must not show as a "pool", pad the count, or dilute the total. The header/TVL then show the
  // SUM across the token's real pools (the main V3 pair AND its V4 pair), so liquidity is the TRUE total
  // locked, not just the one biggest pool — that single-pool number mislead people (ARGUS read $744K of a
  // real $1.10M). The Pools card underneath breaks that total down per pair.
  const QUOTE_SYM: Record<string, string> = {
    '0x3600000000000000000000000000000000000000': 'USDC',
    '0x384c60f98ecd4c26345499345c03d677e40f115e': 'WARP',
  };
  const quoteSym = (a?: string) => { const k = (a || '').toLowerCase(); return QUOTE_SYM[k] || (k.length >= 10 ? `${k.slice(0, 6)}…` : 'USDC'); };
  const MIN_POOL_LIQ = 100;
  // Pools: every USDC pool read on-chain (V3 fee tiers, V2, the real V4 pool) with its live depth + price. RadarDEX's
  // list only ADDS pools the chain scan doesn't cover (non-USDC pairs such as TOKEN/WARP) — it never replaces one.
  const ocList = (ocPools ?? []).map((p) => ({ pool: p.pool, version: p.version, dex: null as string | null, feeTier: p.feeTier, quote: '0x3600000000000000000000000000000000000000', liquidityUsdc: p.liquidityUsdc, swaps: null as number | null, price: p.price }));
  const ocSet = new Set(ocList.map((p) => p.pool.toLowerCase()));
  const rdExtra = (rd?.pools ?? []).filter((p) => !ocSet.has(p.pool.toLowerCase()) && p.quote !== '0x3600000000000000000000000000000000000000')
    .map((p) => ({ pool: p.pool, version: p.version, dex: p.dex, feeTier: p.feeTier, quote: p.quote, liquidityUsdc: p.liquidityUsdc, swaps: p.swaps, price: null as number | null }));
  // Until the on-chain scan answers, show RadarDEX's list rather than nothing.
  const allPoolsRaw = ocPools == null ? (rd?.pools ?? []).map((p) => ({ pool: p.pool, version: p.version, dex: p.dex, feeTier: p.feeTier, quote: p.quote, liquidityUsdc: p.liquidityUsdc, swaps: p.swaps, price: null as number | null })) : [...ocList, ...rdExtra];
  const allPools = allPoolsRaw.filter((p) => (p.liquidityUsdc ?? 0) >= MIN_POOL_LIQ);
  // True aggregate = sum of the real pools; fall back to RadarDEX's own total only when we have no per-pool data.
  const poolsTotalLiq = allPools.length ? allPools.reduce((s, p) => s + (p.liquidityUsdc ?? 0), 0) : (rd?.liquidityTotal ?? null);

  // ── Liquidity depth + pool age + FDV (RadarDEX first, then on-chain reserves, then seed) ─────────
  // TVL = the TRUE total locked across the token's real pools (main pair + any V4/secondary), not one pool.
  // Take whichever aggregate found more depth — the per-pool on-chain SUM or the seed/indexer figure — but
  // never add them (that would double count). This is why ARGUS reads its full ~$1.10M, not the $744K main pool.
  // 10-26: a row the server measures from REAL pool reserves (liqUsdc set) shows exactly the screener's figure; only rows
  // without it keep the old max(pool sum, row) so a thin snapshot number can't hide a pool this page found.
  const tvl = seed?.liqUsdc != null && seed.liq != null && seed.liq > 0 ? seed.liq
    : poolsTotalLiq != null && liq != null ? Math.max(poolsTotalLiq, liq) : firstPos(poolsTotalLiq, liq);
  // Total supply: prefer the ON-CHAIN totalSupply() (ground truth — RadarDEX had cirBTC at 233 vs the real
  // 551, making FDV disagree with mcap). Circulating = minted − burnt.
  const mintedSupply = burn?.supply ?? rd?.totalSupply ?? supplyNum ?? null;
  const circSupply = mintedSupply != null ? Math.max(0, mintedSupply - (burnedSupply ?? 0)) : (rd?.circulating ?? null);
  const fdv = (px != null && mintedSupply) ? px * mintedSupply : (rd?.fdv ?? null);
  // 10-26 ONE market cap: the server's definition (price × (supply − burned)) at THIS page's price, so mcap, FDV and the
  // price above always agree (it showed the screener row's older mcap next to a live price; FDV could read below mcap).
  // Before the on-chain supply lands: the row's mcap moved to this price; then the indexers.
  const seedMc = seed?.mcap != null && seed.mcap > 0 && seed.price && px != null ? seed.mcap * (px / seed.price) : seed?.mcap ?? null;
  const mc = firstPos(px != null && burn?.supply && circSupply != null ? px * circSupply : null, seedMc, warp?.mcap, px != null && supplyNum ? px * supplyNum : null);
  const valuation = mc ?? fdv ?? null;
  const depthRaw = tvl != null && valuation ? (tvl / valuation) * 100 : null; // pool depth as % of valuation
  const depthPct = depthRaw != null && isFinite(depthRaw) && depthRaw <= 1000 ? depthRaw : null; // display hard rule
  const agoStr = (sec: number) => {
    const s = Math.max(0, Math.floor(Date.now() / 1000) - sec);
    if (s < 60) return `${s}s`; if (s < 3600) return `${Math.floor(s / 60)}m`;
    if (s < 86400) return `${Math.floor(s / 3600)}h`; return `${Math.floor(s / 86400)}d`;
  };
  // Pool age = the OLDEST of what we know: the indexer's creation block can be a newer side pool (cirBTC's V4 pool is
  // 3d old, its main V3 pool 129d), so the older date is the one that describes the market.
  const ageSecs = (() => { const a = seed?.createdAt ? Math.max(0, (Date.now() - seed.createdAt) / 1000) : null; const b = rd?.ageSec ?? null; return a == null ? b : b == null ? a : Math.max(a, b); })();
  const ageStr = ageSecs != null ? (ageSecs >= 86400 ? `${Math.floor(ageSecs / 86400)}d` : ageSecs >= 3600 ? `${Math.floor(ageSecs / 3600)}h` : `${Math.floor(ageSecs / 60)}m`) : null;
  // Liquidity & Pool cells — only the ones we actually have (so the panel fills even without RadarDEX).
  const liqCells = ([
    tvl != null ? { v: usd(tvl), l: 'TVL' } : null,
    depthPct != null ? { v: depthPct.toFixed(1) + '%', l: 'Depth / val' } : null,
    fdv != null ? { v: usd(fdv), l: 'FDV' } : null,
    mc != null ? { v: usd(mc), l: 'Mkt Cap' } : null,
    ageStr ? { v: ageStr, l: 'Pool age' } : null,
    rd?.poolSwaps != null ? { v: compact(rd.poolSwaps), l: 'Swaps' } : null,
  ].filter(Boolean)) as { v: string; l: string }[];

  // ── Pool health: a transparent 0–100 score from on-chain signals (NOT a safety guarantee) ────────
  // Mirrors a DEX screener's health read. Each signal is a real, verifiable measurement; weights sum to 100.
  const sig = {
    depth: depthPct == null ? null : Math.max(0, Math.min(100, Math.round((Math.min(depthPct, 10) / 10) * 100))),          // ≥10% of valuation in pool = full marks
    dist: top10 == null ? null : Math.max(0, Math.min(100, Math.round(100 - Math.max(0, top10 - 20) * (100 / 60)))),        // ≤20% top-10 = full; 80%+ = 0
    // unique wallets per trade, both counted over the SAME tx sample (the maker lookup samples the latest 140 txs)
    quality: dayStats?.makers24 != null && dayStats.makersSample ? Math.round(Math.min(100, (dayStats.makers24 / dayStats.makersSample) * 100))
      : (makersF == null || !txnsF ? null : Math.round(Math.min(100, (makersF / txnsF) * 100))),
    age: ageSecs == null ? null : Math.round(Math.min(100, (ageSecs / (30 * 86400)) * 100)),                                 // 30d+ = full marks
    vol: chg == null ? null : Math.round(Math.max(0, 100 - Math.min(100, Math.abs(chg)))),                                   // calmer 24h = healthier
  };
  const HW = { depth: 35, dist: 20, quality: 20, age: 15, vol: 10 };
  const healthParts = (Object.keys(HW) as (keyof typeof HW)[]).map((k) => ({ k, v: sig[k], w: HW[k] })).filter((p) => p.v != null) as { k: keyof typeof HW; v: number; w: number }[];
  const healthScore = healthParts.length ? Math.round(healthParts.reduce((s, p) => s + p.v * p.w, 0) / healthParts.reduce((s, p) => s + p.w, 0)) : null;
  const redFlags: string[] = [];
  if (depthPct != null && depthPct < 3) redFlags.push('Pool depth under 3% of valuation');
  if (top10 != null && top10 > 80) redFlags.push(`Top 10 wallets hold ${top10.toFixed(0)}%`);
  // (mintable is shown once, in the Supply card — don't duplicate it here as a red flag)
  const healthLabel = healthScore == null ? '' : healthScore >= 70 ? 'Healthy' : healthScore >= 40 ? 'Caution' : 'High risk';
  const healthClass = healthScore == null ? '' : healthScore >= 70 ? 'good' : healthScore >= 40 ? 'mid' : 'bad';
  const SIG_LABEL: Record<keyof typeof HW, string> = { depth: 'Liquidity Depth', dist: 'Holder Distribution', quality: 'Trading Quality', age: 'Pool Age', vol: 'Stability' };

  const socials = [
    { k: 'Website', u: rd?.website || meta?.website }, { k: 'Twitter', u: rd?.twitter || meta?.twitter },
    { k: 'Telegram', u: rd?.telegram || meta?.telegram }, { k: 'Discord', u: rd?.discord || meta?.discord },
  ].filter((s) => s.u) as { k: string; u: string }[];
  const chgClass = (v: number | null) => (v == null ? '' : v >= 0 ? 'up' : 'down');
  const chgTxt = (v: number | null) => (v == null || !isFinite(v) || Math.abs(v) > 1e5 ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(v <= -100 || v >= 100 ? 0 : 1)}%`); // display hard rule
  // Classify a raw transfer as a buy/sell using the token's main pool (tokens FROM pool = buy, TO pool = sell).
  const pool = ocPool?.pool ?? rd?.bestPool ?? null;
  const txKind = (t: TokenTransfer): 'buy' | 'sell' | 'xfer' =>
    !pool ? 'xfer' : t.from.toLowerCase() === pool ? 'buy' : t.to.toLowerCase() === pool ? 'sell' : 'xfer';
  const txMaker = (t: TokenTransfer) => (txKind(t) === 'buy' ? t.to : t.from);

  // ── Trades table rows. With the server's day list: page 1 of "All" is the detail's newest 100 (live, re-read every 10 s);
  // any other page or the Buys/Sells filter is fetched from /trades. Without it (v1 path): pages over the rows in this tab.
  const TX_PER = 100;
  const serverPaged = v2Enabled && !!tradeSum && tradeSum.total > 0;
  const txKey = `${address}:${txPage}:${txFilter}`;
  const txTotal = serverPaged ? (txFilter === 'all' ? tradeSum!.total : txFilter === 'buy' ? tradeSum!.buys : tradeSum!.sells)
    : (swaps || []).filter((s2) => txFilter === 'all' || s2.side === txFilter).length;
  const txPages = Math.max(1, Math.ceil(txTotal / TX_PER));
  const txRows: RadarSwap[] | null = !swaps ? null
    : !serverPaged ? swaps.filter((s2) => txFilter === 'all' || s2.side === txFilter).slice(txPage * TX_PER, (txPage + 1) * TX_PER)
    : txPage === 0 && txFilter === 'all' ? swaps
    : pageRows && pageRows.key === txKey ? pageRows.d.rows : null;
  useEffect(() => {
    if (!serverPaged || (txPage === 0 && txFilter === 'all')) return;
    let alive = true;
    v2Trades(address, txPage, txFilter).then((d) => { if (alive) setPageRows({ key: txKey, d }); }).catch(() => { if (alive) setPageRows({ key: txKey, d: { page: txPage, pages: 1, total: 0, per: TX_PER, since: null, rows: [] } }); });
    return () => { alive = false; };
  }, [txKey, serverPaged]); // eslint-disable-line

  // Arc names for every wallet on this page — traders, transfer makers and top holders. One batched
  // lookup for all of them; only forward-confirmed .arc/.circle names come back, everything else
  // keeps rendering as a hex address. Capped so a huge holder list can't fan out into a big call.
  const nameAddrs = useMemo(() => {
    const set = new Set<string>();
    for (const s2 of (txRows || swaps || []).slice(0, 100)) if (s2.trader) set.add(s2.trader.toLowerCase());
    if (biggest) for (const w of Object.values(biggest)) for (const s2 of [...w.buys, ...w.sells]) if (s2.trader) set.add(s2.trader.toLowerCase());
    for (const t of (txs || []).slice(0, 60)) { const m = txMaker(t); if (m) set.add(m.toLowerCase()); }
    for (const h of (holders || []).slice(0, 30)) if (h.address) set.add(h.address.toLowerCase());
    return [...set].slice(0, 120);
  }, [swaps, txRows, biggest, txs, holders]); // eslint-disable-line
  const names = useNames(nameAddrs);
  // The chart pulls Warp candles (same wrong scale as warp.price for non-18-dec tokens). Rescale them
  // to the correct price using the ratio of the trusted seed price to Warp's price (=1 when they agree).
  const chartScale = (warp?.price != null && warp.price > 0 && seed?.price != null && seed.price > 0)
    ? seed.price / warp.price : 1;

  // 10-21 owner: "make sure everything loads instantly on all the token pages" — a token we already list (seed: price, mcap,
  // liquidity, volume from the board) paints AT ONCE; the chain panels fill in as they land. Only an unlisted token waits (≤ 2.5 s).
  const pageLoaded = loadTimedOut || seed != null || dayStats != null || ocPool != null || (swaps != null && swaps.length > 0);
  return (
    <div className="wrap"><section className="section tdx-host">
      <button className="back" onClick={onBack}><IconArrowLeft className="i" /> Back to board</button>

      {!pageLoaded && (
        <div className="tload" role="status" aria-live="polite">
          <img className="tload-s" src="/statera-mark-256.webp" alt="" />
          <div className="tload-t">Loading {sym !== '?' ? `$${sym}` : 'token'}<span className="tload-dots"><i>.</i><i>.</i><i>.</i></span></div>
          <div className="tload-sub">reading it live from Arc</div>
        </div>
      )}
      {/* DASHBOARD (09-28 redesign): chart + trades on the left, every metric in one sticky column on the right */}
      <div className={`tdx ${pageLoaded ? 'tdx-in' : 'tdx-pending'}`}>
        <div className="tdx-main">
          {/* HERO (09-28 v2, owner: "the banner is kinda ugly… the huge trade button is too much"): the token's own logo, blurred,
              tints the strip; identity left, price + changes right, a compact Trade button. */}
          {/* 09-30 owner: a token using the Statera name that is not ours gets an unmissable warning */}
          {isStateraImpersonator({ address, name: name || seed?.name, symbol: sym }) && (
            <div className="fake-banner" role="alert">
              <b>FAKE — not associated with Statera.</b>
              <span>This token uses the Statera name but was not created by us. {stateraHasToken() ? 'The only official Statera token is listed on our $STR page.' : 'Statera has not launched a token yet — any token calling itself Statera is not ours.'} Do not buy it thinking it is Statera.</span>
            </div>
          )}
          {/* 10-29 owner: an abandoned project gets an unmissable warning (rules.ts ABANDONED) */}
          {ABANDONED[address.toLowerCase()] && (
            <div className="fake-banner" role="alert">
              <b>{ABANDONED[address.toLowerCase()].title}</b>
              {ABANDONED[address.toLowerCase()].facts.map((f) => <span key={f}>{f}</span>)}
            </div>
          )}
          {/* 11-01 owner: an official token with no pool yet says how to get it */}
          {NO_POOL_YET[address.toLowerCase()] && (
            <div className="nopool-banner">
              <b>{NO_POOL_YET[address.toLowerCase()].title}</b>
              <span>{NO_POOL_YET[address.toLowerCase()].text}</span>
              <a href={NO_POOL_YET[address.toLowerCase()].link.url} target="_blank" rel="noreferrer">{NO_POOL_YET[address.toLowerCase()].link.label} ↗</a>
            </div>
          )}
          {/* 10-21: on-chain red flags (server/statera-api.ts redFlags) — what the data shows, stated plainly */}
          {seed?.risk && (
            <div className={`risk-banner ${seed.risk.level}`} role="alert">
              <b>{seed.risk.level === 'high' ? 'Red flags — this looks like a pump and dump' : 'Caution'}</b>
              <ul>{seed.risk.flags.map((f) => <li key={f}>{f}</li>)}</ul>
              <span>Read from the chain by Statera. Not proof of a scam — check before you buy.</span>
            </div>
          )}
          <div className="tx-hero">
            {(() => { const u = warp?.image ?? seed?.iconUrl ?? null; return u ? <div className="tx-hero-tint" style={{ backgroundImage: `url("${u}")` }} /> : null; })()}
            <div className="tx-hero-id">
              <div className="tx-logo"><TokenLogo symbol={sym} seed={address} url={warp?.image ?? seed?.iconUrl ?? null} /></div>
              <div className="tx-names">
                <div className="tx-name"><span className="tx-name-text" title={name || sym}>{name || sym}</span>
                  {d?.lookalike && <span className="wl-note">Lookalike</span>}
                  {d?.reservedName && <span className="wl-note">Reserved-name</span>}
                </div>
                {/* 09-29 (owner): facts read as TEXT, not pill buttons; only the things you can click are buttons */}
                <div className="tx-meta">
                  <span className="tx-sym">${sym}</span>
                  {/* the standard only when it's NOT a plain ERC-20 (it always was — it only pushed "Hooked pool" onto a 2nd line) */}
                  {d?.standard && !/^erc-?20$/i.test(d.standard) && <span>{d.standard.toUpperCase().replace(/^ERC(\d)/, 'ERC-$1')}</span>}
                  {seed?.source && <span>{VENUE_NAME[seed.source] || seed.source}</span>}
                  {seed?.hooked && <span className="tx-warn" title="This token trades on a Uniswap V4 pool with a hook, which can charge a swap tax (buy/sell fee).">Hooked pool</span>}
                </div>
              </div>
            </div>
            <div className="tx-hero-px">
              <div className="tx-price">{px != null ? tprice(px) : '—'}</div>
              <div className="tx-chg-row">
                {(Object.entries(chgBar) as [string, number | null][]).map(([l, v]) => (
                  <span key={l} className={`tx-chg ${chgClass(v)}`}><i>{l}</i>{chgTxt(v)}</span>
                ))}
              </div>
              {onTrade && !NO_POOL_YET[address.toLowerCase()] && <button className="tx-trade" onClick={() => onTrade({ address, symbol: sym, name, price: px })}>Trade <IconArrowRight className="arw" /></button>}
            </div>
            <div className="tx-actions">
                  <button className="tx-addr" onClick={copy} title="Copy the contract address">{address.slice(0, 6)}…{address.slice(-4)} {copied ? <IconCheck className="i" /> : <IconCopy className="i" />}</button>
                  <button className="tx-act" onClick={copyLink} title="Copy a share link (live-price card on X, Telegram, Discord)">{linkCopied ? <IconCheck className="i" /> : <IconLink className="i" />}{linkCopied ? 'Copied' : 'Share link'}</button>
                  <button className="tx-act" onClick={postToX} title="Post this token on X with its live card"><IconX className="i" />Post</button>
                  {/* The whole token page as one image, stamped with the date + time it was taken (api/report.js ?token=). */}
                  <button className={`tx-act snap${snap === 'err' ? ' err' : ''}`} onClick={downloadSnapshot} disabled={snap === 'busy'}
                    title="Download a snapshot image of this token page (date + time stamped)">
                    <IconCamera className="i" />{snap === 'busy' ? 'Preparing…' : snap === 'err' ? 'Try again' : 'Snapshot'}
                  </button>
                </div>
          </div>

          {err && !d && <div className="side-note">Some extended contract details (creator, size) are temporarily unavailable — the price and market data below are unaffected.</div>}

          {/* one connected stat bar (price + changes now live in the hero) */}
          <div className="tx-stats">
            <div title="Price × supply after burned tokens are removed"><span>Market cap</span><b>{mc != null ? usd(mc) : '—'}</b></div>
            <div title="Both sides of every pool (USDC + tokens at the current price). The USDC figure is the real cash in the pools — the most anyone selling could take out."><span>Liquidity</span><b>{tvl != null ? usd(tvl) : '—'}</b>{seed?.liqUsdc != null && <small className="tx-liq-usdc">{usd(seed.liqUsdc)} USDC</small>}</div>
            <div><span>Volume 24h</span><b>{vol != null ? usd(vol) : '—'}</b></div>
            {/* 09-29 (GLITCH dev): arc-scan counts every dust wallet — lead with holders worth over $0.10, keep the total */}
            {holdersOver && holdersOver.over > 0
              ? <div title={holdersTip(holdersOver, holdersTotal)}><span>Holders $0.10+</span><b>{fmtNum(holdersOver.over)}{holdersOver.capped ? '+' : ''}</b></div>
              : <div><span>Holders</span><b>{fmtNum(holdersTotal)}</b></div>}
            <div title="Price × full supply, including burned tokens"><span>FDV</span><b>{fdv != null ? usd(fdv) : '—'}</b></div>
          </div>

          <div style={{ marginTop: 12 }}>
            {/* 11-03: USDC is the dollar every Arc pool is priced in — always $1, so no chart (its one "pool", native vs ERC-20 USDC, drew a fake price) */}
            {address.toLowerCase() === NATIVE_USDC_ADDR.toLowerCase() ? <div className="nopool-banner"><b>USDC is always $1</b><span>USDC is the dollar every pool on Arc is priced in, so it has no price chart. Its volume is all USDC traded through Arc's pools in the last 24h.</span></div>
            : dec != null && <PriceChart address={address} symbol={sym} decimals={dec} priceScale={chartScale} change24h={chg} trades={mine} supply={mc != null && px != null && px > 0 ? mc / px : null} makerTrades={makerTrades} maker={makerSel} onClearMaker={() => setMakerSel(null)} />}
          </div>


          {/* Compact tabbed section — Transactions / Holders (scrolls inside itself, not the page) */}
          <div className="panel td-tabpanel" style={{ marginTop: 12 }}>
            <div className="td-tabs">
              <button className={tab === 'txns' ? 'on' : ''} onClick={() => setTab('txns')}>Transactions</button>
              {storeTx && <button className={tab === 'traders' ? 'on' : ''} onClick={() => setTab('traders')}>Top traders</button>}
              <button className={tab === 'holders' ? 'on' : ''} onClick={() => setTab('holders')}>Holders{holdersTotal != null ? ` · ${fmtNum(holdersTotal)}` : ''}</button>
              <button className={tab === 'mine' ? 'on' : ''} onClick={() => setTab('mine')}>My trades{mine && mine.length ? ` · ${mine.length}` : ''}</button>
            </div>

            {tab === 'txns' && storeTx && <LiveTrades address={address} sym={sym} maker={makerSel} onMaker={pickMaker} onUnavailable={() => setStoreTx(false)} />}
            {tab === 'traders' && storeTx && <TopTraders address={address} sym={sym} onMaker={pickMaker} />}
            {tab === 'txns' && !storeTx && (
              <div className="td-tabbody">
                {swaps && swaps.length ? (() => {
                  const rows = txRows ?? [];
                  const cnt = (f: 'all' | 'buy' | 'sell') => serverPaged ? (f === 'all' ? tradeSum!.total : f === 'buy' ? tradeSum!.buys : tradeSum!.sells) : swaps.filter((s2) => f === 'all' || s2.side === f).length;
                  const since = serverPaged ? tradeSum!.since : swaps[swaps.length - 1]?.time ?? null;
                  const go = (p: number) => setTxPage(Math.min(txPages - 1, Math.max(0, p)));
                  // page buttons: first, last, and two either side of the current one
                  const nums = [...new Set([0, txPage - 2, txPage - 1, txPage, txPage + 1, txPage + 2, txPages - 1])].filter((p) => p >= 0 && p < txPages).sort((a2, b2) => a2 - b2);
                  const pager = txPages > 1 ? (
                    <div className="txpg">
                      <button disabled={txPage === 0} onClick={() => go(txPage - 1)}>Prev</button>
                      {nums.map((p, k) => (<span key={p} className="txpg-n">{k > 0 && p - nums[k - 1] > 1 ? <em>…</em> : null}<button className={p === txPage ? 'on' : ''} onClick={() => go(p)}>{p + 1}</button></span>))}
                      <button disabled={txPage >= txPages - 1} onClick={() => go(txPage + 1)}>Next</button>
                    </div>) : null;
                  return (<>
                    <div className="txf">
                      {(['all', 'buy', 'sell'] as const).map((f) => (
                        <button key={f} className={txFilter === f ? 'on' : ''} onClick={() => { setTxFilter(f); setTxPage(0); }}>{f === 'all' ? 'All' : f === 'buy' ? 'Buys' : 'Sells'} · {fmtNum(cnt(f))}</button>
                      ))}
                    </div>
                    <div className="txpg-info">{fmtNum(txTotal)} {txFilter === 'all' ? 'trades' : txFilter === 'buy' ? 'buys' : 'sells'}{since ? ` since ${new Date(since * 1000).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}` : ''}{txTotal ? ` · showing ${fmtNum(txPage * TX_PER + 1)}–${fmtNum(Math.min(txTotal, (txPage + 1) * TX_PER))}` : ''}</div>
                    {pager}
                    <div className="tr-table">
                      <div className="tr-row tr-head"><span>Age</span><span>Type</span><span className="num">USD</span><span className="num">{sym}</span><span className="num">Price</span><span>Maker</span><span className="num tx">Tx</span></div>
                      {rows.map((s, i) => (
                        <div className="tr-row" key={s.tx + i}>
                          <span className="tr-age">{s.time ? agoStr(s.time) : '—'}</span>
                          <span className={`tr-side ${s.side}`}>{s.side === 'buy' ? 'Buy' : 'Sell'}</span>
                          <span className={`num mono tr-usd ${s.side}`}>{s.usd != null ? usd(s.usd) : '—'}</span>
                          <span className="num mono">{compact(s.amount)}</span>
                          <span className="num mono tr-px">{s.price != null ? tprice(s.price) : '—'}</span>
                          {s.trader ? <a className="tr-mk mono" href={`https://explorer.arc.io/address/${s.trader}`} target="_blank" rel="noreferrer" title={s.trader}>{displayName(s.trader, names, (a) => a.slice(0, 6) + '…' + a.slice(-4))}</a> : <span className="tr-mk mono">…</span>}
                          <a className="tr-tx num tx" href={`https://explorer.arc.io/tx/${s.tx}`} target="_blank" rel="noreferrer"><IconExternal className="i" /></a>
                        </div>
                      ))}
                      {txRows == null ? <div className="side-note">Loading page {txPage + 1}…</div> : null}
                    </div>
                    {pager}
                    {v2Enabled && (txPage >= txPages - 1) && (() => {
                      const oldest = olderTx.rows.length ? olderTx.rows[olderTx.rows.length - 1].time : (since ? since * 1000 : (rows.length ? rows[rows.length - 1].time : Date.now()));
                      const more = () => {
                        setOlderTx((o) => ({ ...o, busy: true, err: false }));
                        v2History(address, { before: Math.floor(oldest / 1000), limit: 100, side: txFilter === 'all' ? undefined : txFilter })
                          .then((r) => setOlderTx((o) => ({ rows: [...o.rows, ...r.trades], more: r.hasMore, busy: false })))
                          .catch(() => setOlderTx((o) => ({ ...o, busy: false, err: true })));
                      };
                      return (<>
                        {olderTx.rows.length > 0 && (
                          <div className="tr-table tr-older">
                            <div className="tr-older-h">Older trades · full on-chain history</div>
                            {olderTx.rows.map((s2, i) => (
                              <div className="tr-row" key={s2.tx + s2.logIndex + i}>
                                <span className="tr-age" title={new Date(s2.time).toLocaleString()}>{new Date(s2.time).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                                <span className={`tr-side ${s2.side}`}>{s2.side === 'buy' ? 'Buy' : 'Sell'}</span>
                                <span className={`num mono tr-usd ${s2.side}`}>{usd(s2.usd)}</span>
                                <span className="num mono">{compact(s2.amount)}</span>
                                <span className="num mono tr-px">{tprice(s2.price)}</span>
                                <span className="tr-mk mono" title="pool">{s2.venue || ''}</span>
                                <a className="tr-tx num tx" href={`https://explorer.arc.io/tx/${s2.tx}`} target="_blank" rel="noreferrer"><IconExternal className="i" /></a>
                              </div>
                            ))}
                          </div>
                        )}
                        {olderTx.more && <div className="tr-more"><button className="btn ghost" disabled={olderTx.busy} onClick={more}>{olderTx.busy ? 'Loading…' : olderTx.err ? 'Retry — load older trades' : olderTx.rows.length ? 'Load more' : 'Load older trades'}</button></div>}
                        {!olderTx.more && olderTx.rows.length > 0 && <div className="side-note">That's the first trade on record.</div>}
                      </>);
                    })()}
                  </>);
                })()
                  : swaps == null && txs == null ? <div className="side-note">Loading transactions…</div>
                  // Fallback: no indexed swaps for this pool yet — show raw on-chain transfers instead.
                  : txs && txs.length ? <div className="txn-table">
                      <div className="txn-row txn-head"><span>Type</span><span className="num">Amount</span><span>Maker</span><span className="num tx">Tx</span></div>
                      {txs.map((t, i) => { const k = txKind(t); const mk = txMaker(t); return (
                        <div className="txn-row" key={t.tx + i}>
                          <span className={`txn-type ${k}`}>{k === 'buy' ? 'Buy' : k === 'sell' ? 'Sell' : 'Transfer'}</span>
                          <span className="num mono">{compact(t.amount)} <span className="txn-sym">{sym}</span></span>
                          <a className="txn-mk mono" href={`https://explorer.arc.io/address/${mk}`} target="_blank" rel="noreferrer" title={mk}>{displayName(mk, names, (a) => a.slice(0, 6) + '…' + a.slice(-4))}</a>
                          <a className="txn-tx num tx" href={`https://explorer.arc.io/tx/${t.tx}`} target="_blank" rel="noreferrer"><IconExternal className="i" /></a>
                        </div> ); })}
                    </div>
                  : <div className="side-note">No recent trades found on-chain.</div>}
              </div>
            )}

    {tab === 'mine' && (
      <div className="td-tabbody">
        {!wallet ? (
          <div className="mine-cta"><div><b>See your own trades on this token</b><span>Connect your wallet — your buys and sells are listed here and marked on the chart (B / S). Read-only: nothing is signed.</span></div>
            {onConnect && <button className="btn solid" onClick={onConnect}>Connect wallet</button>}</div>
        ) : mine == null ? <div className="side-note">Reading your transactions…</div>
          : !mine.length ? <div className="side-note">No buys or sells of {sym} found in this wallet's recent transactions.</div>
          : (() => {
              const b = mine.filter((t) => t.side === 'buy'), sl = mine.filter((t) => t.side === 'sell');
              const cost = b.reduce((x, t) => x + t.usd, 0), qb = b.reduce((x, t) => x + t.qty, 0), got = sl.reduce((x, t) => x + t.usd, 0), qs = sl.reduce((x, t) => x + t.qty, 0);
              const avg = qb > 0 ? cost / qb : null, held = Math.max(0, qb - qs), open = avg != null && px != null ? held * (px - avg) : null, realized = avg != null ? got - avg * qs : null;
              return (<>
                <div className="mine-sum">
                  <div><span>Bought</span><b>{usd(cost)}</b><small>{compact(qb)} {sym}</small></div>
                  <div><span>Sold</span><b>{usd(got)}</b><small>{compact(qs)} {sym}</small></div>
                  <div><span>Avg buy</span><b>{avg != null ? tprice(avg) : '—'}</b><small>now {px != null ? tprice(px) : '—'}</small></div>
                  <div><span>Profit / loss</span><b className={(realized ?? 0) + (open ?? 0) >= 0 ? 'up' : 'down'}>{realized == null ? '—' : `${(realized + (open ?? 0)) >= 0 ? '+' : '−'}${usd(Math.abs(realized + (open ?? 0)))}`}</b><small>{usd(Math.abs(realized ?? 0))} {(realized ?? 0) >= 0 ? 'made' : 'lost'} on sells · {open == null ? '—' : `${open >= 0 ? '+' : '−'}${usd(Math.abs(open))}`} on what you hold</small></div>
                </div>
                <div className="tr-table">
                  <div className="tr-row tr-mine tr-head"><span>When</span><span>Type</span><span className="num">USD</span><span className="num">{sym}</span><span className="num">Price</span><span /><span className="num">Tx</span></div>
                  {mine.map((t) => (
                    <div className="tr-row tr-mine" key={t.tx}>
                      <span className="tr-age">{new Date(t.ts).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                      <span className={`tr-side ${t.side}`}>{t.side === 'buy' ? 'Buy' : 'Sell'}</span>
                      <span className={`num mono tr-usd ${t.side}`}>{usd(t.usd)}</span>
                      <span className="num mono">{compact(t.qty)}</span>
                      <span className="num mono tr-px">{tprice(t.price)}</span>
                      <span />
                      <a className="tr-tx num tx" href={`https://explorer.arc.io/tx/${t.tx}`} target="_blank" rel="noreferrer"><IconExternal className="i" /></a>
                    </div>
                  ))}
                </div>
              </>);
            })()}
      </div>
    )}

            {tab === 'holders' && (
              <div className="td-tabbody">
                {/* 09-30 (owner): how many of the top holders are real wallets vs pools / contracts / lockers / burned */}
                {holders && holders.length > 0 && holders.some((h) => h.kind !== undefined) && (() => {
                  const n = (k: string | null) => holders.filter((h) => (h.kind ?? null) === k).length;
                  const parts: [number, string, string][] = [[n(null), 'wallets', 'w'], [n('v4') + n('pool'), 'pools', 'pool'], [n('contract'), 'contracts', 'ctr'], [n('locker'), 'locked', 'lock'], [n('burn'), 'burned', 'burn']];
                  return <div className="hl-sum">Top {holders.length}: {parts.filter(([c]) => c > 0).map(([c, l, cls], i) => <span key={l} className={`hl-sum-${cls}`}>{i ? ' · ' : ''}<b>{c}</b> {l}</span>)}</div>;
                })()}
                {top10 != null && <div className="td-tabsub">Top 10 hold <b>{top10.toFixed(1)}%</b>{holdersTotal != null ? ` · ${fmtNum(holdersTotal)} holders` : ''}{holdersOver && holdersOver.over > 0 ? ` · ${fmtNum(holdersOver.over)}${holdersOver.capped ? '+' : ''} hold over $0.10` : ''}</div>}
                {holders == null ? <div className="side-note">Loading holders…</div>
                  : !holders.length ? <div className="side-note">No holder data available from the indexer.</div>
                  : <div className="hl-list">
                      {holders.map((h) => (
                        <div className="hl-row" key={h.address}>
                          <span className="hl-rank">{h.rank}</span>
                          <a className={`hl-addr${h.label ? ' named' : ' mono'}`} href={`https://explorer.arc.io/address/${h.address}`} target="_blank" rel="noreferrer" title={h.address}>{h.label || displayName(h.address, names, (a) => a.slice(0, 8) + '…' + a.slice(-6))}</a>
                          {h.isPool && <span className="hl-tag pool">POOL</span>}
                          {h.kind === 'burn' && <span className="hl-tag burn">BURNED</span>}
                          {h.kind === 'locker' && (() => { const L = locks?.find((l) => l.locker === h.address.toLowerCase()); return <span className="hl-tag lock" title={L?.nextUnlock ? `Locked until ${new Date(L.nextUnlock * 1000).toUTCString().slice(5, 16)}${L.lastUnlock && L.lastUnlock !== L.nextUnlock ? ` (last part ${new Date(L.lastUnlock * 1000).toUTCString().slice(5, 16)})` : ''}` : 'Token locker'}>LOCKED</span>; })()}
                          {h.kind === 'contract' && <span className="hl-tag ctr" title="A smart contract, not a person's wallet">CONTRACT</span>}
                          {h.isDeployer && <span className="hl-tag dev">DEV</span>}
                          <span className="hl-barwrap"><span className="hl-bar" style={{ width: `${holderPct(h) ?? 0}%` }} /></span>
                          <span className="hl-bal">{compact(h.amount)}</span>
                          <span className="hl-share">{(() => { const p = holderPct(h); return p != null ? p.toFixed(2) + '%' : '—'; })()}</span>
                        </div>
                      ))}
                    </div>}
              </div>
            )}
          </div>


        </div>
        <aside className="tdx-side">
          {/* Trade activity (24h) — buy/sell pressure, traders, txns (RadarDEX) */}
          {(buys != null || sells != null || txnsF != null) && (
            <div className="panel side-card">
              <h3>Trade Activity · 24h</h3>
              {buyPct != null && (
                <div className="bs-bar" title={`Buys ${buys} · Sells ${sells}`}>
                  <div className="bs-buy" style={{ width: `${buyPct}%` }} />
                  <div className="bs-sell" style={{ width: `${100 - buyPct}%` }} />
                </div>
              )}
              <div className="bs-legend">
                <span className="bs-b">Buys {buys != null ? buys.toLocaleString() : '—'}</span>
                <span className="bs-s">Sells {sells != null ? sells.toLocaleString() : '—'}</span>
              </div>
              <div className="ta-grid">
                <div className="ta-cell"><div className="ta-v">{txnsF != null ? txnsF.toLocaleString() : '—'}</div><div className="ta-l">Txns</div></div>
                <div className="ta-cell" title={dayStats?.makersIsFloor ? `Distinct wallets in the latest ${dayStats.makersSample} trades — at least this many` : undefined}><div className="ta-v">{makersF != null ? makersF.toLocaleString() + (dayStats?.makersIsFloor && makersF === dayStats.makers24 ? '+' : '') : '—'}</div><div className="ta-l">Makers</div></div>
                <div className="ta-cell"><div className="ta-v">{burnedPct != null ? burnedPct.toFixed(1) + '%' : '—'}</div><div className="ta-l">Burned</div></div>
                <div className="ta-cell"><div className="ta-v">{top10 != null ? top10.toFixed(1) + '%' : '—'}</div><div className="ta-l">Top 10</div></div>
              </div>
            </div>
          )}

          {/* Liquidity & Pool — RadarDEX detail, or on-chain reserves for tokens it doesn't index. */}
          {liqCells.length > 0 && (
            <div className="panel side-card">
              <h3>Liquidity &amp; Pool</h3>
              <div className="ta-grid ta-grid-5">
                {liqCells.map((c) => <div className="ta-cell" key={c.l}><div className="ta-v">{c.v}</div><div className="ta-l">{c.l}</div></div>)}
              </div>
            </div>
          )}

          {/* All pools for this token — directly under Liquidity & Pool (aggregated depth + per-pair, click to expand). */}
          {allPools.length > 0 && (
            <div className="panel side-card pl-card">
              <button className={`pl-head${allPools.length >= 4 ? '' : ' pl-fixed'}`} onClick={() => { if (allPools.length >= 4) setPoolsOpen((o) => !o); }}
                aria-expanded={allPools.length >= 4 ? poolsOpen : undefined}>
                <h3>Pools · {allPools.length}</h3>
                <span className="pl-sum">
                  {poolsTotalLiq != null && <b>{usd(poolsTotalLiq)}</b>}
                  <span className="pl-cnt">total liq</span>
                  {allPools.length >= 4 && <IconChevronDown className={`pl-chev i ${poolsOpen ? 'open' : ''}`} />}
                </span>
              </button>
              {(poolsOpen || allPools.length < 4) && (
                <div className="pl-list">
                  <div className="pl-row pl-head-row"><span>Pair</span><span className="pl-price">Price</span><span className="pl-liq">Liquidity</span><span className="pl-tx">Tx</span></div>
                  {allPools.map((p) => (
                    <div className="pl-row" key={p.pool}>
                      <span className="pl-pair">{sym}/{quoteSym(p.quote)}{p.feeTier ? <small> · {(p.feeTier / 1e4).toFixed(2)}%</small> : null}<em className="pl-dex">{p.dex || (p.version || '').toUpperCase()}</em></span>
                      <span className="pl-price">{p.price != null ? tprice(p.price) : (px != null ? tprice(px) : '—')}</span>
                      <span className="pl-liq">{p.liquidityUsdc != null ? usd(p.liquidityUsdc) : '—'}{p.swaps != null ? <small>{compact(p.swaps)} swaps</small> : null}</span>
                      <a className="pl-tx" href={`https://explorer.arc.io/address/${p.pool}`} target="_blank" rel="noreferrer"><IconExternal className="i" /></a>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Pool health — a transparent score from on-chain signals. NOT a safety guarantee. */}
          {healthScore != null && (
            <div className="panel side-card">
              <div className="ph-head">
                <h3 style={{ margin: 0 }}>Pool Health</h3>
                <span className={`ph-score ${healthClass}`}>{healthScore}<i>/100</i> · {healthLabel}</span>
              </div>
              <div className="ph-sigs">
                {healthParts.map((p) => (
                  <div className="ph-sig" key={p.k}>
                    <div className="ph-sig-top"><span>{SIG_LABEL[p.k]}</span><span className="ph-sig-w">{p.v}</span></div>
                    <div className="ph-track"><div className={`ph-fill ${p.v >= 70 ? 'good' : p.v >= 40 ? 'mid' : 'bad'}`} style={{ width: `${p.v}%` }} /></div>
                  </div>
                ))}
              </div>
              {!!redFlags.length && (
                <div className="ph-flags">
                  {redFlags.map((f) => <div className="ph-flag" key={f}><span className="ph-flag-dot" />{f}</div>)}
                </div>
              )}
              <div className="ph-note">Weighted signal from live on-chain data — not a legitimacy or safety certification.</div>
            </div>
          )}

          {/* after liquidity + pools (owner 10-23): the safety numbers first, then the swap-store analytics */}
          {storeTx && <MoneyFlowCard address={address} onMaker={pickMaker} />}
          {/* Biggest trades (10-02) — the top 3 buys and sells by USD in the last 1h / 12h / 24h, from every pool (server). */}
          {biggest && (biggest.h24.buys.length > 0 || biggest.h24.sells.length > 0) && (
            <div className="panel side-card bt-card">
              <div className="bt-head">
                <h3 style={{ margin: 0 }}>Biggest trades</h3>
                <div className="nx-tabs">
                  {(['h1', 'h12', 'h24'] as const).map((w) => <button key={w} className={bigWin === w ? 'on' : ''} onClick={() => setBigWin(w)}>{w === 'h1' ? '1H' : w === 'h12' ? '12H' : '24H'}</button>)}
                </div>
              </div>
              {(['buys', 'sells'] as const).map((k) => {
                const winSec = bigWin === 'h1' ? 3600 : bigWin === 'h12' ? 43200 : 86400, nowS = Date.now() / 1000;
                const list = biggest[bigWin][k].filter((t) => t.time >= nowS - winSec).slice(0, 3); // the server's list may be a few minutes old
                return (
                  <div key={k} className="bt-group">
                    <div className={`bt-label ${k}`}>{k === 'buys' ? 'Buys' : 'Sells'}</div>
                    {list.length ? list.map((t, i) => (
                      <div key={t.tx + i} className="bt-row">
                        <span className="bt-rank">{i + 1}</span>
                        <span className={`bt-usd mono ${t.side}`}>{t.usd != null ? usd(t.usd) : '—'}</span>
                        <span className="bt-amt mono">{compact(t.amount)} {sym}</span>
                        {t.trader ? <a className="bt-mk mono" href={`https://explorer.arc.io/address/${t.trader}`} target="_blank" rel="noreferrer" title={t.trader}>{displayName(t.trader, names, (a) => a.slice(0, 6) + '…' + a.slice(-4))}</a> : <span className="bt-mk">…</span>}
                        <a className="bt-ago" href={`https://explorer.arc.io/tx/${t.tx}`} target="_blank" rel="noreferrer" title="Open the transaction">{t.time ? agoStr(t.time) : ''} <IconExternal className="i" /></a>
                      </div>
                    )) : <div className="bt-none">No {k} in the last {bigWin === 'h1' ? 'hour' : bigWin === 'h12' ? '12 hours' : '24 hours'}</div>}
                  </div>
                );
              })}
            </div>
          )}
          {storeTx && <ProfitCard address={address} />}

          {/* Supply — minted / burnt / circulating / FDV. */}
          {mintedSupply != null && (
            <div className="panel side-card">
              <h3>Supply</h3>
              <div className="ta-grid">
                <div className="ta-cell"><div className="ta-v">{compact(mintedSupply)}</div><div className="ta-l">Minted</div></div>
                <div className="ta-cell"><div className="ta-v">{burnedSupply != null ? compact(burnedSupply) : (burn ? '0' : '—')}</div><div className="ta-l">Burnt{burnedPct != null ? ` ${burnedPct.toFixed(1)}%` : ''}</div></div>
                <div className="ta-cell"><div className="ta-v">{circSupply != null ? compact(circSupply) : '—'}</div><div className="ta-l">Circulating</div></div>
                <div className="ta-cell"><div className="ta-v">{fdv != null ? usd(fdv) : '—'}</div><div className="ta-l">FDV</div></div>
              </div>
              {rd && (rd.mintable || rd.reflection || rd.lpTokenId || rd.totalSupply != null) && (
                <div className="lq-res">
                  {rd.mintable && <span className="lq-r" style={{ color: '#ff5a5a' }}>Mintable</span>}
                  {!rd.mintable && <span className="lq-r" style={{ color: '#4ecb71' }}>Fixed supply</span>}
                  {rd.reflection && <span className="lq-r">Reflection</span>}
                  {rd.lpTokenId && <span className="lq-r">LP #{rd.lpTokenId}</span>}
                </div>
              )}
            </div>
          )}
          {/* Locked tokens (09-29) — read from the locker contract itself: how much is still locked and when each part unlocks. */}
          {locks && locks.some((l) => l.locked > 0) && (
            <div className="panel side-card">
              <h3>Locked</h3>
              {locks.filter((l) => l.locked > 0).map((l) => {
                const day = (t: number) => new Date(t * 1000).toUTCString().slice(5, 16), inDays = (t: number) => Math.max(0, Math.ceil((t * 1000 - Date.now()) / 86400000));
                return (
                  <div className="lk" key={l.locker}>
                    <div className="lk-top"><b>{compact(l.locked)} {sym}</b>{l.pct != null && <span className="lk-pct">{l.pct.toFixed(2)}% of supply</span>}</div>
                    <div className="lk-by">in the <a href={`https://explorer.arc.io/address/${l.locker}`} target="_blank" rel="noreferrer">{l.label}</a></div>
                    {l.parts.slice(0, 6).map((p, i) => (
                      <div className="lk-part" key={i}><span>{compact(p.amount)}</span><span>unlocks {day(p.unlock)}</span><span className="lk-in">{inDays(p.unlock)}d</span></div>
                    ))}
                    {l.parts.length > 6 && <div className="lk-more">+{l.parts.length - 6} more parts · last unlocks {l.lastUnlock ? day(l.lastUnlock) : '—'}</div>}
                  </div>
                );
              })}
            </div>
          )}
          {/* Calculator — convert a token amount to USD at the live price. */}
          {px != null && (
            <div className="panel side-card">
              <h3>Calculator</h3>
              <div className="calc">
                <div className="calc-row">
                  <input className="calc-in" inputMode="decimal" placeholder="0.00" value={calcAmt}
                    onChange={(e) => setCalcAmt(e.target.value.replace(/[^0-9.]/g, ''))} />
                  <span className="calc-unit">{sym}</span>
                </div>
                <div className="calc-eq">=</div>
                <div className="calc-row calc-out">
                  <span className="calc-val">{calcAmt && isFinite(+calcAmt) ? usd(+calcAmt * px) : '$0.00'}</span>
                  <span className="calc-unit">USD</span>
                </div>
              </div>
            </div>
          )}
          {/* Info — contract, market details, links */}
          <div className="panel side-card td-info">
            <h3>Info</h3>
            <div className="ir"><span className="ir-k">Contract</span><span className="ir-v mono">{address}</span></div>
            <div className="ir"><span className="ir-k">Standard</span><span className="ir-v">{d?.standard?.toUpperCase() || 'ERC-20'}</span></div>
            <div className="ir"><span className="ir-k">Decimals</span><span className="ir-v">{dec ?? d?.decimals ?? '—'}</span></div>
            {pool && <div className="ir"><span className="ir-k">Pool ID</span><a className="ir-v mono" href={`https://explorer.arc.io/address/${pool}`} target="_blank" rel="noreferrer" style={{ color: 'var(--red-hi)', textDecoration: 'none' }}>{pool.slice(0, 10)}…{pool.slice(-6)}</a></div>}
            {rd?.deployer && <div className="ir"><span className="ir-k">Deployer</span><span className="ir-v mono">{rd.deployer.slice(0, 10)}…{rd.deployer.slice(-6)}</span></div>}
            {warp?.v4 && <div className="ir"><span className="ir-k">Market</span><span className="ir-v">Uniswap v4{warp.fee != null ? ` · ${(warp.fee / 1e4).toFixed(2)}% fee` : ''}</span></div>}
            {burnedPct != null && <div className="ir"><span className="ir-k">Burned</span><span className="ir-v">{burnedPct.toFixed(2)}%</span></div>}
            {rd?.verified && <div className="ir"><span className="ir-k">Verified</span><span className="ir-v" style={{ color: '#4ecb71' }}>Yes</span></div>}
            {warp?.createdAt != null && <div className="ir"><span className="ir-k">Created</span><span className="ir-v">{new Date(warp.createdAt).toLocaleDateString()}</span></div>}
            {meta?.description && (
              <div className="ir" style={{ display: 'block' }}><span className="ir-k">About</span>
                <p title={meta.description} style={{ margin: '6px 0 0', fontSize: 12, lineHeight: 1.5, color: 'var(--white)', opacity: 0.85, textAlign: 'left', wordBreak: 'normal', display: '-webkit-box', WebkitLineClamp: 4, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{meta.description}</p>
              </div>
            )}
            {!!socials.length && (
              <div className="ir"><span className="ir-k">Links</span><span className="ir-v td-socials">
                {socials.map((s) => <a key={s.k} href={s.u} target="_blank" rel="noreferrer">{s.k} <IconExternal className="i" /></a>)}
              </span></div>
            )}
            <div style={{ marginTop: 12 }}><TokenLinks address={address} scanBase="https://explorer.arc.io" onTrade={onTrade && !NO_POOL_YET[address.toLowerCase()] ? () => onTrade({ address, symbol: sym, name, price: px }) : undefined} /></div>
          </div>

        </aside>
      </div>

      <div className="td-disc" style={{ marginTop: 12 }}>
        Price, liquidity, volume, trades, pools and holders are read live on-chain from Arc mainnet (chain 5042) by Statera's own indexer. Statera is independent and not affiliated with Circle.
      </div>
    </section></div>
  );
}
