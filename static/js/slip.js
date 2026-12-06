// NEON Matchup & Squad Slip dialog, live Phoenix CLOB depth preview, and preflight recovery.
import { state, $, fmtUsd, fmtSignedUsd, fmtUsdCompact, fmtCompactUsd, fmtPct, escapeHtml, safeShowModal, renderCrestStack, showToast, explorerUrl, persistState, humanizeSolanaError } from "./state.js";
import { computeBasketMaxLeverage, getPairMaxLeverage, fetchOrderbookCached, computeBookImpact } from "./math.js";
import { openWalletDialog, signAndSendBytes, loadTraderState, handleFundSurfpool, handleOnboardPhoenix, openCashDialog } from "./wallet.js";
import { renderScoreboard } from "./scoreboard.js";

export function getSlipMaxLeverage() {
  const longSyms = state.slip.longSymbols || [state.slip.winner];
  const shortSyms = state.slip.shortSymbols || [state.slip.rival];
  return computeBasketMaxLeverage(longSyms, shortSyms);
}

export function openSlip(winner, rival, corner = "a", prefill = null) {
  const wa = state.assetMap.get(winner);
  const ra = state.assetMap.get(rival);
  if (!wa || !ra || !(wa.mark_price > 0) || !(ra.mark_price > 0)) {
    showToast("Live Phoenix prices are still loading — try again in a second.");
    return;
  }
  const { cap } = getPairMaxLeverage(winner, rival);
  const lev = prefill?.leverage ? Math.max(1, Math.min(cap, Math.round(Number(prefill.leverage)))) : Math.min(2, cap);
  state.slip = {
    isSquad: false,
    winner,
    rival,
    winnerLabel: winner,
    rivalLabel: rival,
    longSymbols: [winner],
    shortSymbols: [rival],
    badge: null,
    corner,
    leverage: lev,
  };
  if (prefill?.stake && Number.isFinite(Number(prefill.stake)) && Number(prefill.stake) >= 5) {
    $("slip-stake").value = String(prefill.stake);
  }
  $("slip-stake-err").textContent = "";
  $("slip-stake").removeAttribute("aria-invalid");
  $("slip-tx-status").className = "tx-status-box hidden";
  $("slip-submit-btn").disabled = false;
  updateSlipUI();
  safeShowModal($("slip-dialog"));
  scheduleSlipClobPreview(true);
}

export function openSquadSlip(longSymbols, shortSymbols, winnerLabel, rivalLabel, corner = "a", badge = "SQUAD", prefill = null) {
  const allSyms = [...longSymbols, ...shortSymbols];
  for (const s of allSyms) {
    const a = state.assetMap.get(s);
    if (!a || !(a.mark_price > 0)) {
      showToast(`Live Phoenix prices are still loading (${s}) — try again in a second.`);
      return;
    }
  }
  state.slip = {
    isSquad: true,
    winner: winnerLabel,
    rival: rivalLabel,
    winnerLabel,
    rivalLabel,
    longSymbols: [...longSymbols],
    shortSymbols: [...shortSymbols],
    badge,
    corner,
    leverage: 2,
  };
  const { cap } = getSlipMaxLeverage();
  state.slip.leverage = prefill?.leverage
    ? Math.max(1, Math.min(cap, Math.round(Number(prefill.leverage))))
    : Math.min(2, cap);
  if (prefill?.stake && Number.isFinite(Number(prefill.stake)) && Number(prefill.stake) >= 5) {
    $("slip-stake").value = String(prefill.stake);
  }
  $("slip-stake-err").textContent = "";
  $("slip-stake").removeAttribute("aria-invalid");
  $("slip-tx-status").className = "tx-status-box hidden";
  $("slip-submit-btn").disabled = false;
  updateSlipUI();
  safeShowModal($("slip-dialog"));
  scheduleSlipClobPreview(true);
}


