// NEON Main Event auto-carousel, Squad Battles deck, Curated Arenas grid, and Custom Matchup Forge.
import { state, $, fmtUsd, fmtPrice, fmtPct, escapeHtml, renderCrest, renderCrestStack, showToast, persistState } from "./state.js";
import { fetchAndRenderHistory, openTapeDialog, openSquadTapeDialog } from "./charts.js";
import { openSlip, openSquadSlip } from "./slip.js";
import { openSharePoster } from "./poster.js";

/* ================= SPOTLIGHT MAIN EVENT (AUTO-CAROUSEL) ================= */
export const SPOTLIGHT_INTERVAL_MS = 7000;

export function getSpotlightPool() {
  const featured = state.curated.filter((m) => m.featured);
  return featured.length ? featured : state.curated.slice(0, 3);
}

export function isSpotlightEffectivelyPaused() {
  return (
    !state.spotlightAutoPlay ||
    state.spotlightHoverPaused ||
    document.hidden ||
    Boolean(document.querySelector("dialog[open]"))
  );
}

export function syncSpotlightAutoControls(resetBar = false) {
  const stage = $("spotlight-stage");
  const btn = $("spotlight-auto-btn");
  const bar = $("spotlight-progress-bar");
  const paused = isSpotlightEffectivelyPaused();
  if (stage) stage.classList.toggle("is-paused", paused);
  if (btn) {
    btn.textContent = state.spotlightAutoPlay ? "⏸" : "▶";
    btn.setAttribute("aria-pressed", String(!state.spotlightAutoPlay));
    btn.setAttribute(
      "aria-label",
      state.spotlightAutoPlay ? "Pause Main Event auto-rotation" : "Resume Main Event auto-rotation"
    );
    btn.title = state.spotlightAutoPlay ? "Pause auto-carousel" : "Play auto-carousel";
  }
  if (bar && resetBar) {
    bar.classList.remove("running");
    void bar.offsetWidth;
    if (state.spotlightAutoPlay) {
      bar.classList.add("running");
    }
  }
}

export function scheduleSpotlightAdvance(reset = false) {
  if (state.spotlightTimer) {
    clearTimeout(state.spotlightTimer);
    state.spotlightTimer = null;
  }
  if (reset) {
    state.spotlightRemainingMs = SPOTLIGHT_INTERVAL_MS;
  }
  syncSpotlightAutoControls(reset);
  if (isSpotlightEffectivelyPaused()) return;

  const pool = getSpotlightPool();
  if (pool.length <= 1) return;

  state.spotlightTickStart = Date.now();
  const delay = Math.max(400, state.spotlightRemainingMs);
  state.spotlightTimer = setTimeout(() => {
    state.spotlightTimer = null;
    if (isSpotlightEffectivelyPaused()) return;
    const livePool = getSpotlightPool();
    if (livePool.length <= 1) return;
    state.spotlightIndex = (state.spotlightIndex + 1) % livePool.length;
    renderSpotlight();
  }, delay);
}

export function pauseSpotlightAuto() {
  if (state.spotlightTimer) {
    clearTimeout(state.spotlightTimer);
    state.spotlightTimer = null;
    const elapsed = Date.now() - state.spotlightTickStart;
    state.spotlightRemainingMs = Math.max(400, state.spotlightRemainingMs - elapsed);
  }
  syncSpotlightAutoControls(false);
}

