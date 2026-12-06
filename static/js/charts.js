// NEON interactive SVG spread charts, hover crosshairs, and Tale of the Tape modal.
import { state, $, fmtUsd, fmtPrice, fmtPct, fmtCompactUsd, escapeHtml, safeShowModal, renderCrest, renderCrestStack } from "./state.js";
import { fetchOrderbookCached, computeBookImpact } from "./math.js";

/* ================= INTERACTIVE SVG SPREAD CHART RENDERER ================= */
export function fmtChartTimestamp(tsSec) {
  if (!tsSec) return "";
  const d = new Date(Number(tsSec) * 1000);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export function attachChartHover(svgEl) {
  if (!svgEl || svgEl._hoverBound) return;
  svgEl._hoverBound = true;

  const hideHover = () => {
    const layer = svgEl.querySelector(".chart-hover-layer");
    if (layer) layer.setAttribute("opacity", "0");
    const tip = svgEl.parentElement?.querySelector(".chart-tooltip");
    if (tip) tip.classList.add("hidden");
  };

  svgEl.addEventListener("pointermove", (e) => {
    const cs = svgEl._chartState;
    if (!cs || !cs.points.length) return;
    const rect = svgEl.getBoundingClientRect();
    if (rect.width <= 0) return;

    const relX = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const idx = Math.round(relX * (cs.points.length - 1));
    const pt = cs.points[idx];
    const [cx, cy] = cs.coords[idx];

    const layer = svgEl.querySelector(".chart-hover-layer");
    if (layer) {
      const line = layer.querySelector(".hover-guide");
      const dot = layer.querySelector(".hover-dot");
      if (line) {
        line.setAttribute("x1", cx.toFixed(1));
        line.setAttribute("x2", cx.toFixed(1));
      }
      if (dot) {
        dot.setAttribute("cx", cx.toFixed(1));
        dot.setAttribute("cy", cy.toFixed(1));
        dot.setAttribute("fill", Number(pt.spread_pct) >= 0 ? "#d42f08" : "#2541ff");
      }
      layer.setAttribute("opacity", "1");
    }

    const tip = svgEl.parentElement?.querySelector(".chart-tooltip");
    if (tip) {
      const sp = Number(pt.spread_pct || 0);
      const leader = sp >= 0 ? cs.left : cs.right;
      const spreadColor = sp >= 0 ? "#ff7b57" : "#85a6ff";
      const lp = Number(pt.left_pct || 0);
      const rp = Number(pt.right_pct || 0);
      tip.innerHTML = `
        <div class="tt-time">${escapeHtml(fmtChartTimestamp(pt.ts))}</div>
        <div class="tt-spread" style="color:${spreadColor}">${escapeHtml(leader)} ${fmtPct(Math.abs(sp), 2)} spread</div>
        <div class="tt-legs">${escapeHtml(cs.left)} ${fmtPct(lp, 1)} · ${escapeHtml(cs.right)} ${fmtPct(rp, 1)}</div>
      `;
      tip.classList.remove("hidden");
      // Smart left/right placement so tooltip never clips past container bounds
      const flipRight = relX > 0.55;
      tip.style.left = flipRight ? "8px" : "auto";
      tip.style.right = flipRight ? "auto" : "8px";
    }
  });

  svgEl.addEventListener("pointerleave", hideHover);
  svgEl.addEventListener("pointercancel", hideHover);
}

export function renderSpreadSvg(svgEl, points, isDark = false, emptyMsg = "Live spread curve loading...", meta = null) {
  if (!svgEl) return;
  const cleanPoints = Array.isArray(points)
    ? points.filter((p) => Number.isFinite(Number(p?.spread_pct)))
    : [];
  if (cleanPoints.length < 2) {
    svgEl._chartState = null;
    svgEl.innerHTML = `<text x="16" y="55" fill="${isDark ? "#aaa497" : "#57534b"}" font-family="JetBrains Mono, monospace" font-size="12">${escapeHtml(emptyMsg)}</text>`;
    const tip = svgEl.parentElement?.querySelector(".chart-tooltip");
    if (tip) tip.classList.add("hidden");
    return;
  }

  const vb = svgEl.getAttribute("viewBox").split(" ").map(Number);
  const w = vb[2] || 460;
  const h = vb[3] || 140;
  const padX = 8;
  const padY = 14;

  const vals = cleanPoints.map((p) => Number(p.spread_pct));
  const maxAbs = Math.max(...vals.map(Math.abs), 0.35);
  const zeroY = h / 2;

  const coords = vals.map((v, i) => {
    const x = padX + (i / (vals.length - 1)) * (w - padX * 2);
    const y = zeroY - (v / maxAbs) * (h / 2 - padY);
    return [x, y];
  });

  const lastVal = vals[vals.length - 1];
  const strokeColor = lastVal >= 0 ? "#d42f08" : "#2541ff";
  const areaFill = lastVal >= 0 ? "rgba(212, 47, 8, 0.18)" : "rgba(37, 65, 255, 0.18)";
  const gridColor = isDark ? "rgba(244,241,234,0.22)" : "rgba(20,19,17,0.22)";
  const guideColor = isDark ? "rgba(232,255,59,0.65)" : "rgba(20,19,17,0.45)";

  const lineD = coords.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const firstX = coords[0][0].toFixed(1);
  const lastX = coords[coords.length - 1][0].toFixed(1);
  const lastY = coords[coords.length - 1][1].toFixed(1);
  const areaD = `${lineD} L${lastX},${zeroY.toFixed(1)} L${firstX},${zeroY.toFixed(1)} Z`;

  svgEl.innerHTML = `
    <line x1="${padX}" y1="${zeroY.toFixed(1)}" x2="${w - padX}" y2="${zeroY.toFixed(1)}" stroke="${gridColor}" stroke-dasharray="4 4" stroke-width="1" />
    <text x="${w - padX}" y="${(zeroY - 4).toFixed(1)}" text-anchor="end" fill="${gridColor}" font-family="JetBrains Mono, monospace" font-size="9">0%</text>
    <path d="${areaD}" fill="${areaFill}" />
    <path d="${lineD}" fill="none" stroke="${strokeColor}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />
    <circle cx="${lastX}" cy="${lastY}" r="4.5" fill="${strokeColor}" stroke="${isDark ? "#141311" : "#fcfbf7"}" stroke-width="2" />
    <g class="chart-hover-layer" opacity="0">
      <line class="hover-guide" x1="0" y1="6" x2="0" y2="${(h - 6).toFixed(1)}" stroke="${guideColor}" stroke-dasharray="3 3" stroke-width="1.2" />
      <circle class="hover-dot" cx="0" cy="0" r="5" fill="${strokeColor}" stroke="${isDark ? "#e8ff3b" : "#141311"}" stroke-width="2" />
    </g>
  `;

  svgEl._chartState = {
    points: cleanPoints,
    coords,
    left: meta?.left || "A",
    right: meta?.right || "B",
  };
  attachChartHover(svgEl);
}

export async function fetchAndRenderHistory(left, right, svgEl, deltaEl, isDark = false, tfMode = "24h") {
  if (!svgEl) return;
  const prevCtrl = state.historyControllers.get(svgEl);
  if (prevCtrl) prevCtrl.abort();
  const ctrl = new AbortController();
  state.historyControllers.set(svgEl, ctrl);

  const tf = tfMode === "7d" ? "4h" : "1h";
  const limit = tfMode === "7d" ? 42 : 24;
  try {
    const res = await fetch(
      `/api/matchup/history/${encodeURIComponent(left)}/${encodeURIComponent(right)}?timeframe=${tf}&limit=${limit}`,
      { signal: ctrl.signal }
    );
    if (!res.ok) throw new Error("History unavailable");
    const data = await res.json();
    if (ctrl.signal.aborted) return;
    renderSpreadSvg(svgEl, data.points, isDark, "Live spread curve loading...", { left, right });
    if (deltaEl) {
      const sp = Number(data.current_spread_pct || 0);
      const leader = sp >= 0 ? left : right;
      deltaEl.textContent = `${leader} leads ${fmtPct(Math.abs(sp), 2)}`;
      deltaEl.style.color = sp >= 0 ? (isDark ? "#ff7b57" : "#d42f08") : (isDark ? "#85a6ff" : "#2541ff");
    }
  } catch (err) {
    if (err?.name === "AbortError") return;
    renderSpreadSvg(svgEl, [], isDark, "Spread history unavailable");
    if (deltaEl) {
      deltaEl.textContent = "--";
      deltaEl.style.color = "";
    }
  }
}


/* ================= TALE OF THE TAPE (QUICK-INSPECT MODAL: 1v1 + SQUADS) ================= */
export function openTapeDialog(leftSym, rightSym, title = "Tale of the Tape") {
  state.tape = {
    isSquad: false,
    left: leftSym,
    right: rightSym,
    leftSyms: [leftSym],
    rightSyms: [rightSym],
    leftName: leftSym,
    rightName: rightSym,
    badge: null,
    title: title || `${leftSym} vs. ${rightSym}`,
    tf: "7d",
  };
  document.querySelectorAll("[data-tape-tf]").forEach((b) => {
    const active = b.dataset.tapeTf === state.tape.tf;
    b.classList.toggle("active", active);
    b.setAttribute("aria-pressed", String(active));
  });
  renderTapeModal();
  safeShowModal($("tape-dialog"));
}

export function openSquadTapeDialog(sq) {
  state.tape = {
    isSquad: true,
    left: sq.left.name,
    right: sq.right.name,
    leftSyms: sq.left.assets.map((a) => a.symbol),
    rightSyms: sq.right.assets.map((a) => a.symbol),
    leftName: sq.left.name,
    rightName: sq.right.name,
    badge: sq.badge,
    title: `${sq.badge} · ${sq.title}`,
    tf: "7d",
  };
  document.querySelectorAll("[data-tape-tf]").forEach((b) => {
    const active = b.dataset.tapeTf === state.tape.tf;
    b.classList.toggle("active", active);
    b.setAttribute("aria-pressed", String(active));
  });
  renderTapeModal();
  safeShowModal($("tape-dialog"));
}

export async function fetchAndRenderSquadHistory(leftSyms, rightSyms, leftName, rightName, svgEl, deltaEl, isDark = false, tfMode = "7d") {
  if (!svgEl) return;
  const prevCtrl = state.historyControllers.get(svgEl);
  if (prevCtrl) prevCtrl.abort();
  const ctrl = new AbortController();
  state.historyControllers.set(svgEl, ctrl);

  const tf = tfMode === "7d" ? "4h" : "1h";
  const limit = tfMode === "7d" ? 42 : 24;
  try {
    const qs = new URLSearchParams({
      long: leftSyms.join(","),
      short: rightSyms.join(","),
      timeframe: tf,
      limit: String(limit),
    });
    const res = await fetch(`/api/squad/history?${qs.toString()}`, { signal: ctrl.signal });
    if (!res.ok) throw new Error("Squad history unavailable");
    const data = await res.json();
    if (ctrl.signal.aborted) return;
    renderSpreadSvg(svgEl, data.points, isDark, "Live basket curve loading...", {
      left: leftName,
      right: rightName,
    });
    if (deltaEl) {
      const sp = Number(data.current_spread_pct || 0);
      const leader = sp >= 0 ? leftName : rightName;
      deltaEl.textContent = `${leader} leads ${fmtPct(Math.abs(sp), 2)}`;
      deltaEl.style.color = sp >= 0 ? (isDark ? "#ff7b57" : "#d42f08") : (isDark ? "#85a6ff" : "#2541ff");
    }
  } catch (err) {
    if (err?.name === "AbortError") return;
    renderSpreadSvg(svgEl, [], isDark, "Basket history unavailable");
    if (deltaEl) {
      deltaEl.textContent = "--";
      deltaEl.style.color = "";
    }
  }
}

export async function renderTapeModal() {
  const { isSquad, left, right, leftSyms, rightSyms, leftName, rightName, title, tf } = state.tape;

  if (isSquad) {
    const lAssets = (leftSyms || []).map((s) => state.assetMap.get(s)).filter(Boolean);
    const rAssets = (rightSyms || []).map((s) => state.assetMap.get(s)).filter(Boolean);
    if (!lAssets.length || !rAssets.length) return;

    $("tape-cat-badge").textContent = String(title || "SQUAD BATTLE").toUpperCase();
    $("tape-dialog-title").textContent = `${leftName} vs. ${rightName}`;
    $("tape-spread-title").textContent = `${tf === "7d" ? "7D" : "24h"} Equal-Weight Basket Spread`;
    $("tape-back-left").textContent = `Back ${leftName}`;
    $("tape-back-right").textContent = `Back ${rightName}`;

    const avgLChg = lAssets.reduce((s, a) => s + a.change_24h_pct, 0) / lAssets.length;
    const avgRChg = rAssets.reduce((s, a) => s + a.change_24h_pct, 0) / rAssets.length;
    const avgLFund = lAssets.reduce((s, a) => s + (a.annualized_funding_pct || 0), 0) / lAssets.length;
    const avgRFund = rAssets.reduce((s, a) => s + (a.annualized_funding_pct || 0), 0) / rAssets.length;
    const edgeLeft = avgRFund - avgLFund;
    const bestName = edgeLeft >= -edgeLeft ? leftName : rightName;
    const bestApr = Math.abs(edgeLeft);

    $("tape-funding-banner").innerHTML =
      bestApr >= 1.0
        ? `<strong>Basket Funding Tailwind:</strong> Backing <strong>${escapeHtml(bestName)}</strong> earns an estimated <strong class="pos">+${bestApr.toFixed(1)}% APR</strong> net equal-weight funding differential inside Phoenix Cross-Margin.`
        : `<strong>Dollar-Neutral Basket:</strong> Equal USD exposure on both teams (${escapeHtml(leftSyms.join(" + "))} vs ${escapeHtml(rightSyms.join(" + "))}) — unrealized P&L netted inside one Phoenix Cross-Margin account.`;

    const lMaxLev = Math.floor(Math.min(...lAssets.map((a) => a.max_leverage || 5)));
    const rMaxLev = Math.floor(Math.min(...rAssets.map((a) => a.max_leverage || 5)));

    $("tape-table").innerHTML = `
      <div class="tape-row head">
        <span style="color:var(--corner-a)">${escapeHtml(leftName)}</span>
        <span class="tape-metric-label">Squad Metric</span>
        <span class="tape-cell-right" style="color:var(--corner-b)">${escapeHtml(rightName)}</span>
      </div>
      <div class="tape-row mono">
        <span>${escapeHtml(leftSyms.join(" + "))}</span>
        <span class="tape-metric-label">Roster</span>
        <span class="tape-cell-right">${escapeHtml(rightSyms.join(" + "))}</span>
      </div>
      <div class="tape-row mono">
        <span class="${avgLChg >= 0 ? "pos" : "neg"}">${fmtPct(avgLChg, 2)}</span>
        <span class="tape-metric-label">Avg 24h</span>
        <span class="tape-cell-right ${avgRChg >= 0 ? "pos" : "neg"}">${fmtPct(avgRChg, 2)}</span>
      </div>
      <div class="tape-row mono">
        <span>${avgLFund >= 0 ? "+" : ""}${avgLFund.toFixed(1)}% APR</span>
        <span class="tape-metric-label">Avg Funding</span>
        <span class="tape-cell-right">${avgRFund >= 0 ? "+" : ""}${avgRFund.toFixed(1)}% APR</span>
      </div>
      <div class="tape-row mono">
        <span>${Math.max(1, lMaxLev)}x · Cross</span>
        <span class="tape-metric-label">Max Lev / Mode</span>
        <span class="tape-cell-right">${Math.max(1, rMaxLev)}x · Cross</span>
      </div>
    `;

    fetchAndRenderSquadHistory(leftSyms, rightSyms, leftName, rightName, $("tape-chart"), $("tape-spread-delta"), false, tf);
    return;
  }

  const la = state.assetMap.get(left);
  const ra = state.assetMap.get(right);
  if (!la || !ra) return;

  $("tape-cat-badge").textContent = String(title || "TALE OF THE TAPE").toUpperCase();
  $("tape-dialog-title").textContent = `${left} vs. ${right}`;
  $("tape-spread-title").textContent = `${tf === "7d" ? "7D" : "24h"} Relative Spread`;
  $("tape-back-left").textContent = `Back ${left}`;
  $("tape-back-right").textContent = `Back ${right}`;

  const edgeLeft = (ra.annualized_funding_pct || 0) - (la.annualized_funding_pct || 0);
  const edgeRight = -edgeLeft;
  const bestSym = edgeLeft >= edgeRight ? left : right;
  const bestApr = Math.max(edgeLeft, edgeRight);
  const banner = $("tape-funding-banner");
  if (bestApr >= 1.0) {
    banner.innerHTML = `<strong>Funding Tailwind:</strong> Backing <strong>${escapeHtml(bestSym)}</strong> currently earns an estimated <strong class="pos">+${bestApr.toFixed(1)}% APR</strong> net funding differential (${(bestApr / 8760).toFixed(4)}%/hr) paid directly into your Phoenix margin.`;
  } else {
    banner.innerHTML = `<strong>Balanced Funding:</strong> Net hourly funding between <strong>${escapeHtml(left)}</strong> and <strong>${escapeHtml(right)}</strong> is near zero — pure price-spread duel.`;
  }

  const renderTable = (lb = null, rb = null) => {
    const fmtBookSpread = (b) => {
      const bid = Number(b?.bids?.[0]?.[0]);
      const ask = Number(b?.asks?.[0]?.[0]);
      if (!(bid > 0) || !(ask > 0)) return "After-hours / thin";
      const bps = ((ask - bid) / ((ask + bid) / 2)) * 10000;
      return `${fmtPrice(bid)} / ${fmtPrice(ask)} (${bps.toFixed(1)} bps)`;
    };
    const fmtBookDepth = (b) => {
      if (!b) return "Loading...";
      const bidD = (b.bids || []).reduce((s, [p, q]) => s + Number(p) * Number(q), 0);
      const askD = (b.asks || []).reduce((s, [p, q]) => s + Number(p) * Number(q), 0);
      const total = bidD + askD;
      return total > 0 ? fmtCompactUsd(total) : "Thin";
    };
    const fmtFund = (a) => {
      const hr = Number(a.current_funding_rate || 0);
      const apr = Number(a.annualized_funding_pct || 0);
      return `${hr >= 0 ? "+" : ""}${hr.toFixed(4)}%/h (${apr >= 0 ? "+" : ""}${apr.toFixed(1)}% APR)`;
    };

    $("tape-table").innerHTML = `
      <div class="tape-row head">
        <span style="color:var(--corner-a)">${escapeHtml(left)}</span>
        <span class="tape-metric-label">Metric</span>
        <span class="tape-cell-right" style="color:var(--corner-b)">${escapeHtml(right)}</span>
      </div>
      <div class="tape-row mono">
        <span>${fmtPrice(la.mark_price)} <span class="${la.change_24h_pct >= 0 ? "pos" : "neg"}">(${fmtPct(la.change_24h_pct, 1)})</span></span>
        <span class="tape-metric-label">Mark / 24h</span>
        <span class="tape-cell-right">${fmtPrice(ra.mark_price)} <span class="${ra.change_24h_pct >= 0 ? "pos" : "neg"}">(${fmtPct(ra.change_24h_pct, 1)})</span></span>
      </div>
      <div class="tape-row mono">
        <span>${fmtFund(la)}</span>
        <span class="tape-metric-label">Funding</span>
        <span class="tape-cell-right">${fmtFund(ra)}</span>
      </div>
      <div class="tape-row mono">
        <span>${lb ? fmtBookSpread(lb) : "Loading CLOB..."}</span>
        <span class="tape-metric-label">Bid / Ask</span>
        <span class="tape-cell-right">${rb ? fmtBookSpread(rb) : "Loading CLOB..."}</span>
      </div>
      <div class="tape-row mono">
        <span>${fmtBookDepth(lb)}</span>
        <span class="tape-metric-label">CLOB Depth</span>
        <span class="tape-cell-right">${fmtBookDepth(rb)}</span>
      </div>
      <div class="tape-row mono">
        <span>${Math.floor(la.max_leverage || 1)}x · ${la.isolated_only ? "Isolated" : "Cross"}</span>
        <span class="tape-metric-label">Max Lev / Mode</span>
        <span class="tape-cell-right">${Math.floor(ra.max_leverage || 1)}x · ${ra.isolated_only ? "Isolated" : "Cross"}</span>
      </div>
    `;
  };

  renderTable(null, null);
  fetchAndRenderHistory(left, right, $("tape-chart"), $("tape-spread-delta"), false, tf);

  try {
    const [lb, rb] = await Promise.all([
      fetchOrderbookCached(left, undefined),
      fetchOrderbookCached(right, undefined),
    ]);
    if ($("tape-dialog")?.open && state.tape.left === left && state.tape.right === right) {
      renderTable(lb, rb);
    }
  } catch {}
}

