// NEON live Scoreboard, Account Health pill, Cash Out, 1-click Flip, and Matchup History modal.
import { state, $, fmtUsd, fmtSignedUsd, fmtUsdCompact, fmtPrice, fmtPct, fmtRelativeTime, truncateAddress, escapeHtml, safeShowModal, showToast, persistState, humanizeSolanaError } from "./state.js";
import { computePositionMetrics, computeSingleLegMetrics, computeCardSpreadBuffer } from "./math.js";
import { openWalletDialog, connectSurfpoolTestWallet, handleOnboardPhoenix, openCashDialog, handleFundSurfpool, signAndSendBytes, loadTraderState } from "./wallet.js";
import { openSlip, openSquadSlip } from "./slip.js";
import { openSharePoster } from "./poster.js";
import { handleFlipMatchup, handleCashOut, handleCloseSingleLeg } from "./actions.js";

export function evaluatePracticeGuardrails() {
  let changed = false;
  const remaining = [];
  for (const pos of state.practicePositions) {
    const m = computePositionMetrics(pos);
    if (pos.guardEnabled) {
      if (pos.tpPct > 0 && m.pnlPct >= pos.tpPct) {
        settlePracticePosition(pos, m, "Auto Take-Profit");
        changed = true;
        continue;
      }
      if (pos.slPct > 0 && m.pnlPct <= -pos.slPct) {
        settlePracticePosition(pos, m, "Auto Stop-Loss");
        changed = true;
        continue;
      }
    }
    remaining.push(pos);
  }
  if (changed) {
    state.practicePositions = remaining;
    persistState();
    renderScoreboard();
  }

  // Honest in-tab price-target alerts for Live Solana positions (only when connected & in Live mode)
  if (state.walletPubkey && state.mode === "live") {
    let alertsChanged = false;
    for (const pos of state.livePositions) {
      if (!pos.guardEnabled || pos.alertFired) continue;
      const m = computePositionMetrics(pos);
      if (pos.tpPct > 0 && m.pnlPct >= pos.tpPct) {
        pos.alertFired = true;
        alertsChanged = true;
        showToast(`Target Hit (+${Number(pos.tpPct)}%): ${pos.winner} over ${pos.rival} is up ${fmtPct(m.pnlPct)}! Click Cash Out to lock it in.`);
      } else if (pos.slPct > 0 && m.pnlPct <= -pos.slPct) {
        pos.alertFired = true;
        alertsChanged = true;
        showToast(`Stop Alert (-${Number(pos.slPct)}%): ${pos.winner} over ${pos.rival} is at ${fmtPct(m.pnlPct)}. Click Cash Out to exit.`);
      }
    }
    if (alertsChanged) persistState();
  }
}