export function scheduleSlipClobPreview(immediate = false) {
  if (state.clobTimer) clearTimeout(state.clobTimer);
  const run = async () => {
    const el = $("slip-clob-quality");
    if (!el || !$("slip-dialog")?.open) return;
    const longSyms = state.slip.longSymbols || [state.slip.winner];
    const shortSyms = state.slip.shortSymbols || [state.slip.rival];
    const stake = Number($("slip-stake").value) || 0;
    const lev = getSlipLeverage();
    const sideNotional = Math.max(5, stake * lev);
    const longLegUsd = sideNotional / longSyms.length;
    const shortLegUsd = sideNotional / shortSyms.length;

    if (state.clobController) state.clobController.abort();
    const ctrl = new AbortController();
    state.clobController = ctrl;

    el.className = "mono";
    el.textContent = "Checking Phoenix CLOB depth...";
    try {
      const [longBooks, shortBooks] = await Promise.all([
        Promise.all(longSyms.map((s) => fetchOrderbookCached(s, ctrl.signal))),
        Promise.all(shortSyms.map((s) => fetchOrderbookCached(s, ctrl.signal))),
      ]);
      if (ctrl.signal.aborted) return;

      const longResults = longBooks.map((b, i) =>
        computeBookImpact(b.asks, Number(b.mid) || state.assetMap.get(longSyms[i])?.mark_price || 0, longLegUsd)
      );
      const shortResults = shortBooks.map((b, i) =>
        computeBookImpact(b.bids, Number(b.mid) || state.assetMap.get(shortSyms[i])?.mark_price || 0, shortLegUsd)
      );
      const allRes = [...longResults, ...shortResults];
      const minDepth = Math.min(...allRes.map((r) => r.depthUsd));
      if (allRes.some((r) => r.impactPct === null)) {
        el.className = "mono clob-warn";
        el.textContent = "Thin / after-hours CLOB — verify fill";
        return;
      }
      const avgLongImp = longResults.reduce((s, r) => s + r.impactPct, 0) / longResults.length;
      const avgShortImp = shortResults.reduce((s, r) => s + r.impactPct, 0) / shortResults.length;
      const totalImpact = avgLongImp + avgShortImp;
      const allFilled = allRes.every((r) => r.filled);
      if (!allFilled || totalImpact >= 1.0) {
        el.className = "mono neg";
        el.textContent = `Est. impact ${totalImpact.toFixed(2)}% · Thin book (${fmtCompactUsd(minDepth)})`;
      } else if (totalImpact >= 0.25) {
        el.className = "mono clob-warn";
        el.textContent = `Est. impact ${totalImpact.toFixed(2)}% · Depth ${fmtCompactUsd(minDepth)}`;
      } else {
        el.className = "mono pos";
        el.textContent = `Est. impact ${totalImpact.toFixed(2)}% · Deep CLOB (${fmtCompactUsd(minDepth)})`;
      }
    } catch (err) {
      if (err?.name === "AbortError") return;
      el.className = "mono";
      el.textContent = "Live Phoenix CLOB";
    }
  };

  if (immediate) {
    run();
  } else {
    state.clobTimer = setTimeout(run, 180);
  }
}

export function getSlipLeverage() {
  return Math.max(1, Number(state.slip.leverage || 2));
}

export function setSlipLeverage(val) {
  const { cap } = getSlipMaxLeverage();
  state.slip.leverage = Math.max(1, Math.min(cap, Math.round(Number(val) || 1)));
  updateSlipUI();
}

