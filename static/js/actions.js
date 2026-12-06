// NEON live & practice trade lifecycle actions: 1-click Flip, atomic Cash Out, and single-leg ReduceOnly Close.
import { state, $, fmtUsd, fmtSignedUsd, fmtUsdCompact, showToast, persistState, humanizeSolanaError } from "./state.js";
import { computePositionMetrics } from "./math.js";
import { openWalletDialog, signAndSendBytes, loadTraderState } from "./wallet.js";
import { renderScoreboard, settlePracticePosition } from "./scoreboard.js";

export async function handleFlipMatchup(posId) {
  if (state.mode === "practice") {
    const idx = state.practicePositions.findIndex((p) => p.id === posId);
    if (idx === -1) return;
    const pos = state.practicePositions[idx];
    const metrics = computePositionMetrics(pos);

    if (pos.isSquad) {
      const nextLongs = [...(pos.shortSymbols || [])];
      const nextShorts = [...(pos.longSymbols || [])];
      const nextPrices = {};
      for (const s of [...nextLongs, ...nextShorts]) {
        const p = state.assetMap.get(s)?.mark_price;
        if (!(p > 0)) {
          showToast("Live prices required to flip squad.");
          return;
        }
        nextPrices[s] = p;
      }
      state.practicePositions.splice(idx, 1);
      settlePracticePosition(pos, metrics, "Flipped Sides");
      const nextStake = Math.min(pos.stake, Math.floor(state.demoBalance * 100) / 100);
      if (nextStake >= 5) {
        state.demoBalance = Math.round((state.demoBalance - nextStake) * 100) / 100;
        const nextWinLabel = pos.rivalLabel || pos.rival;
        const nextRivLabel = pos.winnerLabel || pos.winner;
        state.practicePositions.unshift({
          id: `prac-sq-${Date.now()}`,
          mode: "practice",
          isSquad: true,
          badge: pos.badge || "SQUAD",
          winner: nextWinLabel,
          rival: nextRivLabel,
          winnerLabel: nextWinLabel,
          rivalLabel: nextRivLabel,
          longSymbols: nextLongs,
          shortSymbols: nextShorts,
          entryPrices: nextPrices,
          stake: nextStake,
          leverage: pos.leverage,
          guardEnabled: pos.guardEnabled,
          tpPct: pos.tpPct,
          slPct: pos.slPct,
          openedAt: Date.now(),
        });
        showToast(`Flipped Squad! Now backing ${nextWinLabel} over ${nextRivLabel}`);
      }
      persistState();
      renderScoreboard();
      return;
    }

    const newWin = pos.rival;
    const newRiv = pos.winner;
    const winAsset = state.assetMap.get(newWin);
    const rivAsset = state.assetMap.get(newRiv);
    if (!(winAsset?.mark_price > 0) || !(rivAsset?.mark_price > 0)) {
      showToast("Live prices required to flip matchup.");
      return;
    }

    state.practicePositions.splice(idx, 1);
    settlePracticePosition(pos, metrics, "Flipped Sides");
    const nextStake = Math.min(pos.stake, Math.floor(state.demoBalance * 100) / 100);
    if (nextStake >= 5) {
      state.demoBalance = Math.round((state.demoBalance - nextStake) * 100) / 100;
      state.practicePositions.unshift({
        id: `prac-${Date.now()}`,
        mode: "practice",
        winner: newWin,
        rival: newRiv,
        stake: nextStake,
        leverage: pos.leverage,
        entryLongPrice: winAsset.mark_price,
        entryShortPrice: rivAsset.mark_price,
        guardEnabled: pos.guardEnabled,
        tpPct: pos.tpPct,
        slPct: pos.slPct,
        openedAt: Date.now(),
      });
      showToast(`Flipped! Now backing ${newWin} over ${newRiv} (${fmtUsdCompact(nextStake)} @ ${pos.leverage}x)`);
    } else {
      showToast("Closed previous side — Demo Stack too low to reopen flipped side.");
    }
    persistState();
    renderScoreboard();
    return;
  }

  // LIVE SOLANA: 2-step atomic reversal (1/2 ReduceOnly Close -> 2/2 Open Reversed Pair)
  if (state.closingIds.has(posId)) return;
  const idx = state.livePositions.findIndex((p) => p.id === posId);
  if (idx === -1) return;
  const pos = state.livePositions[idx];
  if (!state.walletAdapter || !state.walletPubkey) {
    openWalletDialog();
    return;
  }

  const newWin = pos.isSquad ? pos.rivalLabel || pos.rival : pos.rival;
  const newRiv = pos.isSquad ? pos.winnerLabel || pos.winner : pos.winner;
  const nextLongSyms = pos.isSquad ? [...(pos.shortSymbols || [])] : [newWin];
  const nextShortSyms = pos.isSquad ? [...(pos.longSymbols || [])] : [newRiv];
  const priceMap = {};
  for (const s of [...nextLongSyms, ...nextShortSyms]) {
    const p = state.assetMap.get(s)?.mark_price;
    if (!(p > 0)) {
      showToast(`Live price required for ${s} to flip.`);
      return;
    }
    priceMap[s] = p;
  }

  state.closingIds.add(posId);
  renderScoreboard();
  let closedOld = false;

  try {
    const cluster = $("cluster-select").value;
    const customRpc = $("custom-rpc-input").value;
    const m = computePositionMetrics(pos);

    showToast(`1/2 Closing ${pos.winnerLabel || pos.winner} over ${pos.rivalLabel || pos.rival} on Phoenix...`);
    const closeEndpoint = pos.isSquad ? "/api/tx/squad/close" : "/api/tx/matchup/close";
    const closeBody = pos.isSquad
      ? {
          authority: state.walletPubkey,
          long_symbols: pos.longSymbols,
          short_symbols: pos.shortSymbols,
          leg_lots: pos.legLots || null,
          prices: priceMap,
          slippage_bps: cluster === "surfpool" ? 800 : 300,
          cluster,
          custom_rpc: customRpc,
        }
      : {
          authority: state.walletPubkey,
          long_symbol: pos.winner,
          short_symbol: pos.rival,
          long_base_lots: pos.longBaseLots || null,
          short_base_lots: pos.shortBaseLots || null,
          leg_notional_usd: pos.stake * pos.leverage,
          long_price: m.currLong,
          short_price: m.currShort,
          slippage_bps: cluster === "surfpool" ? 800 : 300,
          cluster,
          custom_rpc: customRpc,
        };
    const closeRes = await fetch(closeEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(closeBody),
    });
    const closeData = await closeRes.json();
    if (closeData.error) throw new Error(closeData.error);
    if (!Array.isArray(closeData.txs) || !closeData.txs.length) {
      throw new Error("No close transaction returned.");
    }
    const failedClose = closeData.txs.find((t) => t.preflight && !t.preflight.ok);
    if (failedClose) throw new Error(failedClose.preflight.err || "Close preflight failed");

    for (const leg of closeData.txs) {
      const bytes = Uint8Array.from(atob(leg.tx_base64), (c) => c.charCodeAt(0));
      await signAndSendBytes(bytes);
    }

    closedOld = true;
    state.livePositions = state.livePositions.filter((p) => p.id !== posId);
    state.settledPositions.unshift({
      ...pos,
      closedAt: Date.now(),
      reason: "Flipped Sides",
      pnlUsd: m.pnlUsd,
      pnlPct: m.pnlPct,
      spreadPct: m.spreadPct,
    });
    persistState();

    showToast(`2/2 Opening reversed ${pos.isSquad ? "squad" : "pair"}: ${newWin} over ${newRiv}...`);
    const openEndpoint = pos.isSquad ? "/api/tx/squad/open" : "/api/tx/matchup/open";
    const openBody = pos.isSquad
      ? {
          authority: state.walletPubkey,
          long_symbols: nextLongSyms,
          short_symbols: nextShortSyms,
          stake_usd: pos.stake,
          leverage: pos.leverage,
          prices: priceMap,
          slippage_bps: 150,
          cluster,
          custom_rpc: customRpc,
        }
      : {
          authority: state.walletPubkey,
          long_symbol: newWin,
          short_symbol: newRiv,
          stake_usd: pos.stake,
          leverage: pos.leverage,
          long_price: priceMap[newWin],
          short_price: priceMap[newRiv],
          slippage_bps: 150,
          cluster,
          custom_rpc: customRpc,
        };
    const openRes = await fetch(openEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(openBody),
    });
    const openData = await openRes.json();
    if (openData.error) throw new Error(openData.error);
    if (!Array.isArray(openData.txs) || !openData.txs.length) {
      throw new Error("No open transaction returned.");
    }
    const failedOpen = openData.txs.find((t) => t.preflight && !t.preflight.ok);
    if (failedOpen) throw new Error(failedOpen.preflight.err || "Reversed preflight failed");

    let lastSig = "";
    for (const leg of openData.txs) {
      const bytes = Uint8Array.from(atob(leg.tx_base64), (c) => c.charCodeAt(0));
      lastSig = await signAndSendBytes(bytes);
    }

    if (pos.isSquad) {
      state.livePositions.unshift({
        id: `live-sq-${Date.now()}`,
        mode: "live",
        isSquad: true,
        badge: pos.badge || "SQUAD",
        winner: newWin,
        rival: newRiv,
        winnerLabel: newWin,
        rivalLabel: newRiv,
        longSymbols: nextLongSyms,
        shortSymbols: nextShortSyms,
        entryPrices: priceMap,
        legLots: openData.leg_lots || {},
        stake: pos.stake,
        leverage: pos.leverage,
        guardEnabled: pos.guardEnabled,
        tpPct: pos.tpPct,
        slPct: pos.slPct,
        openedAt: Date.now(),
        sig: lastSig,
      });
    } else {
      state.livePositions.unshift({
        id: `live-${Date.now()}`,
        mode: "live",
        winner: newWin,
        rival: newRiv,
        stake: pos.stake,
        leverage: pos.leverage,
        entryLongPrice: priceMap[newWin],
        entryShortPrice: priceMap[newRiv],
        longBaseLots: openData.long_base_lots,
        shortBaseLots: openData.short_base_lots,
        guardEnabled: pos.guardEnabled,
        tpPct: pos.tpPct,
        slPct: pos.slPct,
        openedAt: Date.now(),
        sig: lastSig,
      });
    }
    persistState();
    showToast(`Flipped on Phoenix! Now backing ${newWin} over ${newRiv}`);
    if (cluster === "mainnet" && state.walletAdapter.kind !== "local_burner") {
      await new Promise((r) => setTimeout(r, 2000));
    }
    await loadTraderState(state.walletPubkey);
  } catch (err) {
    if (closedOld) {
      showToast(`Closed ${pos.winner} vs ${pos.rival}, but reversed open stopped: ${err.message}`);
      await loadTraderState(state.walletPubkey);
    } else if (!/reject|cancel|declined/i.test(err.message)) {
      showToast(`Flip failed: ${err.message}`);
    }
  } finally {
    state.closingIds.delete(posId);
    renderScoreboard();
  }
}