export function renderSpotlight() {
  const pool = getSpotlightPool();
  if (!pool.length) return;

  if (state.spotlightIndex >= pool.length) state.spotlightIndex = 0;
  const m = pool[state.spotlightIndex];

  $("spotlight-category").textContent = m.title.toUpperCase();

  const switcher = $("spotlight-switcher");
  switcher.innerHTML = pool
    .map(
      (item, idx) => `
      <button type="button" class="spot-tab ${idx === state.spotlightIndex ? "active" : ""}" role="tab" aria-selected="${idx === state.spotlightIndex}" data-spot-idx="${idx}">
        ${escapeHtml(item.left.symbol)} vs ${escapeHtml(item.right.symbol)}
      </button>`
    )
    .join("");

  switcher.querySelectorAll(".spot-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.spotlightIndex = Number(btn.dataset.spotIdx);
      renderSpotlight();
    });
  });

  // Tug of war balance mapped from 24h spread (-10% .. +10% => 15% .. 85%)
  const clamped = Math.max(-10, Math.min(10, m.spread_24h_pct));
  const leftWidth = Math.round(50 + clamped * 3.5);
  const rightWidth = 100 - leftWidth;

  const bestEdge =
    m.funding_edge_left_apr >= m.funding_edge_right_apr
      ? { sym: m.left.symbol, apr: m.funding_edge_left_apr }
      : { sym: m.right.symbol, apr: m.funding_edge_right_apr };

  const edgeHtml =
    bestEdge.apr > 1.5
      ? `<span class="tailwind-pill on-dark">Yield Tailwind: Back ${escapeHtml(bestEdge.sym)} (+${bestEdge.apr.toFixed(1)}% APR)</span>`
      : `<span class="mono">Cross-Margin · Up to ${Math.max(1, Math.floor(m.max_pair_leverage || 5))}x</span>`;

  $("spotlight-body").innerHTML = `
    <div class="spotlight-grid">
      <div>
        <div class="spotlight-matchup-head">
          <div class="spot-fighter">
            ${renderCrest(m.left.symbol, m.left.logo_uri, m.left.display_color)}
            <div>
              <div class="spot-fighter-ticker">${escapeHtml(m.left.symbol)}</div>
              <div class="spot-fighter-sub"><span data-live-price="${escapeHtml(m.left.symbol)}">${fmtPrice(m.left.mark_price)}</span> · <span data-live-chg="${escapeHtml(m.left.symbol)}" data-dark-chg="1" style="color:${m.left.change_24h_pct >= 0 ? "#34e08c" : "#ff6b7a"}">${fmtPct(m.left.change_24h_pct)}</span></div>
            </div>
          </div>

          <span class="spot-vs" aria-hidden="true">vs.</span>

          <div class="spot-fighter">
            ${renderCrest(m.right.symbol, m.right.logo_uri, m.right.display_color)}
            <div>
              <div class="spot-fighter-ticker">${escapeHtml(m.right.symbol)}</div>
              <div class="spot-fighter-sub"><span data-live-price="${escapeHtml(m.right.symbol)}">${fmtPrice(m.right.mark_price)}</span> · <span data-live-chg="${escapeHtml(m.right.symbol)}" data-dark-chg="1" style="color:${m.right.change_24h_pct >= 0 ? "#34e08c" : "#ff6b7a"}">${fmtPct(m.right.change_24h_pct)}</span></div>
            </div>
          </div>
        </div>

        <p class="spotlight-tagline">${escapeHtml(m.subtitle)}</p>

        <div class="tug-block" data-tug-card="${escapeHtml(m.id)}">
          <div class="tug-labels">
            <span data-tug-left-pct style="color:#ff7b57">${escapeHtml(m.left.symbol)} ${leftWidth}%</span>
            <span data-tug-mid style="color:rgba(244,241,234,0.85)">24h Spread: ${m.spread_24h_pct >= 0 ? escapeHtml(m.left.symbol) : escapeHtml(m.right.symbol)} +${Math.abs(m.spread_24h_pct).toFixed(2)}%</span>
            <span data-tug-right-pct style="color:#85a6ff">${rightWidth}% ${escapeHtml(m.right.symbol)}</span>
          </div>
          <div class="tug-track" aria-hidden="true">
            <div class="tug-fill-a" style="width:${leftWidth}%"></div>
            <div class="tug-fill-b" style="width:${rightWidth}%"></div>
          </div>
        </div>

        <div class="spotlight-actions">
          <button type="button" class="btn btn-corner-a btn-lg" id="spot-back-left">Back ${escapeHtml(m.left.symbol)}</button>
          <button type="button" class="btn btn-corner-b btn-lg" id="spot-back-right">Back ${escapeHtml(m.right.symbol)}</button>
          <button type="button" class="btn btn-dark-ghost btn-lg" id="spot-share-btn" aria-label="Share this matchup">Share ↗</button>
        </div>
      </div>

      <div class="spotlight-chart-card">
        <div class="chart-card-head">
          <span class="chart-card-title">${escapeHtml(m.left.symbol)} minus ${escapeHtml(m.right.symbol)} spread</span>
          <div class="tf-switch">
            <button type="button" class="tf-btn ${state.spotlightTf === "24h" ? "active" : ""}" data-tf="24h">24H</button>
            <button type="button" class="tf-btn ${state.spotlightTf === "7d" ? "active" : ""}" data-tf="7d">7D</button>
          </div>
        </div>
        <div class="spot-svg-wrap">
          <svg id="spotlight-svg" viewBox="0 0 460 155" preserveAspectRatio="none" role="img" aria-label="Spread chart"></svg>
          <div class="chart-tooltip hidden" id="spotlight-chart-tooltip" aria-hidden="true"></div>
        </div>
        <div class="spot-chart-foot">
          <span id="spotlight-chart-delta">--</span>
          ${edgeHtml}
        </div>
      </div>
    </div>
  `;

  $("spot-back-left").addEventListener("click", () => openSlip(m.left.symbol, m.right.symbol, "a"));
  $("spot-back-right").addEventListener("click", () => openSlip(m.right.symbol, m.left.symbol, "b"));
  $("spot-share-btn").addEventListener("click", () =>
    openSharePoster({
      left: m.left.symbol,
      right: m.right.symbol,
      headline: `${m.left.symbol} vs. ${m.right.symbol}`,
      subline: m.subtitle,
      metric: `24h Spread: ${m.spread_24h_pct >= 0 ? m.left.symbol : m.right.symbol} +${Math.abs(m.spread_24h_pct).toFixed(2)}%`,
    })
  );

  $("spotlight-body").querySelectorAll(".tf-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.spotlightTf = btn.dataset.tf;
      renderSpotlight();
    });
  });

  fetchAndRenderHistory(
    m.left.symbol,
    m.right.symbol,
    $("spotlight-svg"),
    $("spotlight-chart-delta"),
    true,
    state.spotlightTf
  );
  scheduleSpotlightAdvance(true);
}

