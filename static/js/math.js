// NEON pure financial math: Phoenix gross-IM leverage, exact on-chain lot P&L, gross MM, and CLOB impact.
import { state } from "./state.js";

export function computePositionMetrics(pos) {
  if (pos.isSquad && Array.isArray(pos.longSymbols) && Array.isArray(pos.shortSymbols)) {
    const ep = pos.entryPrices || {};
    const lu = pos.legUnits || {};
    const hasExactUnits =
      pos.mode === "live" &&
      pos.longSymbols.every((s) => Number(lu[s]) > 0 && Number(ep[s]) > 0) &&
      pos.shortSymbols.every((s) => Number(lu[s]) > 0 && Number(ep[s]) > 0);

    if (hasExactUnits) {
      let longPnlUsd = 0;
      let longEntryUsd = 0;
      for (const sym of pos.longSymbols) {
        const units = Number(lu[sym]);
        const entry = Number(ep[sym]);
        const curr = state.assetMap.get(sym)?.mark_price || entry;
        longPnlUsd += units * (curr - entry);
        longEntryUsd += units * entry;
      }
      let shortPnlUsd = 0;
      let shortEntryUsd = 0;
      for (const sym of pos.shortSymbols) {
        const units = Number(lu[sym]);
        const entry = Number(ep[sym]);
        const curr = state.assetMap.get(sym)?.mark_price || entry;
        shortPnlUsd += units * (entry - curr);
        shortEntryUsd += units * entry;
      }
      const longMovePct = longEntryUsd > 0 ? (longPnlUsd / longEntryUsd) * 100 : 0;
      const shortMovePct = shortEntryUsd > 0 ? (-shortPnlUsd / shortEntryUsd) * 100 : 0;
      const spreadPct = longMovePct - shortMovePct;
      const pnlUsd = longPnlUsd + shortPnlUsd;
      const denom = Math.max(1, Number(pos.stake || 0));
      const pnlPct = (pnlUsd / denom) * 100;
      return { currLong: 0, currShort: 0, longMovePct, shortMovePct, spreadPct, pnlPct, pnlUsd, exactOnChain: true };
    }

    const longMoves = pos.longSymbols.map((sym) => {
      const entry = Number(ep[sym]) || state.assetMap.get(sym)?.mark_price || 1;
      const curr = state.assetMap.get(sym)?.mark_price || entry;
      return entry > 0 ? ((curr - entry) / entry) * 100 : 0;
    });
    const shortMoves = pos.shortSymbols.map((sym) => {
      const entry = Number(ep[sym]) || state.assetMap.get(sym)?.mark_price || 1;
      const curr = state.assetMap.get(sym)?.mark_price || entry;
      return entry > 0 ? ((curr - entry) / entry) * 100 : 0;
    });
    const longMovePct = longMoves.length ? longMoves.reduce((a, b) => a + b, 0) / longMoves.length : 0;
    const shortMovePct = shortMoves.length ? shortMoves.reduce((a, b) => a + b, 0) / shortMoves.length : 0;
    const spreadPct = longMovePct - shortMovePct;
    const pnlPct = spreadPct * Number(pos.leverage || 1);
    const pnlUsd = Number(pos.stake || 0) * (pnlPct / 100);
    return { currLong: 0, currShort: 0, longMovePct, shortMovePct, spreadPct, pnlPct, pnlUsd, exactOnChain: false };
  }

  const longAsset = state.assetMap.get(pos.winner);
  const shortAsset = state.assetMap.get(pos.rival);
  const currLong = longAsset?.mark_price || pos.entryLongPrice;
  const currShort = shortAsset?.mark_price || pos.entryShortPrice;

  const longMovePct = pos.entryLongPrice > 0 ? ((currLong - pos.entryLongPrice) / pos.entryLongPrice) * 100 : 0;
  const shortMovePct = pos.entryShortPrice > 0 ? ((currShort - pos.entryShortPrice) / pos.entryShortPrice) * 100 : 0;
  const spreadPct = longMovePct - shortMovePct;

  if (
    pos.mode === "live" &&
    Number(pos.longUnits) > 0 &&
    Number(pos.shortUnits) > 0 &&
    pos.entryLongPrice > 0 &&
    pos.entryShortPrice > 0
  ) {
    const pnlUsd =
      Number(pos.longUnits) * (currLong - pos.entryLongPrice) +
      Number(pos.shortUnits) * (pos.entryShortPrice - currShort);
    const denom = Math.max(1, Number(pos.stake || 0));
    const pnlPct = (pnlUsd / denom) * 100;
    return { currLong, currShort, longMovePct, shortMovePct, spreadPct, pnlPct, pnlUsd, exactOnChain: true };
  }

  const pnlPct = spreadPct * pos.leverage;
  const pnlUsd = pos.stake * (pnlPct / 100);
  return { currLong, currShort, longMovePct, shortMovePct, spreadPct, pnlPct, pnlUsd, exactOnChain: false };
}