export async function handleCashOut(posId) {
  if (state.mode === "practice") {
    const idx = state.practicePositions.findIndex((p) => p.id === posId);
    if (idx === -1) return;
    const pos = state.practicePositions[idx];
    const metrics = computePositionMetrics(pos);
    state.practicePositions.splice(idx, 1);
    settlePracticePosition(pos, metrics, "Cashed Out");
    persistState();
    renderScoreboard();
    return;
  }

  // Live Solana ReduceOnly Atomic Close
  if (state.closingIds.has(posId)) return;
  const idx = state.livePositions.findIndex((p) => p.id === posId);
  if (idx === -1) return;
  const pos = state.livePositions[idx];
  if (!state.walletAdapter || !state.walletPubkey) {
    showToast("Connect your Solana wallet to cash out live positions.");
    openWalletDialog();
    return;
  }

  state.closingIds.add(posId);
  renderScoreboard();

  try {
    showToast(`Building Reduce-Only Cash Out for ${pos.winnerLabel || pos.winner} vs ${pos.rivalLabel || pos.rival}...`);
    const m = computePositionMetrics(pos);
    const cluster = $("cluster-select").value;
    let endpoint = "/api/tx/matchup/close";
    let payload;
    if (pos.isSquad) {
      endpoint = "/api/tx/squad/close";
      const prices = {};
      for (const s of [...(pos.longSymbols || []), ...(pos.shortSymbols || [])]) {
        prices[s] = state.assetMap.get(s)?.mark_price || pos.entryPrices?.[s] || 0;
      }
      payload = {
        authority: state.walletPubkey,
        long_symbols: pos.longSymbols,
        short_symbols: pos.shortSymbols,
        leg_lots: pos.legLots || null,
        prices,
        slippage_bps: cluster === "surfpool" ? 800 : 300,
        cluster,
        custom_rpc: $("custom-rpc-input").value,
      };
    } else {
      payload = {
        authority: state.walletPubkey,
        long_symbol: pos.winner,
        short_symbol: pos.rival,
        long_base_lots: pos.longBaseLots || null,
        short_base_lots: pos.shortBaseLots || null,
        leg_notional_usd: pos.stake * pos.leverage,
        long_price: m.currLong,
        short_price: m.currShort,
        slippage_bps: cluster === "surfpool" ? 800 : 300,
        cluster,
        custom_rpc: $("custom-rpc-input").value,
      };
    }
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    if (!Array.isArray(data.txs) || data.txs.length === 0) {
      throw new Error("No close transaction returned from server.");
    }

    const failedLeg = data.txs.find((t) => t.preflight && !t.preflight.ok);
    if (failedLeg) {
      throw new Error(failedLeg.preflight.err || `${failedLeg.label} preflight simulation failed`);
    }

    let sentLegs = 0;
    try {
      for (const leg of data.txs) {
        const bytes = Uint8Array.from(atob(leg.tx_base64), (c) => c.charCodeAt(0));
        await signAndSendBytes(bytes);
        sentLegs++;
      }
    } catch (sendErr) {
      if (sentLegs > 0) {
        showToast(`Warning: leg 1 closed, but leg 2 failed (${sendErr.message}). Syncing remaining on-chain position...`);
        await loadTraderState(state.walletPubkey);
      }
      throw sendErr;
    }

    state.livePositions = state.livePositions.filter((p) => p.id !== posId);
    state.settledPositions.unshift({
      ...pos,
      closedAt: Date.now(),
      reason: "Live Cash Out",
      pnlUsd: m.pnlUsd,
      pnlPct: m.pnlPct,
      spreadPct: m.spreadPct,
    });
    persistState();
    showToast(`Cashed out ${pos.winnerLabel || pos.winner} vs ${pos.rivalLabel || pos.rival} on Phoenix!`);
    await loadTraderState(state.walletPubkey);
  } catch (err) {
    if (!/reject|cancel|declined/i.test(err.message)) {
      showToast(`Cash Out failed: ${err.message}`);
    }
  } finally {
    state.closingIds.delete(posId);
    renderScoreboard();
  }
}