/* ================= CURATED ARENAS GRID ================= */
export function formatCategoryLabel(cat) {
  const labels = {
    frontier: "Frontier",
    commodities: "Gold & Metals",
    ai_tech: "AI & Tech",
    crypto: "Crypto",
    wall_st_vs_crypto: "Wall St vs Crypto",
    memes: "Memes",
  };
  return labels[cat] || cat;
}

export function renderSquadsGrid() {
  const deck = $("squads-deck");
  const grid = $("squads-grid");
  if (!deck || !grid) return;

  const showSquads = state.category === "all" || state.category === "squads";
  const filtered = state.squads.filter((sq) => {
    if (!state.search) return true;
    const hay = `${sq.title} ${sq.subtitle} ${sq.badge} ${sq.left.name} ${sq.right.name} ${sq.left.assets.map((a) => a.symbol).join(" ")} ${sq.right.assets.map((a) => a.symbol).join(" ")}`.toLowerCase();
    return hay.includes(state.search);
  });

  if (!showSquads || !filtered.length) {
    deck.classList.add("hidden");
    return;
  }
  deck.classList.remove("hidden");

  grid.innerHTML = filtered
    .map((sq) => {
      const clamped = Math.max(-10, Math.min(10, sq.spread_24h_pct));
      const leftW = Math.round(50 + clamped * 3.5);
      const rightW = 100 - leftW;
      const leader = sq.spread_24h_pct >= 0 ? sq.left.name : sq.right.name;
      const leftSyms = sq.left.assets.map((a) => a.symbol);
      const rightSyms = sq.right.assets.map((a) => a.symbol);

      return `
        <article class="squad-card" data-tug-card="${escapeHtml(sq.id)}">
          <div class="card-meta-row">
            <span class="squad-badge">${escapeHtml(sq.badge)}</span>
            <div class="card-meta-right">
              <span class="mono field-hint" data-tug-mid="compact">${escapeHtml(leader)} +${Math.abs(sq.spread_24h_pct).toFixed(2)}% (24h)</span>
              <button type="button" class="card-tape-btn" data-squad-tape="${escapeHtml(sq.id)}" title="Inspect 7D basket spread & funding">Tape</button>
            </div>
          </div>

          <div class="card-fighters">
            <div class="card-side">
              ${renderCrestStack(leftSyms, "token-crest-sm")}
              <div>
                <div class="squad-team-name">${escapeHtml(sq.left.name)}</div>
                <div class="squad-tickers mono">
                  <span>${escapeHtml(leftSyms.join(" + "))}</span>
                  <span data-squad-chg-left class="${sq.left.avg_change_24h_pct >= 0 ? "pos" : "neg"}">${fmtPct(sq.left.avg_change_24h_pct, 1)}</span>
                </div>
              </div>
            </div>

            <span class="card-vs" aria-hidden="true">vs.</span>

            <div class="card-side right">
              ${renderCrestStack(rightSyms, "token-crest-sm")}
              <div>
                <div class="squad-team-name">${escapeHtml(sq.right.name)}</div>
                <div class="squad-tickers mono">
                  <span data-squad-chg-right class="${sq.right.avg_change_24h_pct >= 0 ? "pos" : "neg"}">${fmtPct(sq.right.avg_change_24h_pct, 1)}</span>
                  <span>${escapeHtml(rightSyms.join(" + "))}</span>
                </div>
              </div>
            </div>
          </div>

          <div class="tug-track light" aria-hidden="true">
            <div class="tug-fill-a" style="width:${leftW}%"></div>
            <div class="tug-fill-b" style="width:${rightW}%"></div>
          </div>

          <p class="card-subtitle">${escapeHtml(sq.subtitle)}</p>

          <div class="card-actions">
            <button type="button" class="btn btn-corner-a" data-squad-back="${escapeHtml(sq.id)}" data-side="left">
              Back ${escapeHtml(sq.left.name)}
            </button>
            <button type="button" class="btn btn-corner-b" data-squad-back="${escapeHtml(sq.id)}" data-side="right">
              Back ${escapeHtml(sq.right.name)}
            </button>
          </div>
        </article>`;
    })
    .join("");

  grid.querySelectorAll("[data-squad-back]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sq = state.squads.find((s) => s.id === btn.dataset.squadBack);
      if (!sq) return;
      const isLeft = btn.dataset.side === "left";
      const longSyms = (isLeft ? sq.left : sq.right).assets.map((a) => a.symbol);
      const shortSyms = (isLeft ? sq.right : sq.left).assets.map((a) => a.symbol);
      const winName = isLeft ? sq.left.name : sq.right.name;
      const rivName = isLeft ? sq.right.name : sq.left.name;
      openSquadSlip(longSyms, shortSyms, winName, rivName, isLeft ? "a" : "b", sq.badge);
    });
  });
  grid.querySelectorAll("[data-squad-tape]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const sq = state.squads.find((s) => s.id === btn.dataset.squadTape);
      if (sq) openSquadTapeDialog(sq);
    });
  });
}

