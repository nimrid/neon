// NEON shared client state, formatting helpers, and scoped localStorage persistence.
export const STORAGE_KEY = "neon_versus_state_v1";
export const BURNER_STORAGE_KEY = "neon_surfpool_burner_v1";

export const state = {
  mode: "practice", // "practice" | "live"
  surfpoolEnabled: true,
  curated: [],
  squads: [],
  assets: [],
  assetMap: new Map(),
  category: "all",
  search: "",
  spotlightIndex: 0,
  spotlightTf: "24h", // "24h" | "7d"
  spotlightAutoPlay: typeof window !== "undefined" ? !window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches : true,
  spotlightHoverPaused: false,
  spotlightTimer: null,
  spotlightTickStart: 0,
  spotlightRemainingMs: 7000,
  historyFilter: "all", // "all" | "wins" | "losses"
  forgeTf: "24h", // "24h" | "7d"
  tape: { left: "SOL", right: "ETH", title: "Tale of the Tape", tf: "7d" },
  forgeLeft: "SOL",
  forgeRight: "NVDA",
  orderbookCache: new Map(), // symbol -> { ts, book }
  clobTimer: null,
  clobController: null,
  // Slip state (unified 1v1 + multi-leg Squad Battles)
  slip: {
    isSquad: false,
    winner: "SOL",
    rival: "ETH",
    winnerLabel: "SOL",
    rivalLabel: "ETH",
    longSymbols: ["SOL"],
    shortSymbols: ["ETH"],
    badge: null,
    corner: "a", // "a" | "b"
    leverage: 2,
  },
  cashMode: "deposit", // "deposit" | "withdraw"
  // Practice portfolio (live Phoenix prices, local persisted stack)
  demoBalance: 1000,
  practicePositions: [],
  settledPositions: [],
  // Live Solana portfolio (scoped by cluster:walletPubkey)
  walletPubkey: null,
  walletAdapter: null,
  walletName: null,
  standardWallets: [],
  phoenixOnboarded: false,
  phoenixUsdc: 0,
  isolatedUsdc: 0,
  solBalance: 0,
  walletUsdc: 0,
  livePositions: [],
  livePositionsByAccount: {},
  unmatchedOnChainLegs: [],
  closingIds: new Set(),
  traderStateReqId: 0,
  // Share modal context
  shareContext: null,
  refreshTimer: null,
  priceWs: null,
  wsConnected: false,
  wsBackoffMs: 1000,
  wsUpdatedSyms: new Set(),
  historyControllers: new WeakMap(),
  tickTimers: new WeakMap(),
};

export const $ = (id) => document.getElementById(id);

/* ================= FORMATTING ================= */
export function fmtUsd(v, digits = 2) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return "--";
  const n = Number(v);
  const abs = Math.abs(n).toLocaleString(undefined, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return n < 0 ? `-$${abs}` : `$${abs}`;
}

export function fmtSignedUsd(v, digits = 2) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return "--";
  const n = Number(v);
  const prefix = n > 0 ? "+" : n < 0 ? "-" : "";
  const abs = Math.abs(n).toLocaleString(undefined, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return `${prefix}$${abs}`;
}

export function fmtPrice(v) {
  if (!v || Number.isNaN(Number(v))) return "--";
  const n = Number(v);
  const digits = n < 1 ? 4 : n < 20 ? 3 : 2;
  return fmtUsd(n, digits);
}

