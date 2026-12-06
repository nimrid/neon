// NEON application bootstrap, Phoenix WebSocket price stream, and global DOM event wiring.
import { state, $, fmtPrice, fmtPct, fmtUsd, escapeHtml, showToast, explorerUrl, loadScopedLivePositions, loadPersistedState, persistState, initDialogFallbacks, safeShowModal } from "./state.js";
import { initWalletDiscovery, openWalletDialog, disconnectWallet, handleOnboardPhoenix, openCashDialog, updateCashDialogUI, handleDepositSubmit, handleFundSurfpool, loadTraderState, updateHeaderStatusPill, connectSurfpoolTestWallet } from "./wallet.js";
import { getSpotlightPool, scheduleSpotlightAdvance, syncSpotlightAutoControls, pauseSpotlightAuto, renderSpotlight, renderSquadsGrid, renderArenasGrid, renderForge, bindForgePicker } from "./arena.js";
import { renderTapeModal, openTapeDialog } from "./charts.js";
import { evaluatePracticeGuardrails, patchActiveScoreboardInPlace, renderScoreboard, openHistoryDialog, renderHistoryModal } from "./scoreboard.js";
import { openSlip, openSquadSlip, setSlipLeverage, updateSlipUI, validateSlipStake, handleSlipSubmit } from "./slip.js";
import { openSharePoster, posterCanvasToBlob, buildShareUrl } from "./poster.js";

export function flashElement(el, dir) {
  if (!el || !dir) return;
  const prevTimer = state.tickTimers.get(el);
  if (prevTimer) clearTimeout(prevTimer);
  el.classList.remove("tick-up", "tick-down");
  // Force reflow only when changing direction cleanly
  void el.offsetWidth;
  el.classList.add(dir > 0 ? "tick-up" : "tick-down");
  const timer = setTimeout(() => {
    el.classList.remove("tick-up", "tick-down");
  }, 320);
  state.tickTimers.set(el, timer);
}