export function renderArenasGrid() {
  const grid = $("arenas-grid");
  if (state.category === "squads") {
    grid.innerHTML = "";
    grid.classList.add("hidden");
    return;
  }
  grid.classList.remove("hidden");
  const filtered = state.curated.filter((m) => {
    if (state.category !== "all" && m.category !== state.category) return false;
    if (state.search) {
      const hay = `${m.title} ${m.subtitle} ${m.left.symbol} ${m.left.name} ${m.right.symbol} ${m.right.name}`.toLowerCase();
      if (!hay.includes(state.search)) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    grid.innerHTML = `
      <div class="scoreboard-empty">
        <div>
          <h3>No curated rivalry matches "${escapeHtml(state.search)}"</h3>
          <p>Use the Custom Rivalry Studio above to pit any 2 of Phoenix's 102 assets against each other.</p>
        </div>
        <a href="#forge-section" class="btn btn-ink">Build Custom Matchup</a>
      </div>`;
    return;
  }

  grid.innerHTML = filtered
    .map((m) => {
      const clamped = Math.max(-10, Math.min(10, m.spread_24h_pct));
      const leftW = Math.round(50 + clamped * 3.5);
      const rightW = 100 - leftW;
      const leader = m.spread_24h_pct >= 0 ? m.left.symbol : m.right.symbol;
      const bestEdge =
        m.funding_edge_left_apr >= m.funding_edge_right_apr
          ? { sym: m.left.symbol, apr: m.funding_edge_left_apr }
          : { sym: m.right.symbol, apr: m.funding_edge_right_apr };

      return `
        <article class="matchup-card" data-tug-card="${escapeHtml(m.id)}">
          <div class="card-meta-row">
            <span class="cat-stamp">${escapeHtml(formatCategoryLabel(m.category))}</span>
            <div class="card-meta-right">
              ${
                bestEdge.apr > 2
                  ? `<span class="tailwind-pill on-light">+${bestEdge.apr.toFixed(1)}% APR on ${escapeHtml(bestEdge.sym)}</span>`
                  : `<span class="mono field-hint" data-tug-mid="compact">${escapeHtml(leader)} +${Math.abs(m.spread_24h_pct).toFixed(2)}% (24h)</span>`
              }
              <button type="button" class="card-tape-btn" data-tape-left="${escapeHtml(m.left.symbol)}" data-tape-right="${escapeHtml(m.right.symbol)}" data-tape-title="${escapeHtml(m.title)}" title="Inspect 7D spread, funding & Phoenix CLOB">Tape</button>
            </div>
          </div>

          <div class="card-fighters">
            <div class="card-side">
              ${renderCrest(m.left.symbol, m.left.logo_uri, m.left.display_color, "token-crest-sm")}
              <div>
                <div class="card-ticker">${escapeHtml(m.left.symbol)}</div>
                <div class="card-price mono">
                  <span data-live-price="${escapeHtml(m.left.symbol)}">${fmtPrice(m.left.mark_price)}</span>
                  <span data-live-chg="${escapeHtml(m.left.symbol)}" data-chg-digits="1" class="${m.left.change_24h_pct >= 0 ? "pos" : "neg"}">${fmtPct(m.left.change_24h_pct, 1)}</span>
                </div>
              </div>
            </div>

            <span class="card-vs" aria-hidden="true">vs.</span>

            <div class="card-side right">
              ${renderCrest(m.right.symbol, m.right.logo_uri, m.right.display_color, "token-crest-sm")}
              <div>
                <div class="card-ticker">${escapeHtml(m.right.symbol)}</div>
                <div class="card-price mono">
                  <span data-live-price="${escapeHtml(m.right.symbol)}">${fmtPrice(m.right.mark_price)}</span>
                  <span data-live-chg="${escapeHtml(m.right.symbol)}" data-chg-digits="1" class="${m.right.change_24h_pct >= 0 ? "pos" : "neg"}">${fmtPct(m.right.change_24h_pct, 1)}</span>
                </div>
              </div>
            </div>
          </div>

          <div class="tug-track light" aria-hidden="true">
            <div class="tug-fill-a" style="width:${leftW}%"></div>
            <div class="tug-fill-b" style="width:${rightW}%"></div>
          </div>

          <p class="card-subtitle">${escapeHtml(m.subtitle)}</p>

          <div class="card-actions">
            <button type="button" class="btn btn-corner-a" data-back-win="${escapeHtml(m.left.symbol)}" data-back-riv="${escapeHtml(m.right.symbol)}" data-corner="a">
              Back ${escapeHtml(m.left.symbol)}
            </button>
            <button type="button" class="btn btn-corner-b" data-back-win="${escapeHtml(m.right.symbol)}" data-back-riv="${escapeHtml(m.left.symbol)}" data-corner="b">
              Back ${escapeHtml(m.right.symbol)}
            </button>
          </div>
        </article>`;
    })
    .join("");

  grid.querySelectorAll("[data-back-win]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openSlip(btn.dataset.backWin, btn.dataset.backRiv, btn.dataset.corner);
    });
  });
  grid.querySelectorAll("[data-tape-left]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openTapeDialog(btn.dataset.tapeLeft, btn.dataset.tapeRight, btn.dataset.tapeTitle);
    });
  });
}