export function updateHealthPillInPlace(liveEquity = 0) {
  const pill = $("health-pill");
  const textEl = $("health-text");
  if (!pill || !textEl) return;

  const isLiveActive =
    state.mode === "live" &&
    state.walletPubkey &&
    state.phoenixOnboarded &&
    (state.livePositions.length > 0 || state.unmatchedOnChainLegs.length > 0);

  if (!isLiveActive) {
    pill.className = "health-pill mono hidden";
    return;
  }

  let grossExposure = 0;
  let maintMarginUsd = 0;
  const addLegMm = (sym, legNotional) => {
    const n = Math.max(0, Number(legNotional || 0));
    grossExposure += n;
    const maxLev = Math.max(1, Number(state.assetMap.get(sym)?.max_leverage || 5));
    maintMarginUsd += n * Math.max(0.025, 0.5 / maxLev);
  };

  for (const pos of state.livePositions) {
    const sideNotional = Math.max(0, Number(pos.stake || 0) * Number(pos.leverage || 1));
    if (pos.isSquad && Array.isArray(pos.longSymbols) && Array.isArray(pos.shortSymbols)) {
      const lu = pos.legUnits || {};
      for (const sym of pos.longSymbols) {
        const mark = state.assetMap.get(sym)?.mark_price || Number(pos.entryPrices?.[sym] || 0);
        const legNotional = Number(lu[sym]) > 0 && mark > 0 ? Number(lu[sym]) * mark : sideNotional / pos.longSymbols.length;
        addLegMm(sym, legNotional);
      }
      for (const sym of pos.shortSymbols) {
        const mark = state.assetMap.get(sym)?.mark_price || Number(pos.entryPrices?.[sym] || 0);
        const legNotional = Number(lu[sym]) > 0 && mark > 0 ? Number(lu[sym]) * mark : sideNotional / pos.shortSymbols.length;
        addLegMm(sym, legNotional);
      }
    } else {
      const markL = state.assetMap.get(pos.winner)?.mark_price || Number(pos.entryLongPrice || 0);
      const markS = state.assetMap.get(pos.rival)?.mark_price || Number(pos.entryShortPrice || 0);
      const longNotional = Number(pos.longUnits) > 0 && markL > 0 ? Number(pos.longUnits) * markL : sideNotional;
      const shortNotional = Number(pos.shortUnits) > 0 && markS > 0 ? Number(pos.shortUnits) * markS : sideNotional;
      addLegMm(pos.winner, longNotional);
      addLegMm(pos.rival, shortNotional);
    }
  }
  for (const leg of state.unmatchedOnChainLegs) {
    const mark = state.assetMap.get(leg.symbol)?.mark_price || Number(leg.entry_price || 0);
    const notional = Number(leg.size_units) > 0 && mark > 0 ? Number(leg.size_units) * mark : Math.max(0, Number(leg.notional_usd || 0));
    addLegMm(leg.symbol, notional);
  }

  const bufferPct =
    liveEquity > 0 ? Math.max(0, Math.min(100, ((liveEquity - maintMarginUsd) / liveEquity) * 100)) : 0;
  let cls = "health-pill mono";
  let status = "Safe";
  if (bufferPct < 20) {
    cls += " risk";
    status = "At Risk";
  } else if (bufferPct < 45) {
    cls += " warn";
    status = "Watch";
  }

  pill.className = cls;
  textEl.textContent = `Account Health: ${status} (${Math.round(bufferPct)}%)`;
  pill.title = `Account-Level Phoenix Cross-Margin (Trader PDA) · Effective Equity: ${fmtUsd(liveEquity)} · Gross Exposure (Long + Short): ${fmtUsd(grossExposure, 0)} · Est. Gross Maint. Margin: ${fmtUsd(maintMarginUsd)}`;
}

export function updateBalancePillInPlace() {
  const isPractice = state.mode === "practice";
  const pill = $("balance-pill");
  const labelEl = $("balance-label");
  const valEl = $("balance-val");
  const deltaEl = $("balance-delta");
  if (!labelEl || !valEl || !deltaEl) return;

  if (isPractice) {
    updateHealthPillInPlace(0);
    const lockedStake = state.practicePositions.reduce((s, p) => s + Number(p.stake || 0), 0);
    const openPnl = state.practicePositions.reduce((s, p) => s + computePositionMetrics(p).pnlUsd, 0);
    if (state.practicePositions.length > 0) {
      const equity = state.demoBalance + lockedStake + openPnl;
      labelEl.textContent = "Demo Equity";
      valEl.textContent = fmtUsd(equity);
      deltaEl.textContent = `${fmtSignedUsd(openPnl)} open`;
      deltaEl.className = `balance-delta mono ${openPnl >= 0 ? "pos" : "neg"}`;
      if (pill) pill.title = `Free stack: ${fmtUsd(state.demoBalance)} · In play: ${fmtUsd(lockedStake)} · Open P&L: ${fmtSignedUsd(openPnl)}`;
    } else {
      labelEl.textContent = "Demo Stack";
      valEl.textContent = fmtUsd(state.demoBalance);
      deltaEl.className = "balance-delta mono hidden";
      if (pill) pill.title = "";
    }
    return;
  }

  if (!state.walletPubkey) {
    updateHealthPillInPlace(0);
    labelEl.textContent = "Live Solana";
    valEl.textContent = "Not Connected";
    deltaEl.className = "balance-delta mono hidden";
    if (pill) pill.title = "";
    return;
  }

  if (!state.phoenixOnboarded) {
    updateHealthPillInPlace(0);
    labelEl.textContent = "Phoenix Account";
    valEl.textContent = "Inactive";
    deltaEl.className = "balance-delta mono hidden";
    if (pill) pill.title = "";
    return;
  }

  const realizedColl = Number(state.phoenixUsdc || 0) + Number(state.isolatedUsdc || 0);
  const pairPnl = state.livePositions.reduce((s, p) => s + computePositionMetrics(p).pnlUsd, 0);
  const singlePnl = state.unmatchedOnChainLegs.reduce((s, l) => s + computeSingleLegMetrics(l).pnlUsd, 0);
  const openPnl = pairPnl + singlePnl;
  const hasOpen = state.livePositions.length > 0 || state.unmatchedOnChainLegs.length > 0;

  if (hasOpen) {
    const liveEquity = realizedColl + openPnl;
    labelEl.textContent = "Phoenix Equity";
    valEl.textContent = fmtUsd(liveEquity);
    deltaEl.textContent = `${fmtSignedUsd(openPnl)} open`;
    deltaEl.className = `balance-delta mono ${openPnl >= 0 ? "pos" : "neg"}`;
    if (pill) {
      pill.title = `Deposited margin: ${fmtUsd(realizedColl)} · Live open P&L: ${fmtSignedUsd(openPnl)} (realizes on Cash Out)`;
    }
    updateHealthPillInPlace(liveEquity);
  } else {
    labelEl.textContent = "Phoenix Margin";
    valEl.textContent = fmtUsd(realizedColl);
    deltaEl.className = "balance-delta mono hidden";
    if (pill) pill.title = `Available cross-margin USDC: ${fmtUsd(state.phoenixUsdc)}`;
    updateHealthPillInPlace(0);
  }
}