export function updateSlipUI() {
  const { isSquad, corner, badge } = state.slip;
  const longSyms = state.slip.longSymbols || [state.slip.winner];
  const shortSyms = state.slip.shortSymbols || [state.slip.rival];
  const winnerLabel = state.slip.winnerLabel || state.slip.winner;
  const rivalLabel = state.slip.rivalLabel || state.slip.rival;
  const longAssets = longSyms.map((s) => state.assetMap.get(s)).filter(Boolean);
  const shortAssets = shortSyms.map((s) => state.assetMap.get(s)).filter(Boolean);
  const { cap, cappedBy } = getSlipMaxLeverage();
  if (state.slip.leverage > cap) state.slip.leverage = cap;
  const stake = parseFloat($("slip-stake").value) || 0;
  const lev = getSlipLeverage();
  const isIso = [...longAssets, ...shortAssets].some((a) => a.isolated_only);

  const modeBase = state.mode === "practice" ? "PRACTICE ARENA" : "LIVE SOLANA";
  $("slip-mode-badge").textContent = isSquad ? `${modeBase} · ${badge || "SQUAD"}` : modeBase;
  $("slip-title").textContent = `Back ${winnerLabel} over ${rivalLabel}`;

  // Dynamic gross-IM max leverage presets & slider (Phoenix charges initial margin on both sides)
  $("slip-max-lev-hint").textContent = `${isSquad ? "Squad" : "Pair"} max: ${cap}x (${isIso ? "gross margin IM" : cappedBy})`;
  const slider = $("slip-lev-slider");
  slider.max = String(cap);
  slider.value = String(lev);
  $("slip-lev-readout").textContent = `${lev}x`;

  const topPresetVal = cap >= 10 ? 10 : cap;
  const maxBtn = $("slip-lev-max-btn");
  if (maxBtn) {
    const dupPreset = [1, 2, 5].includes(topPresetVal);
    maxBtn.classList.toggle("hidden", dupPreset);
    maxBtn.dataset.lev = String(topPresetVal);
    maxBtn.innerHTML = `<strong class="mono">${topPresetVal}x</strong><span>${cap >= 10 ? "Pro" : "Max"}</span>`;
  }
  document.querySelectorAll("#slip-lev-presets .lev-preset-btn").forEach((btn) => {
    const v = Number(btn.dataset.lev);
    btn.disabled = v > cap;
    btn.classList.toggle("active", !btn.classList.contains("hidden") && v === lev);
  });

  // Honest Practice vs Live Guardrail copy
  if (state.mode === "practice") {
    $("slip-guard-title").textContent = "Auto-Cash-Out Guardrails";
    $("slip-guard-desc").textContent = "Auto-settles on live Phoenix WebSocket ticks.";
  } else {
    $("slip-guard-title").textContent = "In-Tab Price Target Alerts";
    $("slip-guard-desc").textContent = "Alerts you when target hits for 1-click Cash Out (non-custodial — never signs without you).";
  }

  $("slip-winner-chip").innerHTML = `
    ${renderCrestStack(longSyms, "token-crest-xs")}
    <span>LONG ${escapeHtml(longSyms.join(" + "))}</span>
  `;
  $("slip-rival-chip").innerHTML = `
    <span>SHORT ${escapeHtml(shortSyms.join(" + "))}</span>
    ${renderCrestStack(shortSyms, "token-crest-xs")}
  `;

  $("slip-avail-hint").textContent =
    state.mode === "practice"
      ? `Demo stack: ${fmtUsd(state.demoBalance)}`
      : state.walletPubkey
      ? `Phoenix margin: ${fmtUsd(state.phoenixUsdc)}`
      : "Connect wallet to execute";

  // Payoff preview for a 5% relative spread
  const deltaUsd = stake * (0.05 * lev);
  const deltaPct = 5 * lev;
  $("outcome-win-label").textContent = `${winnerLabel} beats ${rivalLabel} by +5%`;
  $("outcome-win-val").textContent = `${fmtSignedUsd(deltaUsd)} (+${deltaPct}%)`;
  $("outcome-crash-val").textContent = `${fmtSignedUsd(deltaUsd)} (Still win)`;
  $("outcome-lose-label").textContent = `${rivalLabel} beats ${winnerLabel} by +5%`;
  $("outcome-lose-val").textContent = `${fmtSignedUsd(-deltaUsd)} (-${deltaPct}%)`;

  const avgLongFund = longAssets.length
    ? longAssets.reduce((s, a) => s + (a.annualized_funding_pct || 0), 0) / longAssets.length
    : 0;
  const avgShortFund = shortAssets.length
    ? shortAssets.reduce((s, a) => s + (a.annualized_funding_pct || 0), 0) / shortAssets.length
    : 0;
  const netFunding = avgShortFund - avgLongFund;
  $("outcome-funding-note").textContent =
    netFunding >= 0.5
      ? `Funding tailwind: holding this ${isSquad ? "squad" : "matchup"} currently pays ~+${netFunding.toFixed(1)}% APR in net perp funding.`
      : netFunding <= -0.5
      ? `Funding cost: holding this ${isSquad ? "squad" : "matchup"} currently costs ~${netFunding.toFixed(1)}% APR in net perp funding.`
      : `Near-zero net funding rate between ${winnerLabel} and ${rivalLabel}.`;

  const sideNotional = stake * lev;
  const lLegUsd = sideNotional / longSyms.length;
  const sLegUsd = sideNotional / shortSyms.length;
  const longLegsTxt = longSyms.map((s) => `Long ${fmtUsd(lLegUsd, 0)} ${s}`).join(" · ");
  const shortLegsTxt = shortSyms.map((s) => `Short ${fmtUsd(sLegUsd, 0)} ${s}`).join(" · ");
  $("slip-legs-summary").textContent = `${longLegsTxt} · ${shortLegsTxt}`;
  const totalLegs = longSyms.length + shortSyms.length;
  $("slip-exec-mode").textContent =
    state.mode === "practice"
      ? `Instant Demo Entry (${isSquad ? `${totalLegs}-Leg Basket` : "Live Phoenix Prices"})`
      : isSquad
      ? !isIso && totalLegs <= 4
        ? `Atomic 1-Tx Phoenix Basket (${totalLegs} Cross-Margin Legs)`
        : `Auto-Packed Phoenix Basket (${totalLegs} Legs)`
      : isIso
      ? "Phoenix Isolated + Cross Pair (650k CU Budget)"
      : "Atomic 1-Tx Phoenix Cross-Margin Pair (650k CU)";

  const tp = Math.max(5, Math.abs(parseFloat($("slip-tp").value) || 25));
  const sl = Math.max(5, Math.abs(parseFloat($("slip-sl").value) || 15));
  const guardOn = $("slip-guard-toggle").checked;
  $("guardrail-inputs").classList.toggle("hidden", !guardOn);
  document.querySelector(".guardrail-tag").textContent = guardOn ? `TP +${tp}% · SL -${sl}%` : "Off";

  const submitBtn = $("slip-submit-btn");
  submitBtn.className = `btn ${corner === "b" ? "btn-corner-b" : "btn-corner-a"} btn-lg btn-full`;
  submitBtn.textContent =
    state.mode === "practice"
      ? `Lock In ${fmtUsdCompact(stake)} ${isSquad ? "Squad" : "Matchup"}`
      : state.walletPubkey
      ? `Sign & Enter ${fmtUsdCompact(stake)} ${isSquad ? "Squad" : "Matchup"}`
      : "Connect Wallet to Enter";

  if ($("slip-dialog")?.open) {
    scheduleSlipClobPreview(false);
  }
}