export function computeSingleLegMetrics(leg) {
  const asset = state.assetMap.get(leg.symbol);
  const currPrice = asset?.mark_price || leg.entry_price || 0;
  const entryPrice = leg.entry_price || currPrice || 1;
  const rawMove = entryPrice > 0 ? ((currPrice - entryPrice) / entryPrice) * 100 : 0;
  const dirMove = leg.side === "long" ? rawMove : -rawMove;
  const pnlUsd =
    Number(leg.size_units) > 0 && entryPrice > 0
      ? leg.side === "long"
        ? Number(leg.size_units) * (currPrice - entryPrice)
        : Number(leg.size_units) * (entryPrice - currPrice)
      : (leg.notional_usd || 0) * (dirMove / 100);
  return { currPrice, dirMove, pnlUsd };
}

export function computeCardSpreadBuffer(pos, metrics) {
  const longSyms = pos.isSquad && Array.isArray(pos.longSymbols) ? pos.longSymbols : [pos.winner];
  const shortSyms = pos.isSquad && Array.isArray(pos.shortSymbols) ? pos.shortSymbols : [pos.rival];
  const { grossMmRate } = computeBasketMaxLeverage(longSyms, shortSyms);
  const lev = Math.max(1, Number(pos.leverage || 1));
  const grossMmPctOfStake = grossMmRate * lev * 100;
  const buf = Math.max(0, (100 - grossMmPctOfStake + metrics.pnlPct) / lev);
  return { buf, grossMmPctOfStake };
}


export function computeBasketMaxLeverage(longSyms, shortSyms) {
  const lSyms = Array.isArray(longSyms) && longSyms.length ? longSyms : [];
  const sSyms = Array.isArray(shortSyms) && shortSyms.length ? shortSyms : [];
  if (!lSyms.length || !sSyms.length) {
    return { cap: 1, grossImRate: 1, grossMmRate: 0.5, tightest: "", cappedBy: "gross cross-margin IM" };
  }
  let tightest = lSyms[0];
  let tightestLev = Infinity;
  const invLev = (sym) => {
    const ml = Math.max(1, Number(state.assetMap.get(sym)?.max_leverage || 5));
    if (ml < tightestLev) {
      tightestLev = ml;
      tightest = sym;
    }
    return 1 / ml;
  };
  const avgImL = lSyms.reduce((s, sym) => s + invLev(sym), 0) / lSyms.length;
  const avgImR = sSyms.reduce((s, sym) => s + invLev(sym), 0) / sSyms.length;
  const grossImRate = avgImL + avgImR;
  const legMm = (sym) => Math.max(0.025, 0.5 / Math.max(1, Number(state.assetMap.get(sym)?.max_leverage || 5)));
  const avgMmL = lSyms.reduce((s, sym) => s + legMm(sym), 0) / lSyms.length;
  const avgMmR = sSyms.reduce((s, sym) => s + legMm(sym), 0) / sSyms.length;
  const grossMmRate = avgMmL + avgMmR;
  const cap = Math.max(1, Math.floor(0.95 / Math.max(grossImRate, 1e-6)));
  return { cap, grossImRate, grossMmRate, tightest, cappedBy: "gross cross-margin IM" };
}

export function getPairMaxLeverage(winner, rival) {
  const wa = state.assetMap.get(winner);
  const ra = state.assetMap.get(rival);
  const wl = Math.max(1, Math.floor(wa?.max_leverage || 5));
  const rl = Math.max(1, Math.floor(ra?.max_leverage || 5));
  const res = computeBasketMaxLeverage([winner], [rival]);
  return { ...res, wl, rl };
}


export async function fetchOrderbookCached(symbol, signal) {
  const cached = state.orderbookCache.get(symbol);
  if (cached && Date.now() - cached.ts < 10000) return cached.book;
  const res = await fetch(`/api/orderbook/${encodeURIComponent(symbol)}`, { signal });
  if (!res.ok) throw new Error(`Orderbook HTTP ${res.status}`);
  const book = await res.json();
  state.orderbookCache.set(symbol, { ts: Date.now(), book });
  return book;
}

export function computeBookImpact(levels, mid, notionalUsd) {
  if (!Array.isArray(levels) || !levels.length || !(mid > 0) || !(notionalUsd > 0)) {
    return { impactPct: null, depthUsd: 0, filled: false };
  }
  let remUsd = notionalUsd;
  let totalBase = 0;
  let totalUsdFilled = 0;
  let totalDepthUsd = 0;
  for (const lvl of levels) {
    const price = Number(lvl?.[0]);
    const qty = Number(lvl?.[1]);
    if (!(price > 0) || !(qty > 0)) continue;
    const lvlUsd = price * qty;
    totalDepthUsd += lvlUsd;
    if (remUsd > 0) {
      const takeUsd = Math.min(remUsd, lvlUsd);
      totalUsdFilled += takeUsd;
      totalBase += takeUsd / price;
      remUsd -= takeUsd;
    }
  }
  if (totalBase <= 0) return { impactPct: null, depthUsd: totalDepthUsd, filled: false };
  const vwap = totalUsdFilled / totalBase;
  const impactPct = (Math.abs(vwap - mid) / mid) * 100;
  return { impactPct, depthUsd: totalDepthUsd, filled: remUsd <= 0.01 };
}