/* ================= CREATE CUSTOM MATCHUP FORGE ================= */
export function renderFighterBox(el, asset) {
  if (!asset) {
    el.innerHTML = `<span class="field-hint">Select an asset</span>`;
    return;
  }
  el.innerHTML = `
    <div class="selected-fighter-main">
      ${renderCrest(asset.symbol, asset.logo_uri, asset.display_color, "token-crest-sm")}
      <div>
        <div class="selected-fighter-sym">${escapeHtml(asset.symbol)}</div>
        <div class="selected-fighter-name">${escapeHtml(asset.name || asset.symbol)}</div>
      </div>
    </div>
    <div class="selected-fighter-price mono">
      <div><strong data-live-price="${escapeHtml(asset.symbol)}">${fmtPrice(asset.mark_price)}</strong></div>
      <div data-live-chg="${escapeHtml(asset.symbol)}" class="${asset.change_24h_pct >= 0 ? "pos" : "neg"}" style="font-size:12px">${fmtPct(asset.change_24h_pct)}</div>
    </div>
  `;
}

export function renderForge() {
  const left = state.assetMap.get(state.forgeLeft);
  const right = state.assetMap.get(state.forgeRight);
  if (!left || !right) return;

  renderFighterBox($("forge-left-preview"), left);
  renderFighterBox($("forge-right-preview"), right);

  $("forge-back-left-btn").textContent = `Back ${left.symbol}`;
  $("forge-back-right-btn").textContent = `Back ${right.symbol}`;
  $("forge-spread-title").textContent = `${state.forgeTf === "7d" ? "7D" : "24h"} Spread: ${left.symbol} vs. ${right.symbol}`;

  const edgeLeft = right.annualized_funding_pct - left.annualized_funding_pct;
  const edgeRight = left.annualized_funding_pct - right.annualized_funding_pct;
  const bestSym = edgeLeft >= edgeRight ? left.symbol : right.symbol;
  const bestApr = Math.max(edgeLeft, edgeRight);
  const maxLev = Math.max(1, Math.floor(Math.min(left.max_leverage || 5, right.max_leverage || 5)));
  const isIso = Boolean(left.isolated_only || right.isolated_only);
  const marginTypeLabel = isIso ? `Isolated-leg pair (up to <strong>${maxLev}x</strong>)` : `Cross-margin pair (up to <strong>${maxLev}x</strong>)`;

  $("forge-edge-note").innerHTML =
    bestApr > 1.5
      ? `${marginTypeLabel}. Backing <strong>${escapeHtml(bestSym)}</strong> currently earns a <strong class="pos">+${bestApr.toFixed(1)}% APR</strong> net funding tailwind.`
      : `${marginTypeLabel}. ${isIso ? "Margin is transferred per isolated leg from your Phoenix account." : "Both legs offset inside your Phoenix account so only the relative performance counts."}`;

  fetchAndRenderHistory(left.symbol, right.symbol, $("forge-chart"), $("forge-spread-delta"), false, state.forgeTf);
}