export function validateSlipStake() {
  const raw = $("slip-stake").value.trim();
  const stake = Number(raw);
  const errEl = $("slip-stake-err");
  if (!raw || !Number.isFinite(stake) || stake < 5 || stake > 10_000_000) {
    errEl.textContent = "Enter a valid stake between $5 and $10,000,000.";
    $("slip-stake").setAttribute("aria-invalid", "true");
    return null;
  }
  if (state.mode === "practice" && stake > state.demoBalance) {
    errEl.textContent = `Exceeds your Demo Stack (${fmtUsd(state.demoBalance)}). Reset or enter a smaller stake.`;
    $("slip-stake").setAttribute("aria-invalid", "true");
    return null;
  }
  errEl.textContent = "";
  $("slip-stake").removeAttribute("aria-invalid");
  return stake;
}

export async function handleSlipSubmit(e) {
  e.preventDefault();
  const stake = validateSlipStake();
  if (!stake) {
    $("slip-stake").focus();
    return;
  }

  const { isSquad, badge } = state.slip;
  const longSyms = state.slip.longSymbols || [state.slip.winner];
  const shortSyms = state.slip.shortSymbols || [state.slip.rival];
  const winnerLabel = state.slip.winnerLabel || state.slip.winner;
  const rivalLabel = state.slip.rivalLabel || state.slip.rival;
  const prices = {};
  for (const s of [...longSyms, ...shortSyms]) {
    const p = state.assetMap.get(s)?.mark_price;
    if (!(p > 0)) {
      showToast(`Live Phoenix price required for ${s} before entering.`);
      return;
    }
    prices[s] = p;
  }
  const leverage = getSlipLeverage();
  const guardEnabled = $("slip-guard-toggle").checked;
  const tpPct = Math.max(5, Math.abs(parseFloat($("slip-tp").value) || 25));
  const slPct = Math.max(5, Math.abs(parseFloat($("slip-sl").value) || 15));

  if (state.mode === "practice") {
    state.demoBalance = Math.round((state.demoBalance - stake) * 100) / 100;
    if (isSquad) {
      state.practicePositions.unshift({
        id: `prac-sq-${Date.now()}`,
        mode: "practice",
        isSquad: true,
        badge: badge || "SQUAD",
        winner: winnerLabel,
        rival: rivalLabel,
        winnerLabel,
        rivalLabel,
        longSymbols: [...longSyms],
        shortSymbols: [...shortSyms],
        entryPrices: prices,
        stake,
        leverage,
        guardEnabled,
        tpPct,
        slPct,
        openedAt: Date.now(),
      });
    } else {
      state.practicePositions.unshift({
        id: `prac-${Date.now()}`,
        mode: "practice",
        winner: longSyms[0],
        rival: shortSyms[0],
        stake,
        leverage,
        entryLongPrice: prices[longSyms[0]],
        entryShortPrice: prices[shortSyms[0]],
        guardEnabled,
        tpPct,
        slPct,
        openedAt: Date.now(),
      });
    }
    persistState();
    renderScoreboard();
    $("slip-dialog").close();
    showToast(`${isSquad ? "Squad" : "Matchup"} live! Backing ${winnerLabel} over ${rivalLabel} (${fmtUsdCompact(stake)} @ ${leverage}x)`);
    $("scoreboard-section").scrollIntoView({ behavior: "smooth", block: "nearest" });
    return;
  }

  // LIVE SOLANA EXECUTION
  if (!state.walletPubkey || !state.walletAdapter) {
    $("slip-dialog").close();
    openWalletDialog();
    return;
  }

  const statusBox = $("slip-tx-status");
  const submitBtn = $("slip-submit-btn");
  submitBtn.disabled = true;
  statusBox.className = "tx-status-box";
  statusBox.textContent = isSquad
    ? `1/3 Packing ${longSyms.length + shortSyms.length}-leg Phoenix Squad basket & running preflight...`
    : `1/3 Building Phoenix pair & running Solana RPC preflight...`;

  try {
    const endpoint = isSquad ? "/api/tx/squad/open" : "/api/tx/matchup/open";
    const reqBody = isSquad
      ? {
          authority: state.walletPubkey,
          long_symbols: longSyms,
          short_symbols: shortSyms,
          stake_usd: stake,
          leverage,
          prices,
          slippage_bps: 150,
          cluster: $("cluster-select").value,
          custom_rpc: $("custom-rpc-input").value,
        }
      : {
          authority: state.walletPubkey,
          long_symbol: longSyms[0],
          short_symbol: shortSyms[0],
          stake_usd: stake,
          leverage,
          long_price: prices[longSyms[0]],
          short_price: prices[shortSyms[0]],
          slippage_bps: 150,
          cluster: $("cluster-select").value,
          custom_rpc: $("custom-rpc-input").value,
        };
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reqBody),
    });
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    if (!Array.isArray(data.txs) || data.txs.length === 0) {
      throw new Error("Server returned no executable transactions.");
    }

    const modeLabel = data.atomic
      ? `Atomic 1-Tx ${isSquad ? "Squad" : "Bundle"}`
      : `${data.txs.length}-Batch Phoenix Basket`;
    const failedLeg = data.txs.find((t) => t.preflight && !t.preflight.ok);
    if (failedLeg) {
      renderSlipPreflightRecovery(statusBox, `${modeLabel} (${failedLeg.label})`, failedLeg.preflight, stake);
      submitBtn.disabled = false;
      return;
    }

    const totalCu = data.txs.reduce((sum, t) => sum + (t.preflight?.units_consumed || 0), 0);
    statusBox.textContent = `2/3 Preflight passed (${modeLabel}${totalCu ? `, ${totalCu.toLocaleString()} CU` : ""}). Approve in ${state.walletName}...`;

    let lastSig = "";
    let sentLegs = 0;
    try {
      for (const leg of data.txs) {
        const bytes = Uint8Array.from(atob(leg.tx_base64), (c) => c.charCodeAt(0));
        lastSig = await signAndSendBytes(bytes);
        sentLegs++;
      }
    } catch (sendErr) {
      if (sentLegs > 0 && !data.atomic) {
        statusBox.className = "tx-status-box err";
        statusBox.textContent = `Warning: Batch 1 submitted, but Batch ${sentLegs + 1} failed: ${humanizeSolanaError(sendErr.message)}. Refreshing live on-chain positions...`;
        await loadTraderState(state.walletPubkey);
        return;
      }
      throw sendErr;
    }

    statusBox.className = "tx-status-box ok";
    statusBox.innerHTML = `<strong>${isSquad ? "Squad" : "Matchup"} submitted on Solana!</strong> <a href="${escapeHtml(explorerUrl("tx", lastSig))}" target="_blank" rel="noreferrer">View on Solscan ↗</a>`;

    const effectiveLev = Number(data.effective_leverage) > 0 ? Number(data.effective_leverage) : leverage;
    if (isSquad) {
      state.livePositions.unshift({
        id: `live-sq-${Date.now()}`,
        mode: "live",
        isSquad: true,
        badge: badge || "SQUAD",
        winner: winnerLabel,
        rival: rivalLabel,
        winnerLabel,
        rivalLabel,
        longSymbols: [...longSyms],
        shortSymbols: [...shortSyms],
        entryPrices: prices,
        legLots: data.leg_lots || {},
        stake,
        leverage: effectiveLev,
        guardEnabled,
        tpPct,
        slPct,
        openedAt: Date.now(),
        sig: lastSig,
      });
    } else {
      state.livePositions.unshift({
        id: `live-${Date.now()}`,
        mode: "live",
        winner: longSyms[0],
        rival: shortSyms[0],
        stake,
        leverage: effectiveLev,
        entryLongPrice: prices[longSyms[0]],
        entryShortPrice: prices[shortSyms[0]],
        longBaseLots: data.long_base_lots,
        shortBaseLots: data.short_base_lots,
        guardEnabled,
        tpPct,
        slPct,
        openedAt: Date.now(),
        sig: lastSig,
      });
    }
    persistState();
    renderScoreboard();
    showToast(`Live ${isSquad ? "squad" : "matchup"} confirmed on Solana: ${winnerLabel} over ${rivalLabel}`);
    const submittedAuthority = state.walletPubkey;
    if (state.walletPubkey === submittedAuthority) {
      loadTraderState(submittedAuthority);
    }
  } catch (err) {
    if (/reject|cancel|declined/i.test(err.message)) {
      statusBox.classList.add("hidden");
    } else {
      statusBox.className = "tx-status-box err";
      statusBox.textContent = humanizeSolanaError(err.message);
    }
  } finally {
    submitBtn.disabled = false;
  }
}