export function applyLiveMids(mids, animate = true) {
  if (!mids || typeof mids !== "object") return;
  const changedSyms = new Map();

  for (const [sym, newPrice] of Object.entries(mids)) {
    const p = Number(newPrice);
    if (!Number.isFinite(p) || p <= 0) continue;
    const asset = state.assetMap.get(sym);
    if (!asset) continue;
    const oldPrice = asset.mark_price;
    if (oldPrice > 0 && Math.abs(p - oldPrice) <= oldPrice * 1e-7) continue;
    state.wsUpdatedSyms.add(sym);
    const dir = oldPrice > 0 ? (p > oldPrice ? 1 : -1) : 0;
    asset.mark_price = p;
    if (asset.prev_day_mark_price > 0) {
      asset.change_24h_pct = ((p - asset.prev_day_mark_price) / asset.prev_day_mark_price) * 100;
    }
    changedSyms.set(sym, { price: p, chg: asset.change_24h_pct, dir });
  }

  if (changedSyms.size === 0) return;

  // Sync curated matchup objects
  for (const m of state.curated) {
    const lu = changedSyms.get(m.left.symbol);
    const ru = changedSyms.get(m.right.symbol);
    if (lu) {
      m.left.mark_price = lu.price;
      m.left.change_24h_pct = lu.chg;
    }
    if (ru) {
      m.right.mark_price = ru.price;
      m.right.change_24h_pct = ru.chg;
    }
    if (lu || ru) {
      m.spread_24h_pct = m.left.change_24h_pct - m.right.change_24h_pct;
      const clamped = Math.max(-10, Math.min(10, m.spread_24h_pct));
      const leftW = Math.round(50 + clamped * 3.5);
      const rightW = 100 - leftW;
      document.querySelectorAll(`[data-tug-card="${CSS.escape(m.id)}"]`).forEach((wrap) => {
        const fa = wrap.querySelector(".tug-fill-a");
        const fb = wrap.querySelector(".tug-fill-b");
        if (fa) fa.style.width = `${leftW}%`;
        if (fb) fb.style.width = `${rightW}%`;
        const lblA = wrap.querySelector("[data-tug-left-pct]");
        const lblB = wrap.querySelector("[data-tug-right-pct]");
        const lblMid = wrap.querySelector("[data-tug-mid]");
        if (lblA) lblA.textContent = `${m.left.symbol} ${leftW}%`;
        if (lblB) lblB.textContent = `${rightW}% ${m.right.symbol}`;
        if (lblMid) {
          const leader = m.spread_24h_pct >= 0 ? m.left.symbol : m.right.symbol;
          lblMid.textContent =
            lblMid.dataset.tugMid === "compact"
              ? `${leader} +${Math.abs(m.spread_24h_pct).toFixed(2)}% (24h)`
              : `24h Spread: ${leader} +${Math.abs(m.spread_24h_pct).toFixed(2)}%`;
        }
      });
    }
  }

  // Sync Squad Battles (1v2 & 2v2 baskets) live on WS ticks
  for (const sq of state.squads) {
    let touched = false;
    for (const a of sq.left.assets) {
      const u = changedSyms.get(a.symbol);
      if (u) {
        a.mark_price = u.price;
        a.change_24h_pct = u.chg;
        touched = true;
      }
    }
    for (const a of sq.right.assets) {
      const u = changedSyms.get(a.symbol);
      if (u) {
        a.mark_price = u.price;
        a.change_24h_pct = u.chg;
        touched = true;
      }
    }
    if (touched) {
      sq.left.avg_change_24h_pct =
        sq.left.assets.reduce((s, a) => s + a.change_24h_pct, 0) / sq.left.assets.length;
      sq.right.avg_change_24h_pct =
        sq.right.assets.reduce((s, a) => s + a.change_24h_pct, 0) / sq.right.assets.length;
      sq.spread_24h_pct = sq.left.avg_change_24h_pct - sq.right.avg_change_24h_pct;
      const clamped = Math.max(-10, Math.min(10, sq.spread_24h_pct));
      const leftW = Math.round(50 + clamped * 3.5);
      const rightW = 100 - leftW;
      document.querySelectorAll(`[data-tug-card="${CSS.escape(sq.id)}"]`).forEach((wrap) => {
        const fa = wrap.querySelector(".tug-fill-a");
        const fb = wrap.querySelector(".tug-fill-b");
        if (fa) fa.style.width = `${leftW}%`;
        if (fb) fb.style.width = `${rightW}%`;
        const lblMid = wrap.querySelector("[data-tug-mid]");
        if (lblMid) {
          const leader = sq.spread_24h_pct >= 0 ? sq.left.name : sq.right.name;
          lblMid.textContent = `${leader} +${Math.abs(sq.spread_24h_pct).toFixed(2)}% (24h)`;
        }
        const chgL = wrap.querySelector("[data-squad-chg-left]");
        const chgR = wrap.querySelector("[data-squad-chg-right]");
        if (chgL) {
          chgL.textContent = fmtPct(sq.left.avg_change_24h_pct, 1);
          chgL.className = sq.left.avg_change_24h_pct >= 0 ? "pos" : "neg";
        }
        if (chgR) {
          chgR.textContent = fmtPct(sq.right.avg_change_24h_pct, 1);
          chgR.className = sq.right.avg_change_24h_pct >= 0 ? "pos" : "neg";
        }
      });
    }
  }

  // Patch every visible price & 24h change node in-place with directional flash
  for (const [sym, info] of changedSyms.entries()) {
    const priceText = fmtPrice(info.price);
    document.querySelectorAll(`[data-live-price="${CSS.escape(sym)}"]`).forEach((el) => {
      if (el.textContent !== priceText) {
        el.textContent = priceText;
        if (animate && info.dir !== 0) flashElement(el, info.dir);
      }
    });
    document.querySelectorAll(`[data-live-chg="${CSS.escape(sym)}"]`).forEach((el) => {
      const digits = el.dataset.chgDigits ? Number(el.dataset.chgDigits) : 2;
      el.textContent = fmtPct(info.chg, digits);
      if (el.dataset.darkChg === "1") {
        el.style.color = info.chg >= 0 ? "#34e08c" : "#ff6b7a";
      } else {
        el.className = info.chg >= 0 ? "pos" : "neg";
      }
    });
  }

  // Live-tick Scoreboard P&L & Auto-Guardrails on every WebSocket update!
  evaluatePracticeGuardrails();
  patchActiveScoreboardInPlace();
}