export async function handleCloseSingleLeg(leg, legKey) {
  if (state.closingIds.has(legKey)) return;
  if (!state.walletAdapter || !state.walletPubkey) {
    openWalletDialog();
    return;
  }
  state.closingIds.add(legKey);
  renderScoreboard();

  try {
    const cluster = $("cluster-select").value;
    const price = state.assetMap.get(leg.symbol)?.mark_price || leg.entry_price || 0;
    showToast(`Building Reduce-Only close for ${leg.side.toUpperCase()} ${leg.symbol}...`);
    const res = await fetch("/api/tx/position/close", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        authority: state.walletPubkey,
        symbol: leg.symbol,
        side: leg.side,
        subaccount_index: leg.subaccount_index,
        base_lots: leg.base_lots,
        price,
        slippage_bps: cluster === "surfpool" ? 800 : 300,
        cluster,
        custom_rpc: $("custom-rpc-input").value,
      }),
    });
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    if (data.preflight && !data.preflight.ok) {
      throw new Error(data.preflight.err || "Close preflight failed");
    }
    const bytes = Uint8Array.from(atob(data.tx_base64), (c) => c.charCodeAt(0));
    await signAndSendBytes(bytes);
    showToast(`Closed ${leg.side.toUpperCase()} ${leg.symbol} on Phoenix!`);
    if (cluster === "mainnet" && state.walletAdapter.kind !== "local_burner") {
      await new Promise((r) => setTimeout(r, 2000));
    }
    await loadTraderState(state.walletPubkey);
  } catch (err) {
    if (!/reject|cancel|declined/i.test(err.message)) {
      showToast(`Close failed: ${err.message}`);
    }
  } finally {
    state.closingIds.delete(legKey);
    renderScoreboard();
  }
}