export function patchActiveScoreboardInPlace() {
  const positions = state.mode === "practice" ? state.practicePositions : state.livePositions;
  for (const pos of positions) {
    const card = document.querySelector(`[data-ticket-id="${CSS.escape(pos.id)}"]`);
    if (!card) continue;
    const m = computePositionMetrics(pos);
    const winning = m.pnlUsd >= 0;
    const tugW = Math.max(12, Math.min(88, Math.round(50 + m.spreadPct * 4)));

    const usdEl = card.querySelector("[data-live-pnl-usd]");
    const pctEl = card.querySelector("[data-live-pnl-pct]");
    const fillA = card.querySelector(".tug-fill-a");
    const fillB = card.querySelector(".tug-fill-b");
    const longPriceEl = card.querySelector("[data-live-long-price]");
    const longMoveEl = card.querySelector("[data-live-long-move]");
    const shortPriceEl = card.querySelector("[data-live-short-price]");
    const shortMoveEl = card.querySelector("[data-live-short-move]");

    if (usdEl) {
      usdEl.textContent = fmtSignedUsd(m.pnlUsd);
      usdEl.className = `pnl-usd ${winning ? "pos" : "neg"}`;
    }
    if (pctEl) {
      pctEl.textContent = fmtPct(m.pnlPct);
      pctEl.className = `pnl-pct ${winning ? "pos" : "neg"}`;
    }
    if (fillA) fillA.style.width = `${tugW}%`;
    if (fillB) fillB.style.width = `${100 - tugW}%`;
    if (longPriceEl && !pos.isSquad) longPriceEl.textContent = fmtPrice(m.currLong);
    if (longMoveEl) {
      longMoveEl.textContent = fmtPct(m.longMovePct);
      longMoveEl.className = `score-leg-val ${m.longMovePct >= 0 ? "pos" : "neg"}`;
    }
    if (shortPriceEl && !pos.isSquad) shortPriceEl.textContent = fmtPrice(m.currShort);
    if (shortMoveEl) {
      shortMoveEl.textContent = fmtPct(m.shortMovePct);
      shortMoveEl.className = `score-leg-val ${m.shortMovePct <= 0 ? "pos" : "neg"}`;
    }
    const liqEl = card.querySelector("[data-live-liq]");
    if (liqEl) {
      const { buf } = computeCardSpreadBuffer(pos, m);
      liqEl.textContent =
        pos.mode === "live"
          ? `Est. spread cushion: -${buf.toFixed(1)}%`
          : `Liq buffer: -${buf.toFixed(1)}% spread`;
    }
  }

  if (state.mode === "live") {
    for (const leg of state.unmatchedOnChainLegs) {
      const legKey = `leg-${leg.subaccount_index || 0}-${leg.symbol}-${leg.side}`;
      const card = document.querySelector(`[data-single-leg-id="${CSS.escape(legKey)}"]`);
      if (!card) continue;
      const lm = computeSingleLegMetrics(leg);
      const usdEl = card.querySelector("[data-live-pnl-usd]");
      const pctEl = card.querySelector("[data-live-pnl-pct]");
      if (usdEl) {
        usdEl.textContent = fmtSignedUsd(lm.pnlUsd);
        usdEl.className = `pnl-usd ${lm.pnlUsd >= 0 ? "pos" : "neg"}`;
      }
      if (pctEl) {
        pctEl.textContent = fmtPct(lm.dirMove);
        pctEl.className = `pnl-pct ${lm.dirMove >= 0 ? "pos" : "neg"}`;
      }
    }
  }

  updateBalancePillInPlace();
}