export function connectPriceStream() {
  if (state.priceWs) {
    try {
      state.priceWs.close();
    } catch {}
  }
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws/prices`);
  state.priceWs = ws;

  ws.onopen = () => {
    state.wsConnected = true;
    state.wsBackoffMs = 1000;
    updateHeaderStatusPill();
  };

  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.mids) {
        applyLiveMids(msg.mids, msg.type !== "snapshot");
      }
    } catch {}
  };

  ws.onclose = () => {
    state.wsConnected = false;
    updateHeaderStatusPill();
    const wait = state.wsBackoffMs + Math.floor(Math.random() * 600);
    state.wsBackoffMs = Math.min(30000, state.wsBackoffMs * 2);
    setTimeout(() => {
      if (state.priceWs === ws) connectPriceStream();
    }, wait);
  };

  ws.onerror = () => {
    try {
      ws.close();
    } catch {}
  };
}

/* ================= DATA LOADING ================= */
export async function loadMatchups(silent = false) {
  try {
    const res = await fetch("/api/matchups");
    if (!res.ok) throw new Error(`Server responded ${res.status}`);
    const data = await res.json();
    state.surfpoolEnabled = data.surfpool_enabled !== false;
    const surfOpt = $("cluster-select")?.querySelector('option[value="surfpool"]');
    if (surfOpt) surfOpt.hidden = !state.surfpoolEnabled;

    const prevMap = state.assetMap;
    const nextAssets = data.assets || [];
    // During silent background refreshes while WS is connected, preserve fresher live WS prices
    if (silent && state.wsConnected && state.wsUpdatedSyms.size > 0) {
      for (const a of nextAssets) {
        const prev = prevMap.get(a.symbol);
        if (prev && state.wsUpdatedSyms.has(a.symbol) && prev.mark_price > 0) {
          a.mark_price = prev.mark_price;
          if (a.prev_day_mark_price > 0) {
            a.change_24h_pct = ((a.mark_price - a.prev_day_mark_price) / a.prev_day_mark_price) * 100;
          }
        }
      }
    }
    const nextMap = new Map(nextAssets.map((a) => [a.symbol, a]));
    const nextCurated = data.curated || [];
    if (silent && state.wsConnected && state.wsUpdatedSyms.size > 0) {
      for (const m of nextCurated) {
        const la = nextMap.get(m.left.symbol);
        const ra = nextMap.get(m.right.symbol);
        if (la) {
          m.left.mark_price = la.mark_price;
          m.left.change_24h_pct = la.change_24h_pct;
        }
        if (ra) {
          m.right.mark_price = ra.mark_price;
          m.right.change_24h_pct = ra.change_24h_pct;
        }
        m.spread_24h_pct = m.left.change_24h_pct - m.right.change_24h_pct;
      }
    }
    state.curated = nextCurated;
    state.squads = data.squads || [];
    state.assets = nextAssets;
    state.assetMap = nextMap;

    updateHeaderStatusPill();

    // Ensure Forge selections exist in live asset catalog without clobbering a valid side
    const leftValid = state.assetMap.has(state.forgeLeft);
    const rightValid = state.assetMap.has(state.forgeRight);
    if (!leftValid && state.assets.length) {
      state.forgeLeft =
        state.assets.find((a) => !rightValid || a.symbol !== state.forgeRight)?.symbol ||
        state.assets[0].symbol;
    }
    if (!rightValid && state.assets.length >= 2) {
      state.forgeRight =
        state.assets.find((a) => a.symbol !== state.forgeLeft)?.symbol || state.assets[1].symbol;
    }
    if (state.forgeLeft === state.forgeRight && state.assets.length >= 2) {
      state.forgeRight = state.assets.find((a) => a.symbol !== state.forgeLeft)?.symbol || "ETH";
    }

    evaluatePracticeGuardrails();
    if (!silent) {
      renderSpotlight();
      renderSquadsGrid();
      renderArenasGrid();
      renderForge();
      renderScoreboard();
    } else {
      // Patch live P&L numbers in-place during background polls so buttons/focus never detach mid-click
      patchActiveScoreboardInPlace();
    }
  } catch (err) {
    if (!silent) {
      $("asset-count-pill").innerHTML = `<span>Phoenix feed retrying...</span>`;
      $("arenas-grid").innerHTML = `
        <div class="scoreboard-empty">
          <div>
            <h3>Could not reach Phoenix live feed</h3>
            <p>${escapeHtml(err.message)}</p>
          </div>
          <button type="button" class="btn btn-ink" id="retry-load-btn">Retry Feed</button>
        </div>`;
      $("retry-load-btn")?.addEventListener("click", () => loadMatchups(false));
    }
  }
}


/* ================= MODE SWITCHING & EVENTS ================= */
export function setMode(mode) {
  state.mode = mode;
  $("mode-practice-btn").classList.toggle("active", mode === "practice");
  $("mode-practice-btn").setAttribute("aria-pressed", String(mode === "practice"));
  $("mode-live-btn").classList.toggle("active", mode === "live");
  $("mode-live-btn").setAttribute("aria-pressed", String(mode === "live"));
  renderScoreboard();
  if ($("slip-dialog").open) updateSlipUI();
  showToast(mode === "practice" ? "Practice Mode: $1k Demo Stack on live Phoenix prices" : "Live Solana Mode: real Phoenix Cross-Margin execution");
}

export function bindEvents() {
  // Mode switcher
  $("mode-practice-btn").addEventListener("click", () => setMode("practice"));
  $("mode-live-btn").addEventListener("click", () => setMode("live"));

  // Nav active state
  document.querySelectorAll(".nav-link").forEach((link) => {
    link.addEventListener("click", () => {
      document.querySelectorAll(".nav-link").forEach((l) => l.classList.remove("active"));
      link.classList.add("active");
    });
  });

  // Category filters & search
  $("category-filters").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-cat]");
    if (!btn) return;
    $("category-filters").querySelectorAll(".pill").forEach((p) => {
      p.classList.remove("active");
      p.setAttribute("aria-pressed", "false");
    });
    btn.classList.add("active");
    btn.setAttribute("aria-pressed", "true");
    state.category = btn.dataset.cat;
    renderSquadsGrid();
    renderArenasGrid();
  });

  $("arena-search").addEventListener("input", (e) => {
    state.search = e.target.value.trim().toLowerCase();
    renderSquadsGrid();
    renderArenasGrid();
  });

  // Forge controls
  bindForgePicker("left");
  bindForgePicker("right");

  $("forge-swap-btn").addEventListener("click", () => {
    [state.forgeLeft, state.forgeRight] = [state.forgeRight, state.forgeLeft];
    persistState();
    renderForge();
  });

  $("forge-random-btn").addEventListener("click", () => {
    if (state.assets.length < 2) return;
    const pool = state.assets.slice(0, Math.min(45, state.assets.length));
    const i = Math.floor(Math.random() * pool.length);
    let j = Math.floor(Math.random() * pool.length);
    if (j === i) j = (i + 1) % pool.length;
    state.forgeLeft = pool[i].symbol;
    state.forgeRight = pool[j].symbol;
    persistState();
    renderForge();
    showToast(`New rivalry: ${state.forgeLeft} vs. ${state.forgeRight}`);
  });

  $("forge-share-btn").addEventListener("click", async () => {
    const link = buildShareUrl(state.forgeLeft, state.forgeRight);
    try {
      await navigator.clipboard.writeText(link);
      showToast(`Copied link for ${state.forgeLeft} vs. ${state.forgeRight}`);
    } catch {
      showToast(link);
    }
  });

  $("forge-back-left-btn").addEventListener("click", () => openSlip(state.forgeLeft, state.forgeRight, "a"));
  $("forge-back-right-btn").addEventListener("click", () => openSlip(state.forgeRight, state.forgeLeft, "b"));

  document.querySelectorAll("[data-forge-tf]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.forgeTf = btn.dataset.forgeTf;
      document.querySelectorAll("[data-forge-tf]").forEach((b) => {
        const active = b.dataset.forgeTf === state.forgeTf;
        b.classList.toggle("active", active);
        b.setAttribute("aria-pressed", String(active));
      });
      renderForge();
    });
  });

  // Scoreboard controls
  $("reset-demo-btn").addEventListener("click", () => {
    state.demoBalance = 1000;
    state.practicePositions = [];
    persistState();
    renderScoreboard();
    showToast("Demo stack reset to $1,000.00");
  });

  $("open-deposit-btn").addEventListener("click", () => openCashDialog("deposit"));
  $("onboard-inline-btn").addEventListener("click", () => handleOnboardPhoenix(null));

  // Slip dialog controls
  $("close-slip-btn").addEventListener("click", () => $("slip-dialog").close());
  $("slip-flip-btn").addEventListener("click", () => {
    state.slip = {
      ...state.slip,
      winner: state.slip.rival,
      rival: state.slip.winner,
      winnerLabel: state.slip.rivalLabel || state.slip.rival,
      rivalLabel: state.slip.winnerLabel || state.slip.winner,
      longSymbols: [...(state.slip.shortSymbols || [state.slip.rival])],
      shortSymbols: [...(state.slip.longSymbols || [state.slip.winner])],
      corner: state.slip.corner === "a" ? "b" : "a",
    };
    $("slip-tx-status").className = "tx-status-box hidden";
    updateSlipUI();
  });

  $("slip-stake").addEventListener("input", () => {
    $("slip-stake-err").textContent = "";
    $("slip-stake").removeAttribute("aria-invalid");
    updateSlipUI();
  });
  $("slip-stake").addEventListener("blur", validateSlipStake);

  document.querySelectorAll("[data-stake]").forEach((btn) => {
    btn.addEventListener("click", () => {
      $("slip-stake").value = btn.dataset.stake;
      validateSlipStake();
      updateSlipUI();
    });
  });

  document.querySelectorAll("#slip-lev-presets .lev-preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => setSlipLeverage(btn.dataset.lev));
  });
  $("slip-lev-slider").addEventListener("input", (e) => setSlipLeverage(e.target.value));
  $("slip-guard-toggle").addEventListener("change", updateSlipUI);
  $("slip-tp").addEventListener("input", updateSlipUI);
  $("slip-sl").addEventListener("input", updateSlipUI);
  $("slip-form").addEventListener("submit", handleSlipSubmit);

  // Wallet dialog controls
  $("wallet-trigger-btn").addEventListener("click", openWalletDialog);
  $("close-wallet-btn").addEventListener("click", () => $("wallet-dialog").close());
  $("disconnect-wallet-btn").addEventListener("click", disconnectWallet);
  $("wallet-deposit-btn").addEventListener("click", () => {
    $("wallet-dialog").close();
    openCashDialog("deposit");
  });
  $("wallet-onboard-btn").addEventListener("click", () => handleOnboardPhoenix(null));
  $("wallet-surfpool-fund-btn").addEventListener("click", handleFundSurfpool);

  $("copy-address-btn").addEventListener("click", async () => {
    if (!state.walletPubkey) return;
    const btn = $("copy-address-btn");
    try {
      await navigator.clipboard.writeText(state.walletPubkey);
      btn.textContent = "Copied!";
      setTimeout(() => {
        btn.textContent = "Copy";
      }, 1500);
    } catch {}
  });

  $("cluster-select").addEventListener("change", (e) => {
    const val = e.target.value;
    if (state.walletAdapter?.kind === "local_burner" && val !== "surfpool") {
      showToast("Disconnected Surfpool Test Wallet (localnet-only) before switching cluster.");
      disconnectWallet();
      $("cluster-select").value = val;
    }
    const isCustom = val === "custom";
    $("custom-rpc-input").classList.toggle("hidden", !isCustom);
    $("custom-rpc-label").classList.toggle("hidden", !isCustom);
    $("wallet-surfpool-fund-btn").classList.toggle("hidden", val !== "surfpool" || !state.surfpoolEnabled);
    $("connected-cluster-chip").textContent = val === "surfpool" ? "Surfpool" : isCustom ? "Custom RPC" : "Mainnet";
    if (state.walletPubkey) {
      $("explorer-account-link").href = explorerUrl("account", state.walletPubkey);
      state.livePositions = loadScopedLivePositions(state.walletPubkey, val);
      state.unmatchedOnChainLegs = [];
      loadTraderState(state.walletPubkey);
    }
  });

  $("custom-rpc-input").addEventListener("change", () => {
    if (state.walletPubkey && $("cluster-select").value === "custom") {
      $("explorer-account-link").href = explorerUrl("account", state.walletPubkey);
      loadTraderState(state.walletPubkey);
    }
  });

  // Deposit & Withdraw dialog
  $("close-deposit-btn").addEventListener("click", () => $("deposit-dialog").close());
  $("tab-deposit").addEventListener("click", () => {
    state.cashMode = "deposit";
    $("deposit-tx-status").className = "tx-status-box hidden";
    updateCashDialogUI();
  });
  $("tab-withdraw").addEventListener("click", () => {
    state.cashMode = "withdraw";
    $("deposit-tx-status").className = "tx-status-box hidden";
    updateCashDialogUI();
  });
  document.querySelectorAll("[data-cash-pct]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pct = Number(btn.dataset.cashPct);
      const avail = state.cashMode === "withdraw" ? state.phoenixUsdc : state.walletUsdc;
      const amt = Math.floor(avail * pct * 100) / 100;
      $("deposit-amount").value = String(Math.max(0, amt));
      updateCashDialogUI();
    });
  });
  $("deposit-amount").addEventListener("input", updateCashDialogUI);
  $("deposit-form").addEventListener("submit", handleDepositSubmit);

  // Share dialog
  $("close-share-btn").addEventListener("click", () => $("share-dialog").close());
  $("download-poster-png-btn")?.addEventListener("click", async () => {
    if (!state.shareContext) return;
    try {
      const blob = await posterCanvasToBlob(state.shareContext);
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `neon-${state.shareContext.left}-vs-${state.shareContext.right}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast("Downloaded 2x PNG ticket poster!");
    } catch {
      showToast("Could not export PNG poster.");
    }
  });
  $("copy-poster-img-btn")?.addEventListener("click", async () => {
    if (!state.shareContext) return;
    try {
      if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
        throw new Error("Image clipboard unsupported");
      }
      const blob = await posterCanvasToBlob(state.shareContext);
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      showToast("Copied PNG ticket image to clipboard!");
    } catch {
      showToast("Browser blocked image copy — click Download PNG instead.");
    }
  });
  $("copy-poster-text-btn").addEventListener("click", async () => {
    if (!state.shareContext) return;
    const txt = `${state.shareContext.headline} — ${state.shareContext.metric} on NEON (Phoenix Cross-Margin)\n${buildShareUrl(state.shareContext.left, state.shareContext.right)}`;
    try {
      await navigator.clipboard.writeText(txt);
      showToast("Copied callout to clipboard!");
    } catch {}
  });
  $("copy-poster-link-btn").addEventListener("click", async () => {
    if (!state.shareContext) return;
    const url = buildShareUrl(state.shareContext.left, state.shareContext.right);
    try {
      await navigator.clipboard.writeText(url);
      showToast("Copied arena link!");
    } catch {}
  });

  // History modal controls
  $("open-history-btn")?.addEventListener("click", openHistoryDialog);
  $("close-history-btn")?.addEventListener("click", () => $("history-dialog").close());
  $("clear-history-btn")?.addEventListener("click", () => {
    if (!state.settledPositions.length) return;
    state.settledPositions = [];
    persistState();
    renderScoreboard();
    renderHistoryModal();
    showToast("Cleared settled matchup history.");
  });
  document.querySelectorAll("[data-hist-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.historyFilter = btn.dataset.histFilter;
      document.querySelectorAll("[data-hist-filter]").forEach((b) => {
        const active = b.dataset.histFilter === state.historyFilter;
        b.classList.toggle("active", active);
        b.setAttribute("aria-pressed", String(active));
      });
      renderHistoryModal();
    });
  });

  // Tale of the Tape modal controls
  $("close-tape-btn")?.addEventListener("click", () => $("tape-dialog").close());
  $("tape-back-left")?.addEventListener("click", () => {
    $("tape-dialog").close();
    if (state.tape.isSquad) {
      openSquadSlip(state.tape.leftSyms, state.tape.rightSyms, state.tape.leftName, state.tape.rightName, "a", state.tape.badge);
    } else {
      openSlip(state.tape.left, state.tape.right, "a");
    }
  });
  $("tape-back-right")?.addEventListener("click", () => {
    $("tape-dialog").close();
    if (state.tape.isSquad) {
      openSquadSlip(state.tape.rightSyms, state.tape.leftSyms, state.tape.rightName, state.tape.leftName, "b", state.tape.badge);
    } else {
      openSlip(state.tape.right, state.tape.left, "b");
    }
  });
  document.querySelectorAll("[data-tape-tf]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.tape.tf = btn.dataset.tapeTf;
      document.querySelectorAll("[data-tape-tf]").forEach((b) => {
        const active = b.dataset.tapeTf === state.tape.tf;
        b.classList.toggle("active", active);
        b.setAttribute("aria-pressed", String(active));
      });
      renderTapeModal();
    });
  });

  // Main Event auto-carousel controls (hover/focus/modal/tab-visibility pause)
  const stage = $("spotlight-stage");
  if (stage) {
    stage.addEventListener("mouseenter", () => {
      state.spotlightHoverPaused = true;
      pauseSpotlightAuto();
    });
    stage.addEventListener("mouseleave", () => {
      state.spotlightHoverPaused = false;
      scheduleSpotlightAdvance(false);
    });
    stage.addEventListener("focusin", () => {
      state.spotlightHoverPaused = true;
      pauseSpotlightAuto();
    });
    stage.addEventListener("focusout", (e) => {
      if (!stage.contains(e.relatedTarget)) {
        state.spotlightHoverPaused = false;
        scheduleSpotlightAdvance(false);
      }
    });
  }
  $("spotlight-auto-btn")?.addEventListener("click", () => {
    state.spotlightAutoPlay = !state.spotlightAutoPlay;
    if (state.spotlightAutoPlay) {
      scheduleSpotlightAdvance(true);
    } else {
      pauseSpotlightAuto();
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      pauseSpotlightAuto();
    } else {
      scheduleSpotlightAdvance(false);
    }
  });
  document.querySelectorAll("dialog.neon-dialog").forEach((dlg) => {
    dlg.addEventListener("close", () => scheduleSpotlightAdvance(false));
  });
}