export function bindForgePicker(side) {
  const input = $(side === "left" ? "forge-left-search" : "forge-right-search");
  const results = $(side === "left" ? "forge-left-results" : "forge-right-results");

  const selectSymbol = (sym) => {
    if (side === "left") {
      if (sym === state.forgeRight) state.forgeRight = state.forgeLeft;
      state.forgeLeft = sym;
    } else {
      if (sym === state.forgeLeft) state.forgeLeft = state.forgeRight;
      state.forgeRight = sym;
    }
    input.value = "";
    results.classList.add("hidden");
    persistState();
    renderForge();
  };

  let activeIdx = -1;
  const highlightOption = (idx) => {
    const opts = Array.from(results.querySelectorAll(".picker-option"));
    if (!opts.length) {
      activeIdx = -1;
      return;
    }
    activeIdx = ((idx % opts.length) + opts.length) % opts.length;
    opts.forEach((o, i) => {
      o.setAttribute("aria-selected", String(i === activeIdx));
      o.style.background = i === activeIdx ? "var(--surface-muted)" : "";
    });
    opts[activeIdx].scrollIntoView({ block: "nearest" });
  };

  const renderOptions = (q) => {
    activeIdx = -1;
    const query = q.trim().toLowerCase();
    const matches = state.assets
      .filter((a) => {
        if (!query) return true;
        return `${a.symbol} ${a.name || ""} ${a.category || ""}`.toLowerCase().includes(query);
      })
      .slice(0, 18);

    if (!matches.length) {
      results.innerHTML = `<div style="padding:10px;font-size:12px;color:#57534b">No Phoenix asset matches "${escapeHtml(q)}"</div>`;
      return;
    }

    results.innerHTML = matches
      .map(
        (a) => `
        <button type="button" class="picker-option" role="option" aria-selected="false" data-pick="${escapeHtml(a.symbol)}">
          <span class="picker-opt-left">
            ${renderCrest(a.symbol, a.logo_uri, a.display_color, "token-crest-xs")}
            <span><strong>${escapeHtml(a.symbol)}</strong> <span style="color:#57534b">${escapeHtml(a.name || "")}</span> ${a.isolated_only ? `<span class="iso-badge">ISO</span>` : ""}</span>
          </span>
          <span class="mono" style="font-size:12px">${fmtPrice(a.mark_price)} · ${Math.floor(a.max_leverage || 1)}x</span>
        </button>`
      )
      .join("");

    results.querySelectorAll(".picker-option").forEach((btn) => {
      btn.addEventListener("click", () => selectSymbol(btn.dataset.pick));
    });
  };

  input.addEventListener("focus", () => {
    renderOptions(input.value);
    results.classList.remove("hidden");
  });
  input.addEventListener("input", () => {
    renderOptions(input.value);
    results.classList.remove("hidden");
  });
  input.addEventListener("keydown", (e) => {
    if (results.classList.contains("hidden") && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      renderOptions(input.value);
      results.classList.remove("hidden");
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      highlightOption(activeIdx + 1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      highlightOption(activeIdx - 1);
    } else if (e.key === "Enter") {
      const opts = results.querySelectorAll(".picker-option");
      const pick = opts[activeIdx >= 0 ? activeIdx : 0];
      if (pick && !results.classList.contains("hidden")) {
        e.preventDefault();
        selectSymbol(pick.dataset.pick);
      }
    } else if (e.key === "Escape") {
      results.classList.add("hidden");
      input.blur();
    }
  });

  const pickerWrap = input.closest(".picker-wrap");
  if (pickerWrap) {
    pickerWrap.addEventListener("focusout", (e) => {
      if (!pickerWrap.contains(e.relatedTarget)) {
        results.classList.add("hidden");
      }
    });
  }

  document.addEventListener("click", (e) => {
    if (!input.contains(e.target) && !results.contains(e.target)) {
      results.classList.add("hidden");
    }
  });
}