export function settlePracticePosition(pos, metrics, reason = "Cashed Out") {
  const payout = Math.max(0, pos.stake + metrics.pnlUsd);
  state.demoBalance = Math.round((state.demoBalance + payout) * 100) / 100;
  state.settledPositions.unshift({
    ...pos,
    closedAt: Date.now(),
    reason,
    pnlUsd: metrics.pnlUsd,
    pnlPct: metrics.pnlPct,
    spreadPct: metrics.spreadPct,
  });
  showToast(`${reason}: ${pos.winner} over ${pos.rival} (${fmtSignedUsd(metrics.pnlUsd)})`);
}

export function renderScoreboard() {
  const isPractice = state.mode === "practice";
  const positions = isPractice ? state.practicePositions : state.livePositions;
  $("nav-active-count").textContent = String(positions.length);

  // Account header strip buttons + live ticking equity
  if (isPractice) {
    $("reset-demo-btn").classList.remove("hidden");
    $("open-deposit-btn").classList.add("hidden");
    $("onboard-inline-btn").classList.add("hidden");
  } else {
    $("reset-demo-btn").classList.add("hidden");
    if (!state.walletPubkey) {
      $("open-deposit-btn").classList.add("hidden");
      $("onboard-inline-btn").classList.add("hidden");
    } else if (!state.phoenixOnboarded) {
      $("open-deposit-btn").classList.add("hidden");
      $("onboard-inline-btn").classList.remove("hidden");
    } else {
      $("open-deposit-btn").classList.remove("hidden");
      $("onboard-inline-btn").classList.add("hidden");
    }
  }
  updateBalancePillInPlace();

  const grid = $("scoreboard-grid");
  const singleLegs = !isPractice && state.walletPubkey ? state.unmatchedOnChainLegs : [];
  if (!positions.length && !singleLegs.length) {
    if (!isPractice) {
      const s1Done = Boolean(state.walletPubkey);
      const s2Done = s1Done && state.phoenixOnboarded;
      const totalMargin = Number(state.phoenixUsdc || 0) + Number(state.isolatedUsdc || 0);
      const s3Done = s2Done && totalMargin >= 5;
      const cluster = $("cluster-select")?.value || "mainnet";
      const isSurfpool = cluster === "surfpool" && state.surfpoolEnabled;

      if (!(s1Done && s2Done && s3Done)) {
        grid.innerHTML = `
          <div class="live-onboard-card">
            <div class="live-onboard-head">
              <div>
                <h3>Get ready for Live Solana matchups</h3>
                <p>Three quick non-custodial steps to trade real Phoenix Cross-Margin pairs in 1 atomic transaction.</p>
              </div>
              <span class="cat-stamp">${s2Done ? "STEP 3 OF 3" : s1Done ? "STEP 2 OF 3" : "STEP 1 OF 3"}</span>
            </div>
            <div class="onboard-steps">
              <div class="onboard-step ${s1Done ? "done" : "active"}">
                <div class="onboard-step-top">
                  <span>1. Connect Solana Wallet</span>
                  <span class="onboard-step-num">${s1Done ? "✓" : "1"}</span>
                </div>
                <p class="onboard-step-desc">${
                  s1Done
                    ? `Connected as ${escapeHtml(state.walletName || "Wallet")} (${escapeHtml(truncateAddress(state.walletPubkey))}).`
                    : "Use Solflare, Phantom, Backpack, or the local Surfpool Test Wallet."
                }</p>
                ${
                  !s1Done
                    ? `<div class="onboard-step-actions">
                        <button type="button" class="btn btn-ink btn-sm" id="onboard-step-connect">Connect Wallet</button>
                        ${state.surfpoolEnabled ? `<button type="button" class="btn btn-volt btn-sm" id="onboard-step-surfpool">⚡ Surfpool Wallet</button>` : ""}
                      </div>`
                    : ""
                }
              </div>

              <div class="onboard-step ${s2Done ? "done" : s1Done ? "active" : ""}">
                <div class="onboard-step-top">
                  <span>2. Activate Phoenix Account</span>
                  <span class="onboard-step-num">${s2Done ? "✓" : "2"}</span>
                </div>
                <p class="onboard-step-desc">${
                  s2Done
                    ? "Your personal Phoenix Cross-Margin Trader PDA is active on-chain."
                    : "One-time registration creates your non-custodial Phoenix Cross-Margin PDA."
                }</p>
                ${
                  s1Done && !s2Done
                    ? `<div class="onboard-step-actions">
                        <button type="button" class="btn btn-ink btn-sm" id="onboard-step-activate">Activate Phoenix</button>
                        ${isSurfpool && state.solBalance < 0.05 ? `<button type="button" class="btn btn-volt btn-sm" id="onboard-step-fund">⚡ Fund Surfpool</button>` : ""}
                      </div>`
                    : ""
                }
              </div>

              <div class="onboard-step ${s3Done ? "done" : s2Done ? "active" : ""}">
                <div class="onboard-step-top">
                  <span>3. Deposit USDC Margin</span>
                  <span class="onboard-step-num">${s3Done ? "✓" : "3"}</span>
                </div>
                <p class="onboard-step-desc">${
                  s3Done
                    ? `${fmtUsd(totalMargin)} USDC ready inside Phoenix.`
                    : `Deposit USDC from your wallet (${fmtUsd(state.walletUsdc)} available) to back rivalries.`
                }</p>
                ${
                  s2Done && !s3Done
                    ? `<div class="onboard-step-actions">
                        <button type="button" class="btn btn-ink btn-sm" id="onboard-step-deposit">Deposit USDC</button>
                        ${isSurfpool && state.walletUsdc < 50 ? `<button type="button" class="btn btn-volt btn-sm" id="onboard-step-fund2">⚡ Fund Surfpool</button>` : ""}
                      </div>`
                    : ""
                }
              </div>
            </div>
          </div>`;

        $("onboard-step-connect")?.addEventListener("click", openWalletDialog);
        $("onboard-step-surfpool")?.addEventListener("click", () => connectSurfpoolTestWallet(false));
        $("onboard-step-activate")?.addEventListener("click", () => handleOnboardPhoenix(null));
        $("onboard-step-deposit")?.addEventListener("click", () => openCashDialog("deposit"));
        $("onboard-step-fund")?.addEventListener("click", handleFundSurfpool);
        $("onboard-step-fund2")?.addEventListener("click", handleFundSurfpool);
      } else {
        grid.innerHTML = `
          <div class="scoreboard-empty">
            <div>
              <h3>Phoenix Margin ready (${fmtUsd(totalMargin)})</h3>
              <p>Your account is active and funded. Pick any rivalry below to enter an atomic Long + Short Phoenix matchup.</p>
            </div>
            <a href="#arenas-section" class="btn btn-ink">Pick a Rivalry ↓</a>
          </div>`;
      }
    } else {
      grid.innerHTML = `
        <div class="scoreboard-empty">
          <div>
            <h3>No active practice matchups yet</h3>
            <p>You have ${fmtUsd(state.demoBalance)} in Demo USDC running on live Phoenix prices. Back any rivalry to watch the scoreboard tick.</p>
          </div>
          <a href="#arenas-section" class="btn btn-ink">Pick a Rivalry ↓</a>
        </div>`;
    }
  } else {
    const pairCardsHtml = positions
      .map((pos) => {
        const m = computePositionMetrics(pos);
        const winning = m.pnlUsd >= 0;
        const tugW = Math.max(12, Math.min(88, Math.round(50 + m.spreadPct * 4)));
        const levNum = Number(pos.leverage || 1);
        const tpNum = Number(pos.tpPct || 25);
        const slNum = Number(pos.slPct || 15);
        const isClosing = state.closingIds.has(pos.id);
        const { buf: liqBuf } = computeCardSpreadBuffer(pos, m);
        const liqLabel =
          pos.mode === "live"
            ? `Est. spread cushion: -${liqBuf.toFixed(1)}%`
            : `Liq buffer: -${liqBuf.toFixed(1)}% spread`;
        const liqTitle =
          pos.mode === "live"
            ? "Estimated standalone spread drop to gross maintenance margin. Live liquidation is account-wide across your Phoenix Trader PDA (Effective Collateral < Total Maint. Margin)."
            : "Estimated spread drop to maintenance margin in Practice Mode.";
        const isSquad = Boolean(pos.isSquad);
        const winDisplay = pos.winnerLabel || pos.winner;
        const rivDisplay = pos.rivalLabel || pos.rival;
        const longHead = isSquad ? `LONG ${(pos.longSymbols || []).join(" + ")}` : `LONG ${pos.winner}`;
        const shortHead = isSquad ? `SHORT ${(pos.shortSymbols || []).join(" + ")}` : `SHORT ${pos.rival}`;
        const longPriceText = isSquad ? "Basket" : fmtPrice(m.currLong);
        const shortPriceText = isSquad ? "Basket" : fmtPrice(m.currShort);
        const subMeta = pos.externalSync
          ? `${fmtUsd(pos.stake, 0)} est. margin · Live Solana`
          : `${fmtUsd(pos.stake, 0)} stake · ${levNum}x · ${isSquad ? (pos.badge || "Squad") + " · " : ""}${pos.mode === "live" ? "Live Solana" : "Practice"}`;
        return `
          <article class="active-ticket" data-ticket-id="${escapeHtml(pos.id)}">
            <div class="active-ticket-top">
              <div>
                <div class="active-title">
                  Backed <span style="color:var(--corner-a)">${escapeHtml(winDisplay)}</span>
                  <span class="serif-accent">over</span>
                  <span style="color:var(--corner-b)">${escapeHtml(rivDisplay)}</span>
                </div>
                <div class="active-sub">${subMeta} · <span class="mono liq-chip" data-live-liq title="${escapeHtml(liqTitle)}">${liqLabel}</span></div>
              </div>
              <div class="pnl-badge mono">
                <div class="pnl-usd ${winning ? "pos" : "neg"}" data-live-pnl-usd>${fmtSignedUsd(m.pnlUsd)}</div>
                <div class="pnl-pct ${winning ? "pos" : "neg"}" data-live-pnl-pct>${fmtPct(m.pnlPct)}</div>
              </div>
            </div>

            <div class="tug-track light" aria-hidden="true">
              <div class="tug-fill-a" style="width:${tugW}%"></div>
              <div class="tug-fill-b" style="width:${100 - tugW}%"></div>
            </div>

            <div class="score-legs-row mono">
              <div class="score-leg-box">
                <div class="score-leg-head"><span>${escapeHtml(longHead)}</span><span data-live-long-price>${escapeHtml(longPriceText)}</span></div>
                <div class="score-leg-val ${m.longMovePct >= 0 ? "pos" : "neg"}" data-live-long-move>${fmtPct(m.longMovePct)}</div>
              </div>
              <div class="score-leg-box">
                <div class="score-leg-head"><span>${escapeHtml(shortHead)}</span><span data-live-short-price>${escapeHtml(shortPriceText)}</span></div>
                <div class="score-leg-val ${m.shortMovePct <= 0 ? "pos" : "neg"}" data-live-short-move>${fmtPct(m.shortMovePct)}</div>
              </div>
            </div>

            <div class="active-ticket-foot">
              ${
                pos.guardEnabled
                  ? `<span class="guard-chip">${pos.mode === "live" ? "Alert" : "Guard"}: TP +${tpNum}% · SL -${slNum}%</span>`
                  : `<span class="guard-chip">${pos.mode === "live" ? "On-Chain · Cash Out anytime" : "Manual exit"}</span>`
              }
              <div class="active-ticket-btns">
                <button type="button" class="btn btn-outline btn-xs" data-add-id="${escapeHtml(pos.id)}" title="Add stake to this matchup" ${isClosing ? "disabled" : ""}>+ Add</button>
                <button type="button" class="btn btn-outline btn-xs" data-flip-id="${escapeHtml(pos.id)}" title="Close and reverse sides" ${isClosing ? "disabled" : ""}>⇄ Flip</button>
                <button type="button" class="btn btn-outline btn-xs" data-poster-id="${escapeHtml(pos.id)}">Poster</button>
                <button type="button" class="btn btn-ink btn-sm" data-cashout-id="${escapeHtml(pos.id)}" ${isClosing ? "disabled" : ""}>${isClosing ? "Working..." : "Cash Out"}</button>
              </div>
            </div>
          </article>`;
      })
      .join("");

    const singleCardsHtml = singleLegs
      .map((leg) => {
        const legKey = `leg-${leg.subaccount_index || 0}-${leg.symbol}-${leg.side}`;
        const asset = state.assetMap.get(leg.symbol);
        const currPrice = asset?.mark_price || leg.entry_price || 0;
        const entryPrice = leg.entry_price || currPrice || 1;
        const rawMove = entryPrice > 0 ? ((currPrice - entryPrice) / entryPrice) * 100 : 0;
        const dirMove = leg.side === "long" ? rawMove : -rawMove;
        const pnlUsd = (leg.notional_usd || 0) * (dirMove / 100);
        const isClosing = state.closingIds.has(legKey);
        return `
          <article class="active-ticket" data-single-leg-id="${escapeHtml(legKey)}">
            <div class="active-ticket-top">
              <div>
                <div class="active-title">
                  <span style="color:${leg.side === "long" ? "var(--corner-a)" : "var(--corner-b)"}">${leg.side === "long" ? "LONG" : "SHORT"} ${escapeHtml(leg.symbol)}</span>
                  ${leg.isolated ? `<span class="iso-badge" style="vertical-align:middle">ISO</span>` : ""}
                </div>
                <div class="active-sub">Open on-chain leg · ${fmtUsd(leg.notional_usd || 0, 2)} notional · ${leg.isolated ? `Isolated #${Number(leg.subaccount_index)}` : "Cross-Margin"}</div>
              </div>
              <div class="pnl-badge mono">
                <div class="pnl-usd ${pnlUsd >= 0 ? "pos" : "neg"}" data-live-pnl-usd>${fmtSignedUsd(pnlUsd)}</div>
                <div class="pnl-pct ${dirMove >= 0 ? "pos" : "neg"}" data-live-pnl-pct>${fmtPct(dirMove)}</div>
              </div>
            </div>
            <div class="active-ticket-foot">
              <span class="guard-chip">Unpaired Phoenix Position · Reduce-Only Close</span>
              <div class="active-ticket-btns">
                <button type="button" class="btn btn-ink btn-sm" data-close-leg="${escapeHtml(legKey)}" ${isClosing ? "disabled" : ""}>${isClosing ? "Closing..." : "Close Leg"}</button>
              </div>
            </div>
          </article>`;
      })
      .join("");

    grid.innerHTML = pairCardsHtml + singleCardsHtml;

    grid.querySelectorAll("[data-cashout-id]").forEach((btn) => {
      btn.addEventListener("click", () => handleCashOut(btn.dataset.cashoutId));
    });
    grid.querySelectorAll("[data-add-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pos = positions.find((p) => p.id === btn.dataset.addId);
        if (!pos) return;
        if (pos.isSquad) {
          openSquadSlip(
            pos.longSymbols,
            pos.shortSymbols,
            pos.winnerLabel || pos.winner,
            pos.rivalLabel || pos.rival,
            "a",
            pos.badge || "SQUAD",
            { leverage: pos.leverage, stake: pos.stake }
          );
        } else {
          openSlip(pos.winner, pos.rival, "a", { leverage: pos.leverage, stake: pos.stake });
        }
      });
    });
    grid.querySelectorAll("[data-flip-id]").forEach((btn) => {
      btn.addEventListener("click", () => handleFlipMatchup(btn.dataset.flipId));
    });
    grid.querySelectorAll("[data-close-leg]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const leg = singleLegs.find(
          (l) => `leg-${l.subaccount_index || 0}-${l.symbol}-${l.side}` === btn.dataset.closeLeg
        );
        if (leg) handleCloseSingleLeg(leg, btn.dataset.closeLeg);
      });
    });
    grid.querySelectorAll("[data-poster-id]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pos = positions.find((p) => p.id === btn.dataset.posterId);
        if (!pos) return;
        const m = computePositionMetrics(pos);
        openSharePoster({
          left: pos.winner,
          right: pos.rival,
          headline: `Backed ${pos.winner} over ${pos.rival}`,
          subline: `${fmtUsd(pos.stake, 0)} at ${Number(pos.leverage || 1)}x · Spread ${fmtPct(m.spreadPct)}`,
          metric: `${fmtSignedUsd(m.pnlUsd)} (${fmtPct(m.pnlPct)})`,
          positive: m.pnlUsd >= 0,
        });
      });
    });
  }

  // Compact History trigger pill in Scoreboard header (scales cleanly to 50+ trades in modal)
  const histBtn = $("open-history-btn");
  const histBadge = $("history-btn-badge");
  if (histBtn && histBadge) {
    if (state.settledPositions.length > 0) {
      const wins = state.settledPositions.filter((s) => Number(s.pnlUsd || 0) >= 0).length;
      const losses = state.settledPositions.length - wins;
      histBadge.textContent = `${wins}W-${losses}L`;
      histBtn.classList.remove("hidden");
    } else {
      histBtn.classList.add("hidden");
    }
  }
  if ($("history-dialog")?.open) {
    renderHistoryModal();
  }
}


export function openHistoryDialog() {
  renderHistoryModal();
  safeShowModal($("history-dialog"));
}

export function renderHistoryModal() {
  const all = state.settledPositions || [];
  const wins = all.filter((s) => Number(s.pnlUsd || 0) >= 0).length;
  const losses = all.length - wins;
  const winRate = all.length > 0 ? Math.round((wins / all.length) * 100) : 0;
  const netPnl = all.reduce((sum, s) => sum + Number(s.pnlUsd || 0), 0);

  $("history-stat-record").textContent = `${wins}W-${losses}L`;
  $("history-stat-winrate").textContent = `${winRate}%`;
  const pnlEl = $("history-stat-pnl");
  pnlEl.textContent = fmtSignedUsd(netPnl);
  pnlEl.className = `mono ${netPnl >= 0 ? "pos" : "neg"}`;

  const filtered = all.filter((s) => {
    if (state.historyFilter === "wins") return Number(s.pnlUsd || 0) >= 0;
    if (state.historyFilter === "losses") return Number(s.pnlUsd || 0) < 0;
    return true;
  });

  const ledger = $("history-ledger");
  if (!filtered.length) {
    ledger.innerHTML = `<div class="history-empty">No ${state.historyFilter === "all" ? "completed" : state.historyFilter} matchups yet.</div>`;
    return;
  }

  ledger.innerHTML = filtered
    .map((s, idx) => {
      const pnlUsd = Number(s.pnlUsd || 0);
      const pnlPct = Number(s.pnlPct || 0);
      const modeTag = s.mode === "live" ? "Live" : "Practice";
      const timeStr = fmtRelativeTime(s.closedAt);
      return `
        <div class="history-row">
          <div class="history-row-main">
            <div class="history-row-title">
              <span style="color:var(--corner-a)">${escapeHtml(s.winner)}</span>
              <span class="serif-accent">over</span>
              <span style="color:var(--corner-b)">${escapeHtml(s.rival)}</span>
            </div>
            <div class="history-row-meta">
              ${fmtUsd(s.stake || 0, 0)} · ${Number(s.leverage || 1)}x · ${modeTag} · ${escapeHtml(s.reason || "Settled")}${timeStr ? ` · ${timeStr}` : ""}
            </div>
          </div>
          <div class="history-row-right">
            <div class="history-row-pnl mono ${pnlUsd >= 0 ? "pos" : "neg"}">
              <div><strong>${fmtSignedUsd(pnlUsd)}</strong></div>
              <div style="font-size:11px">${fmtPct(pnlPct)}</div>
            </div>
            <button type="button" class="btn btn-outline btn-xs" data-hist-poster="${idx}">Poster</button>
          </div>
        </div>`;
    })
    .join("");

  ledger.querySelectorAll("[data-hist-poster]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const s = filtered[Number(btn.dataset.histPoster)];
      if (!s) return;
      $("history-dialog").close();
      openSharePoster({
        left: s.winner,
        right: s.rival,
        headline: `Backed ${s.winner} over ${s.rival}`,
        subline: `${fmtUsd(s.stake || 0, 0)} at ${Number(s.leverage || 1)}x · ${s.reason || "Settled"}`,
        metric: `${fmtSignedUsd(s.pnlUsd)} (${fmtPct(s.pnlPct)})`,
        positive: Number(s.pnlUsd || 0) >= 0,
      });
    });
  });
}