/* ================= INIT ================= */
export async function init() {
  state.onModalOpen = pauseSpotlightAuto;
  loadPersistedState();

  // Global capture-phase fallback for broken remote token logo images (zero inline handlers)
  document.addEventListener(
    "error",
    (e) => {
      const img = e.target;
      if (!(img instanceof HTMLImageElement)) return;
      const crest = img.closest(".token-crest");
      if (!crest || crest.dataset.fallbackApplied) return;
      crest.dataset.fallbackApplied = "1";
      crest.style.background = crest.dataset.fallbackBg || "#262420";
      crest.textContent = crest.dataset.fallbackInitials || "?";
    },
    true
  );

  // Support shareable custom matchup URLs (?a=SOL&b=NVDA)
  const params = new URLSearchParams(window.location.search);
  const urlA = params.get("a")?.trim().toUpperCase();
  const urlB = params.get("b")?.trim().toUpperCase();
  if (urlA && urlB && urlA !== urlB) {
    state.forgeLeft = urlA;
    state.forgeRight = urlB;
  }

  initDialogFallbacks();
  initWalletDiscovery();
  bindEvents();
  renderScoreboard();
  await loadMatchups(false);
  connectPriceStream();

  // Gentle fallback sync every 45s (real-time price ticks come over /ws/prices)
  state.refreshTimer = setInterval(() => loadMatchups(true), 45000);
}

init();