export function fmtPct(v, digits = 2) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return "--";
  const n = Number(v);
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(digits)}%`;
}

export function truncateAddress(addr, chars = 4) {
  if (!addr || addr.length <= chars * 2 + 3) return addr || "";
  return `${addr.slice(0, chars)}...${addr.slice(-chars)}`;
}

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function fmtUsdCompact(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return "$0";
  return Number.isInteger(n) ? fmtUsd(n, 0) : fmtUsd(n, 2);
}

export const BS58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58Encode(bytes) {
  if (!bytes || !bytes.length) return "";
  let digits = [0];
  for (let i = 0; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = "";
  for (let i = 0; i < bytes.length && bytes[i] === 0; i++) out += "1";
  for (let i = digits.length - 1; i >= 0; i--) out += BS58_ALPHABET[digits[i]];
  return out;
}

export function safeShowModal(dlg) {
  if (dlg && !dlg.open) {
    dlg.showModal();
    state.onModalOpen?.();
  }
}

export function isSafeImageUrl(uri) {
  if (!uri || typeof uri !== "string") return false;
  return /^https:\/\/[^\s"'<>]+$/i.test(uri) || /^\/[^\s"'<>]+$/.test(uri);
}

export function renderCrest(symbol, logoUri, displayColor, sizeClass = "") {
  const initials = escapeHtml((symbol || "?").slice(0, 2).toUpperCase());
  const safeSym = escapeHtml(symbol || "");
  const bg = /^#[0-9a-fA-F]{3,8}$/.test(String(displayColor || "")) ? displayColor : "#262420";
  if (isSafeImageUrl(logoUri)) {
    return `<span class="token-crest ${sizeClass}" data-fallback-initials="${initials}" data-fallback-bg="${escapeHtml(bg)}"><img src="${escapeHtml(logoUri)}" alt="${safeSym}" loading="lazy" /></span>`;
  }
  return `<span class="token-crest ${sizeClass}" style="background:${escapeHtml(bg)}">${initials}</span>`;
}

export function renderCrestStack(symbols, sizeClass = "token-crest-sm") {
  const list = Array.isArray(symbols) ? symbols : [symbols];
  const inner = list
    .map((sym) => {
      const a = state.assetMap.get(sym);
      return renderCrest(sym, a?.logo_uri, a?.display_color, sizeClass);
    })
    .join("");
  return `<span class="crest-stack">${inner}</span>`;
}

export function showToast(message) {
  const region = $("toast-region");
  if (!region) return;
  try {
    if (typeof region.showPopover === "function") {
      const hasOpenDialog = Boolean(document.querySelector("dialog[open]"));
      if (hasOpenDialog && region.matches(":popover-open")) {
        region.hidePopover();
      }
      if (!region.matches(":popover-open")) {
        region.showPopover();
      }
    }
  } catch {}
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = message;
  region.appendChild(el);
  setTimeout(() => {
    el.remove();
    try {
      if (region.children.length === 0 && typeof region.hidePopover === "function" && region.matches(":popover-open")) {
        region.hidePopover();
      }
    } catch {}
  }, 4500);
}

/* ================= STORAGE ================= */
export function getAccountScopeKey(pubkey = state.walletPubkey, cluster = $("cluster-select")?.value || "mainnet") {
  if (!pubkey) return null;
  return `${cluster}:${pubkey}`;
}

export function loadScopedLivePositions(pubkey = state.walletPubkey, cluster = $("cluster-select")?.value || "mainnet") {
  const key = getAccountScopeKey(pubkey, cluster);
  if (!key) return [];
  const list = state.livePositionsByAccount[key];
  return Array.isArray(list) ? list.map((p) => ({ ...p })) : [];
}

export function loadPersistedState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (typeof saved.demoBalance === "number" && Number.isFinite(saved.demoBalance)) {
      state.demoBalance = saved.demoBalance;
    }
    if (Array.isArray(saved.practicePositions)) state.practicePositions = saved.practicePositions;
    if (Array.isArray(saved.settledPositions)) state.settledPositions = saved.settledPositions;
    if (saved.livePositionsByAccount && typeof saved.livePositionsByAccount === "object") {
      state.livePositionsByAccount = saved.livePositionsByAccount;
    }
    if (saved.forgeLeft) state.forgeLeft = String(saved.forgeLeft).toUpperCase();
    if (saved.forgeRight) state.forgeRight = String(saved.forgeRight).toUpperCase();
  } catch {}
}

export function persistState() {
  try {
    const key = getAccountScopeKey();
    if (key) {
      state.livePositionsByAccount[key] = state.livePositions;
    }
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        demoBalance: state.demoBalance,
        practicePositions: state.practicePositions,
        settledPositions: state.settledPositions.slice(0, 30),
        livePositionsByAccount: state.livePositionsByAccount,
        forgeLeft: state.forgeLeft,
        forgeRight: state.forgeRight,
      })
    );
  } catch {}
}

/* ================= DIALOG LIGHT-DISMISS FALLBACK (SAFARI) ================= */
export function initDialogFallbacks() {
  if ("closedBy" in HTMLDialogElement.prototype) return;
  const outside = (e, dialog) => {
    if (e.target !== dialog) return false;
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  document.querySelectorAll('dialog[closedby="any"]').forEach((dialog) => {
    let pressedOutside = false;
    dialog.addEventListener("pointerdown", (e) => {
      pressedOutside = outside(e, dialog);
    });
    dialog.addEventListener("pointerup", (e) => {
      if (pressedOutside && outside(e, dialog)) dialog.close();
      pressedOutside = false;
    });
  });
}


export function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}


export function explorerUrl(kind, id) {
  const safeKind = encodeURIComponent(kind);
  const safeId = encodeURIComponent(String(id || ""));
  const cluster = $("cluster-select")?.value || "mainnet";
  if (cluster === "surfpool") {
    return `https://solscan.io/${safeKind}/${safeId}?cluster=custom&customUrl=http%3A%2F%2F127.0.0.1%3A8899`;
  }
  if (cluster === "custom") {
    const custom = ($("custom-rpc-input")?.value || "").trim();
    if (custom) {
      return `https://solscan.io/${safeKind}/${safeId}?cluster=custom&customUrl=${encodeURIComponent(custom)}`;
    }
  }
  return `https://solscan.io/${safeKind}/${safeId}`;
}


export function fmtRelativeTime(ts) {
  if (!ts) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - Number(ts)) / 1000));
  if (diffSec < 60) return "just now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}


export function fmtCompactUsd(v) {
  if (!Number.isFinite(v) || v <= 0) return "$0";
  if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `$${(v / 1_000).toFixed(1)}k`;
  return fmtUsd(v, 0);
}


export function humanizeSolanaError(raw) {
  const s = String(raw || "");
  if (/AccountNotFound|uninitialized/i.test(s)) {
    return "Account not found on this cluster (either 0 SOL for fees or Phoenix Trader PDA not activated yet).";
  }
  if (/InsufficientFunds|insufficient/i.test(s)) {
    return "Not enough USDC margin inside Phoenix for this stake. Deposit USDC or lower stake.";
  }
  if (/Blockhash/i.test(s)) {
    return "Solana blockhash expired. Please try again.";
  }
  return s;
}