export function renderSlipPreflightRecovery(statusBox, modeLabel, pf, stake) {
  const cluster = $("cluster-select")?.value || "mainnet";
  const isSurfpool = cluster === "surfpool";
  const rawErr = String(pf?.err || "Preflight simulation failed");
  const logs = Array.isArray(pf?.logs) ? pf.logs : [];

  let headline = humanizeSolanaError(rawErr);
  if (/AccountNotFound/i.test(rawErr) && state.solBalance < 0.005) {
    headline = isSurfpool
      ? "Your wallet has 0 SOL on your local Surfpool fork. Click 'Fund Surfpool' below to airdrop 5 SOL + $2,500 test USDC instantly."
      : "Your wallet has 0 SOL on Solana Mainnet to pay transaction fees (or switch to Local Surfpool Fork in Wallet → Network & RPC Settings).";
  } else if (!state.phoenixOnboarded) {
    headline = "Your Phoenix Cross-Margin account isn't activated on this cluster yet. Activate it below in 1 click, then deposit USDC.";
  } else if (/Insufficient|margin|collateral|Custom\(6/i.test(rawErr + logs.join(" "))) {
    headline = `Your Phoenix Cross-Margin account needs USDC margin deposited before entering this ${fmtUsd(stake, 0)} matchup.`;
  }

  const actions = [];
  if (isSurfpool && (state.solBalance < 0.05 || state.walletUsdc < stake)) {
    actions.push(`<button type="button" class="btn btn-volt btn-sm" id="slip-inline-fund">⚡ Fund Surfpool (+5 SOL &amp; $2.5k USDC)</button>`);
  }
  if (!state.phoenixOnboarded) {
    actions.push(`<button type="button" class="btn btn-ink btn-sm" id="slip-inline-onboard">1. Activate Phoenix Account</button>`);
  }
  actions.push(`<button type="button" class="btn btn-outline btn-sm" id="slip-inline-deposit">Deposit ${fmtUsd(Math.max(100, stake), 0)} USDC</button>`);

  const logsHtml = logs.length
    ? `<details style="margin-top:8px"><summary style="cursor:pointer;font-weight:600">Simulation details (${escapeHtml(rawErr)})</summary><pre style="margin:6px 0 0;font-size:10px;white-space:pre-wrap;overflow-x:auto">${escapeHtml(logs.join("\n"))}</pre></details>`
    : `<div class="mono" style="margin-top:6px;font-size:10px;opacity:0.8">Raw RPC error: ${escapeHtml(rawErr)}</div>`;

  statusBox.className = "tx-status-box err";
  statusBox.innerHTML = `
    <div><strong>Preflight (${escapeHtml(modeLabel)}):</strong> ${escapeHtml(headline)}</div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:10px">${actions.join("")}</div>
    ${logsHtml}
  `;

  $("slip-inline-fund")?.addEventListener("click", async (ev) => {
    ev.target.disabled = true;
    await handleFundSurfpool();
    ev.target.disabled = false;
  });
  $("slip-inline-onboard")?.addEventListener("click", async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    btn.textContent = `Approve in ${state.walletName || "wallet"}...`;
    try {
      await handleOnboardPhoenix(statusBox);
    } finally {
      btn.disabled = false;
      btn.textContent = "1. Activate Phoenix Account";
    }
  });
  $("slip-inline-deposit")?.addEventListener("click", () => {
    $("slip-dialog").close();
    openCashDialog("deposit", Math.max(100, Math.ceil(stake)));
  });
}

