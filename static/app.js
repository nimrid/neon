const STORAGE_KEY = "neon_versus_state_v1";
const BURNER_STORAGE_KEY = "neon_surfpool_burner_v1";

const state = {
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
  spotlightAutoPlay: !window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches,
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

const $ = (id) => document.getElementById(id);

/* ================= FORMATTING ================= */
function fmtUsd(v, digits = 2) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return "--";
  const n = Number(v);
  const abs = Math.abs(n).toLocaleString(undefined, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return n < 0 ? `-$${abs}` : `$${abs}`;
}

function fmtSignedUsd(v, digits = 2) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return "--";
  const n = Number(v);
  const prefix = n > 0 ? "+" : n < 0 ? "-" : "";
  const abs = Math.abs(n).toLocaleString(undefined, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
  return `${prefix}$${abs}`;
}

function fmtPrice(v) {
  if (!v || Number.isNaN(Number(v))) return "--";
  const n = Number(v);
  const digits = n < 1 ? 4 : n < 20 ? 3 : 2;
  return fmtUsd(n, digits);
}

function fmtPct(v, digits = 2) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return "--";
  const n = Number(v);
  const sign = n > 0 ? "+" : "";
  return `${sign}${n.toFixed(digits)}%`;
}

function truncateAddress(addr, chars = 4) {
  if (!addr || addr.length <= chars * 2 + 3) return addr || "";
  return `${addr.slice(0, chars)}...${addr.slice(-chars)}`;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtUsdCompact(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return "$0";
  return Number.isInteger(n) ? fmtUsd(n, 0) : fmtUsd(n, 2);
}

const BS58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58Encode(bytes) {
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

function safeShowModal(dlg) {
  if (dlg && !dlg.open) {
    dlg.showModal();
    pauseSpotlightAuto();
  }
}

function isSafeImageUrl(uri) {
  if (!uri || typeof uri !== "string") return false;
  return /^https:\/\/[^\s"'<>]+$/i.test(uri) || /^\/[^\s"'<>]+$/.test(uri);
}

function renderCrest(symbol, logoUri, displayColor, sizeClass = "") {
  const initials = escapeHtml((symbol || "?").slice(0, 2).toUpperCase());
  const safeSym = escapeHtml(symbol || "");
  const bg = /^#[0-9a-fA-F]{3,8}$/.test(String(displayColor || "")) ? displayColor : "#262420";
  if (isSafeImageUrl(logoUri)) {
    return `<span class="token-crest ${sizeClass}" data-fallback-initials="${initials}" data-fallback-bg="${escapeHtml(bg)}"><img src="${escapeHtml(logoUri)}" alt="${safeSym}" loading="lazy" /></span>`;
  }
  return `<span class="token-crest ${sizeClass}" style="background:${escapeHtml(bg)}">${initials}</span>`;
}

function renderCrestStack(symbols, sizeClass = "token-crest-sm") {
  const list = Array.isArray(symbols) ? symbols : [symbols];
  const inner = list
    .map((sym) => {
      const a = state.assetMap.get(sym);
      return renderCrest(sym, a?.logo_uri, a?.display_color, sizeClass);
    })
    .join("");
  return `<span class="crest-stack">${inner}</span>`;
}

function showToast(message) {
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
function getAccountScopeKey(pubkey = state.walletPubkey, cluster = $("cluster-select")?.value || "mainnet") {
  if (!pubkey) return null;
  return `${cluster}:${pubkey}`;
}

function loadScopedLivePositions(pubkey = state.walletPubkey, cluster = $("cluster-select")?.value || "mainnet") {
  const key = getAccountScopeKey(pubkey, cluster);
  if (!key) return [];
  const list = state.livePositionsByAccount[key];
  return Array.isArray(list) ? list.map((p) => ({ ...p })) : [];
}

function loadPersistedState() {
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

function persistState() {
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
function initDialogFallbacks() {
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

/* ================= WALLET STANDARD + LEGACY DISCOVERY ================= */
function initWalletDiscovery() {
  const register = (wallet) => {
    if (!wallet || !wallet.chains?.some((c) => c.startsWith("solana:"))) return;
    if (!state.standardWallets.some((w) => w.name === wallet.name)) {
      state.standardWallets.push(wallet);
    }
  };
  if (Array.isArray(window.navigator?.wallets)) {
    window.navigator.wallets.forEach(register);
  }
  window.addEventListener("wallet-standard:register-wallet", (event) => {
    if (typeof event.detail === "function") event.detail({ register });
  });
  window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: { register } }));
}

function getAvailableWallets() {
  const list = [];
  const seen = new Set();

  for (const w of state.standardWallets) {
    if (!seen.has(w.name)) {
      seen.add(w.name);
      list.push({ name: w.name, kind: "standard", wallet: w, tag: "Wallet Standard" });
    }
  }

  const legacy = [
    { name: "Solflare", provider: window.solflare },
    { name: "Phantom", provider: window.phantom?.solana || (window.solana?.isPhantom ? window.solana : null) },
    { name: "Backpack", provider: window.backpack?.solana || window.backpack },
    { name: "OKX Wallet", provider: window.okxwallet?.solana },
    { name: "Jupiter", provider: window.jupiter },
  ];

  for (const item of legacy) {
    if (item.provider && typeof item.provider.connect === "function" && !seen.has(item.name)) {
      seen.add(item.name);
      list.push({ name: item.name, kind: "legacy", provider: item.provider, tag: "Browser Wallet" });
    }
  }

  if (window.solana && typeof window.solana.connect === "function") {
    const label = window.solana.isSolflare
      ? "Solflare"
      : window.solana.isBackpack
      ? "Backpack"
      : window.solana.isPhantom
      ? "Phantom"
      : "Solana Wallet";
    if (!seen.has(label)) {
      seen.add(label);
      list.push({ name: label, kind: "legacy", provider: window.solana, tag: "Injected" });
    }
  }

  return list;
}

function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function findInjectedProviderByName(name) {
  const lower = String(name || "").toLowerCase();
  if (lower.includes("solflare") && window.solflare) return window.solflare;
  if (lower.includes("phantom") && (window.phantom?.solana || window.solana?.isPhantom)) {
    return window.phantom?.solana || window.solana;
  }
  if (lower.includes("backpack") && (window.backpack?.solana || window.backpack)) {
    return window.backpack?.solana || window.backpack;
  }
  if (lower.includes("okx") && window.okxwallet?.solana) return window.okxwallet.solana;
  if (lower.includes("jupiter") && window.jupiter) return window.jupiter;
  return null;
}

function withSignTimeout(promise, walletName, ms = 45000) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          `Timed out waiting for ${walletName || "wallet"} signature. Click the ${walletName || "wallet"} extension icon in your toolbar to clear or approve any pending popup.`
        )
      );
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function getOrCreateSurfpoolKeypair(forceNew = false) {
  if (!window.solanaWeb3?.Keypair) {
    throw new Error("@solana/web3.js not loaded.");
  }
  if (!forceNew) {
    try {
      const saved = localStorage.getItem(BURNER_STORAGE_KEY);
      if (saved) {
        const arr = JSON.parse(saved);
        if (Array.isArray(arr) && arr.length === 64) {
          return window.solanaWeb3.Keypair.fromSecretKey(Uint8Array.from(arr));
        }
      }
    } catch {}
  }
  const kp = window.solanaWeb3.Keypair.generate();
  try {
    localStorage.setItem(BURNER_STORAGE_KEY, JSON.stringify(Array.from(kp.secretKey)));
  } catch {}
  return kp;
}

async function connectSurfpoolTestWallet(forceNew = false) {
  const triggerBtn = $("wallet-trigger-btn");
  triggerBtn.disabled = true;
  triggerBtn.textContent = "Setting up Surfpool...";
  try {
    const kp = getOrCreateSurfpoolKeypair(forceNew);
    const pubkey = kp.publicKey.toBase58();

    // Lock cluster to Surfpool localnet fork and switch to Live Solana mode
    $("cluster-select").value = "surfpool";
    $("custom-rpc-input").classList.add("hidden");
    $("custom-rpc-label").classList.add("hidden");
    state.walletAdapter = { name: "Surfpool Test Wallet", kind: "local_burner", keypair: kp };
    state.walletPubkey = pubkey;
    state.walletName = "Surfpool Test Wallet";
    state.livePositions = loadScopedLivePositions(pubkey, "surfpool");
    state.unmatchedOnChainLegs = [];
    if (forceNew) state.phoenixUsdc = 0;

    triggerBtn.classList.add("connected");
    triggerBtn.innerHTML = `<span class="wallet-dot" aria-hidden="true"></span><span class="mono">Surfpool · ${escapeHtml(truncateAddress(pubkey))}</span>`;
    $("wallet-dialog").close();

    if (state.mode !== "live") {
      setMode("live");
    }

    await loadTraderState(pubkey);
    if (state.solBalance < 0.5 || state.walletUsdc < 100) {
      await handleFundSurfpool();
    } else {
      showToast(`Connected Surfpool Test Wallet (${truncateAddress(pubkey)})`);
    }
    renderScoreboard();
  } catch (err) {
    triggerBtn.textContent = "Connect Wallet";
    showToast(`Surfpool wallet setup failed: ${err.message}`);
  } finally {
    triggerBtn.disabled = false;
  }
}

async function signOnlyBytes(txBytes) {
  if (!state.walletAdapter) throw new Error("Connect a Solana wallet first.");

  // Built-in local Surfpool test keypair — strictly restricted to 127.0.0.1:8899
  if (state.walletAdapter.kind === "local_burner") {
    const cluster = $("cluster-select")?.value || "mainnet";
    if (cluster !== "surfpool") {
      throw new Error("Surfpool Test Wallet can only sign on Local Surfpool Fork (127.0.0.1:8899).");
    }
    if (!window.solanaWeb3) throw new Error("Solana web3 library failed to load.");
    let tx;
    try {
      tx = window.solanaWeb3.Transaction.from(txBytes);
      tx.sign(state.walletAdapter.keypair);
      return new Uint8Array(tx.serialize());
    } catch {
      tx = window.solanaWeb3.VersionedTransaction.deserialize(txBytes);
      tx.sign([state.walletAdapter.keypair]);
      return new Uint8Array(tx.serialize());
    }
  }

  // Prefer the wallet's native injected signTransaction(web3.Transaction) when available —
  // Solflare/Phantom/Backpack reliably surface the approval popup for deserialized Transaction objects,
  // whereas Solflare's Wallet Standard solana:signTransaction can stall on raw legacy Uint8Arrays.
  const injected =
    state.walletAdapter.kind === "legacy"
      ? state.walletAdapter.provider
      : findInjectedProviderByName(state.walletAdapter.name);

  if (injected && typeof injected.signTransaction === "function" && window.solanaWeb3) {
    if (!injected.isConnected && !injected.publicKey && typeof injected.connect === "function") {
      await withSignTimeout(injected.connect(), state.walletName, 20000);
    }
    let tx;
    try {
      tx = window.solanaWeb3.Transaction.from(txBytes);
    } catch {
      tx = window.solanaWeb3.VersionedTransaction.deserialize(txBytes);
    }
    const signed = await withSignTimeout(injected.signTransaction(tx), state.walletName);
    // Allow partially-signed transactions (e.g., Phoenix Mainnet onboarding co-signed server-side)
    const serialized =
      typeof signed.serialize === "function"
        ? signed.serialize({ requireAllSignatures: false, verifySignatures: false })
        : signed;
    return new Uint8Array(serialized);
  }

  if (state.walletAdapter.kind === "standard") {
    const feat = state.walletAdapter.wallet.features["solana:signTransaction"];
    if (!feat) throw new Error(`${state.walletAdapter.name} does not support signTransaction.`);
    const [res] = await withSignTimeout(
      feat.signTransaction({
        transaction: txBytes,
        account: state.walletAdapter.account,
        chain: "solana:mainnet",
      }),
      state.walletName
    );
    if (!res?.signedTransaction) throw new Error("Wallet did not return a signed transaction.");
    return new Uint8Array(res.signedTransaction);
  }

  throw new Error(`${state.walletAdapter.name} does not support signTransaction.`);
}

async function relaySignedBytes(signedBytes) {
  const cluster = $("cluster-select")?.value || "mainnet";
  const custom_rpc = $("custom-rpc-input")?.value || "";
  const res = await fetch("/api/tx/send", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      signed_tx_base64: bytesToBase64(signedBytes),
      cluster,
      custom_rpc,
      skip_preflight: false,
    }),
  });
  const data = await res.json();
  if (data.error) throw new Error(data.error);
  return data.signature;
}

async function signAndSendBytes(txBytes) {
  if (!state.walletAdapter) throw new Error("Connect a Solana wallet first.");
  const cluster = $("cluster-select")?.value || "mainnet";

  // Local Surfpool test wallet & Surfpool/Custom RPCs always sign locally and broadcast via NEON's RPC relay.
  if (state.walletAdapter.kind === "local_burner" || cluster === "surfpool" || cluster === "custom") {
    const signedBytes = await signOnlyBytes(txBytes);
    return relaySignedBytes(signedBytes);
  }

  if (state.walletAdapter.kind === "standard") {
    const feat = state.walletAdapter.wallet.features["solana:signAndSendTransaction"];
    if (!feat) {
      const signedBytes = await signOnlyBytes(txBytes);
      return relaySignedBytes(signedBytes);
    }
    const [res] = await withSignTimeout(
      feat.signAndSendTransaction({
        transaction: txBytes,
        account: state.walletAdapter.account,
        chain: "solana:mainnet",
      }),
      state.walletName
    );
    if (res?.signature) {
      return typeof res.signature === "string"
        ? res.signature
        : base58Encode(new Uint8Array(res.signature));
    }
    return "confirmed";
  }

  if (!window.solanaWeb3) throw new Error("Solana web3 library failed to load.");
  let tx;
  try {
    tx = window.solanaWeb3.Transaction.from(txBytes);
  } catch {
    tx = window.solanaWeb3.VersionedTransaction.deserialize(txBytes);
  }
  const res = await withSignTimeout(
    state.walletAdapter.provider.signAndSendTransaction(tx),
    state.walletName
  );
  return res?.signature || String(res);
}

function explorerUrl(kind, id) {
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

function updateHeaderStatusPill() {
  const count = state.assets.length || 102;
  const dotCls = state.wsConnected ? "pulse-dot ws-live" : "pulse-dot";
  const suffix = state.wsConnected ? "LIVE WS" : "PHOENIX ASSETS";
  $("asset-count-pill").innerHTML = `<span class="${dotCls}" aria-hidden="true"></span><span>${count} ${suffix}</span>`;
}

function flashElement(el, dir) {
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

function applyLiveMids(mids, animate = true) {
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

function connectPriceStream() {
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
async function loadMatchups(silent = false) {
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

/* ================= INTERACTIVE SVG SPREAD CHART RENDERER ================= */
function fmtChartTimestamp(tsSec) {
  if (!tsSec) return "";
  const d = new Date(Number(tsSec) * 1000);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function attachChartHover(svgEl) {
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

function renderSpreadSvg(svgEl, points, isDark = false, emptyMsg = "Live spread curve loading...", meta = null) {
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

async function fetchAndRenderHistory(left, right, svgEl, deltaEl, isDark = false, tfMode = "24h") {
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

/* ================= SPOTLIGHT MAIN EVENT (AUTO-CAROUSEL) ================= */
const SPOTLIGHT_INTERVAL_MS = 7000;

function getSpotlightPool() {
  const featured = state.curated.filter((m) => m.featured);
  return featured.length ? featured : state.curated.slice(0, 3);
}

function isSpotlightEffectivelyPaused() {
  return (
    !state.spotlightAutoPlay ||
    state.spotlightHoverPaused ||
    document.hidden ||
    Boolean(document.querySelector("dialog[open]"))
  );
}

function syncSpotlightAutoControls(resetBar = false) {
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

function scheduleSpotlightAdvance(reset = false) {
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

function pauseSpotlightAuto() {
  if (state.spotlightTimer) {
    clearTimeout(state.spotlightTimer);
    state.spotlightTimer = null;
    const elapsed = Date.now() - state.spotlightTickStart;
    state.spotlightRemainingMs = Math.max(400, state.spotlightRemainingMs - elapsed);
  }
  syncSpotlightAutoControls(false);
}

function renderSpotlight() {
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
      : `<span class="mono">Cross-Margin Netted · Up to ${Math.max(1, Math.floor(m.max_pair_leverage || 5))}x</span>`;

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
function formatCategoryLabel(cat) {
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

function renderSquadsGrid() {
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

function renderArenasGrid() {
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

/* ================= TALE OF THE TAPE (QUICK-INSPECT MODAL: 1v1 + SQUADS) ================= */
function openTapeDialog(leftSym, rightSym, title = "Tale of the Tape") {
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

function openSquadTapeDialog(sq) {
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

async function fetchAndRenderSquadHistory(leftSyms, rightSyms, leftName, rightName, svgEl, deltaEl, isDark = false, tfMode = "7d") {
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

async function renderTapeModal() {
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
        : `<strong>Dollar-Neutral Basket:</strong> Equal USD exposure on both teams (${escapeHtml(leftSyms.join(" + "))} vs ${escapeHtml(rightSyms.join(" + "))}) — netted inside one Phoenix Cross-Margin account.`;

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

/* ================= CREATE CUSTOM MATCHUP FORGE ================= */
function renderFighterBox(el, asset) {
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

function renderForge() {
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

function bindForgePicker(side) {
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

/* ================= SCOREBOARD & LIVE P&L (1v1 + SQUADS) ================= */
function computePositionMetrics(pos) {
  if (pos.isSquad && Array.isArray(pos.longSymbols) && Array.isArray(pos.shortSymbols)) {
    const ep = pos.entryPrices || {};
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
    return { currLong: 0, currShort: 0, longMovePct, shortMovePct, spreadPct, pnlPct, pnlUsd };
  }

  const longAsset = state.assetMap.get(pos.winner);
  const shortAsset = state.assetMap.get(pos.rival);
  const currLong = longAsset?.mark_price || pos.entryLongPrice;
  const currShort = shortAsset?.mark_price || pos.entryShortPrice;

  const longMovePct = pos.entryLongPrice > 0 ? ((currLong - pos.entryLongPrice) / pos.entryLongPrice) * 100 : 0;
  const shortMovePct = pos.entryShortPrice > 0 ? ((currShort - pos.entryShortPrice) / pos.entryShortPrice) * 100 : 0;
  const spreadPct = longMovePct - shortMovePct;
  const pnlPct = spreadPct * pos.leverage;
  const pnlUsd = pos.stake * (pnlPct / 100);
  return { currLong, currShort, longMovePct, shortMovePct, spreadPct, pnlPct, pnlUsd };
}

function evaluatePracticeGuardrails() {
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

function computeSingleLegMetrics(leg) {
  const asset = state.assetMap.get(leg.symbol);
  const currPrice = asset?.mark_price || leg.entry_price || 0;
  const entryPrice = leg.entry_price || currPrice || 1;
  const rawMove = entryPrice > 0 ? ((currPrice - entryPrice) / entryPrice) * 100 : 0;
  const dirMove = leg.side === "long" ? rawMove : -rawMove;
  const pnlUsd = (leg.notional_usd || 0) * (dirMove / 100);
  return { currPrice, dirMove, pnlUsd };
}

function updateHealthPillInPlace(liveEquity = 0) {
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
  for (const pos of state.livePositions) {
    const legNotional = Math.max(0, Number(pos.stake || 0) * Number(pos.leverage || 1));
    grossExposure += legNotional * 2;
    const { cap } = getPairMaxLeverage(pos.winner, pos.rival);
    // Conservative Phoenix maintenance margin estimate (~half initial margin, min 2.5% per leg)
    const mmRate = Math.max(0.025, 0.5 / Math.max(1, cap));
    maintMarginUsd += legNotional * mmRate;
  }
  for (const leg of state.unmatchedOnChainLegs) {
    const notional = Math.max(0, Number(leg.notional_usd || 0));
    grossExposure += notional;
    const maxLev = Math.max(1, Math.floor(state.assetMap.get(leg.symbol)?.max_leverage || 5));
    maintMarginUsd += notional * Math.max(0.025, 0.5 / maxLev);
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
  textEl.textContent = `Health: ${status} (${Math.round(bufferPct)}%)`;
  pill.title = `Live Equity: ${fmtUsd(liveEquity)} · Gross Exposure: ${fmtUsd(grossExposure, 0)} · Est. Maint. Margin: ${fmtUsd(maintMarginUsd)}`;
}

function updateBalancePillInPlace() {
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

function patchActiveScoreboardInPlace() {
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
      const liqBuf = Math.max(0, (85 + m.pnlPct) / Math.max(1, Number(pos.leverage || 1)));
      liqEl.textContent = `Liq buffer: -${liqBuf.toFixed(1)}% spread`;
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

function settlePracticePosition(pos, metrics, reason = "Cashed Out") {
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

function renderScoreboard() {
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
        const liqBuf = Math.max(0, (85 + m.pnlPct) / Math.max(1, levNum));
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
                <div class="active-sub">${subMeta} · <span class="mono liq-chip" data-live-liq>Liq buffer: -${liqBuf.toFixed(1)}% spread</span></div>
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

function fmtRelativeTime(ts) {
  if (!ts) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - Number(ts)) / 1000));
  if (diffSec < 60) return "just now";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

function openHistoryDialog() {
  renderHistoryModal();
  safeShowModal($("history-dialog"));
}

function renderHistoryModal() {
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

async function handleFlipMatchup(posId) {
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

async function handleCashOut(posId) {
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
    showToast(`Cashed out ${pos.winner} vs ${pos.rival} on Phoenix!`);
    if (cluster === "mainnet" && state.walletAdapter.kind !== "local_burner") {
      await new Promise((r) => setTimeout(r, 2000));
    }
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

async function handleCloseSingleLeg(leg, legKey) {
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

/* ================= MATCHUP SLIP DIALOG ================= */
function getPairMaxLeverage(winner, rival) {
  const wa = state.assetMap.get(winner);
  const ra = state.assetMap.get(rival);
  const wl = Math.max(1, Math.floor(wa?.max_leverage || 5));
  const rl = Math.max(1, Math.floor(ra?.max_leverage || 5));
  const cap = Math.min(wl, rl);
  const cappedBy = wl < rl ? winner : rl < wl ? rival : `${winner} & ${rival}`;
  return { cap, wl, rl, cappedBy };
}

function openSlip(winner, rival, corner = "a", prefill = null) {
  const wa = state.assetMap.get(winner);
  const ra = state.assetMap.get(rival);
  if (!wa || !ra || !(wa.mark_price > 0) || !(ra.mark_price > 0)) {
    showToast("Live Phoenix prices are still loading — try again in a second.");
    return;
  }
  const { cap } = getPairMaxLeverage(winner, rival);
  const lev = prefill?.leverage ? Math.max(1, Math.min(cap, Math.round(Number(prefill.leverage)))) : Math.min(2, cap);
  state.slip = { winner, rival, corner, leverage: lev };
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

async function fetchOrderbookCached(symbol, signal) {
  const cached = state.orderbookCache.get(symbol);
  if (cached && Date.now() - cached.ts < 10000) return cached.book;
  const res = await fetch(`/api/orderbook/${encodeURIComponent(symbol)}`, { signal });
  if (!res.ok) throw new Error(`Orderbook HTTP ${res.status}`);
  const book = await res.json();
  state.orderbookCache.set(symbol, { ts: Date.now(), book });
  return book;
}

function computeBookImpact(levels, mid, notionalUsd) {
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

function fmtCompactUsd(v) {
  if (!Number.isFinite(v) || v <= 0) return "$0";
  if (v >= 1_000_000) return `$${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `$${(v / 1_000).toFixed(1)}k`;
  return fmtUsd(v, 0);
}

function scheduleSlipClobPreview(immediate = false) {
  if (state.clobTimer) clearTimeout(state.clobTimer);
  const run = async () => {
    const el = $("slip-clob-quality");
    if (!el || !$("slip-dialog")?.open) return;
    const { winner, rival } = state.slip;
    const stake = Number($("slip-stake").value) || 0;
    const lev = getSlipLeverage();
    const legNotional = Math.max(5, stake * lev);

    if (state.clobController) state.clobController.abort();
    const ctrl = new AbortController();
    state.clobController = ctrl;

    el.className = "mono";
    el.textContent = "Checking Phoenix CLOB depth...";
    try {
      const [longBook, shortBook] = await Promise.all([
        fetchOrderbookCached(winner, ctrl.signal),
        fetchOrderbookCached(rival, ctrl.signal),
      ]);
      if (ctrl.signal.aborted) return;

      const longMid = Number(longBook.mid) || state.assetMap.get(winner)?.mark_price || 0;
      const shortMid = Number(shortBook.mid) || state.assetMap.get(rival)?.mark_price || 0;
      const longRes = computeBookImpact(longBook.asks, longMid, legNotional);
      const shortRes = computeBookImpact(shortBook.bids, shortMid, legNotional);

      const minDepth = Math.min(longRes.depthUsd, shortRes.depthUsd);
      if (longRes.impactPct === null || shortRes.impactPct === null) {
        el.className = "mono clob-warn";
        el.textContent = "Thin / after-hours CLOB — verify fill";
        return;
      }
      const totalImpact = longRes.impactPct + shortRes.impactPct;
      if (!longRes.filled || !shortRes.filled || totalImpact >= 1.0) {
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

function getSlipLeverage() {
  return Math.max(1, Number(state.slip.leverage || 2));
}

function setSlipLeverage(val) {
  const { cap } = getPairMaxLeverage(state.slip.winner, state.slip.rival);
  state.slip.leverage = Math.max(1, Math.min(cap, Math.round(Number(val) || 1)));
  updateSlipUI();
}

function updateSlipUI() {
  const { winner, rival, corner } = state.slip;
  const winAsset = state.assetMap.get(winner);
  const rivAsset = state.assetMap.get(rival);
  const { cap, cappedBy } = getPairMaxLeverage(winner, rival);
  if (state.slip.leverage > cap) state.slip.leverage = cap;
  const stake = parseFloat($("slip-stake").value) || 0;
  const lev = getSlipLeverage();
  const isIso = Boolean(winAsset?.isolated_only || rivAsset?.isolated_only);

  $("slip-mode-badge").textContent = state.mode === "practice" ? "PRACTICE ARENA" : "LIVE SOLANA";
  $("slip-title").textContent = `Back ${winner} over ${rival}`;

  // Dynamic per-market max leverage presets & slider
  $("slip-max-lev-hint").textContent = `Pair max: ${cap}x (${cappedBy})`;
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
    ${renderCrest(winner, winAsset?.logo_uri, winAsset?.display_color, "token-crest-xs")}
    <span>LONG ${escapeHtml(winner)}</span>
  `;
  $("slip-rival-chip").innerHTML = `
    <span>SHORT ${escapeHtml(rival)}</span>
    ${renderCrest(rival, rivAsset?.logo_uri, rivAsset?.display_color, "token-crest-xs")}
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
  $("outcome-win-label").textContent = `${winner} beats ${rival} by +5%`;
  $("outcome-win-val").textContent = `${fmtSignedUsd(deltaUsd)} (+${deltaPct}%)`;
  $("outcome-crash-val").textContent = `${fmtSignedUsd(deltaUsd)} (Still win)`;
  $("outcome-lose-label").textContent = `${rival} beats ${winner} by +5%`;
  $("outcome-lose-val").textContent = `${fmtSignedUsd(-deltaUsd)} (-${deltaPct}%)`;

  const netFunding = (rivAsset?.annualized_funding_pct || 0) - (winAsset?.annualized_funding_pct || 0);
  $("outcome-funding-note").textContent =
    netFunding >= 0.5
      ? `Funding tailwind: holding this matchup currently pays ~+${netFunding.toFixed(1)}% APR in net perp funding.`
      : netFunding <= -0.5
      ? `Funding cost: holding this matchup currently costs ~${netFunding.toFixed(1)}% APR in net perp funding.`
      : `Near-zero net funding rate between ${winner} and ${rival}.`;

  const legNotional = stake * lev;
  $("slip-legs-summary").textContent = `Long ${fmtUsd(legNotional, 0)} ${winner} · Short ${fmtUsd(legNotional, 0)} ${rival}`;
  $("slip-exec-mode").textContent =
    state.mode === "practice"
      ? "Instant Demo Entry (Live Phoenix Prices)"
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
      ? `Lock In ${fmtUsdCompact(stake)} Matchup`
      : state.walletPubkey
      ? `Sign & Enter ${fmtUsdCompact(stake)} Matchup`
      : "Connect Wallet to Enter";

  if ($("slip-dialog")?.open) {
    scheduleSlipClobPreview(false);
  }
}

function validateSlipStake() {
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

async function handleSlipSubmit(e) {
  e.preventDefault();
  const stake = validateSlipStake();
  if (!stake) {
    $("slip-stake").focus();
    return;
  }

  const { winner, rival } = state.slip;
  const winAsset = state.assetMap.get(winner);
  const rivAsset = state.assetMap.get(rival);
  if (!winAsset || !rivAsset || !(winAsset.mark_price > 0) || !(rivAsset.mark_price > 0)) {
    showToast("Live Phoenix prices are required before entering a matchup.");
    return;
  }
  const leverage = getSlipLeverage();
  const guardEnabled = $("slip-guard-toggle").checked;
  const tpPct = Math.max(5, Math.abs(parseFloat($("slip-tp").value) || 25));
  const slPct = Math.max(5, Math.abs(parseFloat($("slip-sl").value) || 15));

  if (state.mode === "practice") {
    state.demoBalance = Math.round((state.demoBalance - stake) * 100) / 100;
    state.practicePositions.unshift({
      id: `prac-${Date.now()}`,
      mode: "practice",
      winner,
      rival,
      stake,
      leverage,
      entryLongPrice: winAsset.mark_price,
      entryShortPrice: rivAsset.mark_price,
      guardEnabled,
      tpPct,
      slPct,
      openedAt: Date.now(),
    });
    persistState();
    renderScoreboard();
    $("slip-dialog").close();
    showToast(`Matchup live! Backing ${winner} over ${rival} (${fmtUsdCompact(stake)} @ ${leverage}x)`);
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
  statusBox.textContent = `1/3 Building Phoenix pair & running Solana RPC preflight...`;

  try {
    const res = await fetch("/api/tx/matchup/open", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        authority: state.walletPubkey,
        long_symbol: winner,
        short_symbol: rival,
        stake_usd: stake,
        leverage,
        long_price: winAsset.mark_price,
        short_price: rivAsset.mark_price,
        slippage_bps: 150,
        cluster: $("cluster-select").value,
        custom_rpc: $("custom-rpc-input").value,
      }),
    });
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    if (!Array.isArray(data.txs) || data.txs.length === 0) {
      throw new Error("Server returned no executable transactions.");
    }

    const modeLabel = data.atomic ? "Atomic 1-Tx Bundle" : "2-Step Ordered Pair";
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
        statusBox.textContent = `Warning: Leg 1 (${winner}) was submitted, but Leg 2 (${rival}) failed: ${humanizeSolanaError(sendErr.message)}. Refreshing your live on-chain positions so you can close or hedge the open leg.`;
        await loadTraderState(state.walletPubkey);
        return;
      }
      throw sendErr;
    }

    statusBox.className = "tx-status-box ok";
    statusBox.innerHTML = `<strong>Matchup submitted on Solana!</strong> <a href="${escapeHtml(explorerUrl("tx", lastSig))}" target="_blank" rel="noreferrer">View on Solscan ↗</a>`;

    state.livePositions.unshift({
      id: `live-${Date.now()}`,
      mode: "live",
      winner,
      rival,
      stake,
      leverage,
      entryLongPrice: winAsset.mark_price,
      entryShortPrice: rivAsset.mark_price,
      longBaseLots: data.long_base_lots,
      shortBaseLots: data.short_base_lots,
      guardEnabled,
      tpPct,
      slPct,
      openedAt: Date.now(),
      sig: lastSig,
    });
    persistState();
    renderScoreboard();
    showToast(`Live matchup locked: ${winner} over ${rival}`);
    const submittedAuthority = state.walletPubkey;
    setTimeout(() => {
      if (state.walletPubkey === submittedAuthority) {
        loadTraderState(submittedAuthority);
      }
    }, 2500);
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

function renderSlipPreflightRecovery(statusBox, modeLabel, pf, stake) {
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

function humanizeSolanaError(raw) {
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

/* ================= WALLET & PHOENIX ACCOUNT FLOWS ================= */
function openWalletDialog() {
  if (state.walletPubkey) {
    $("wallet-disconnected-view").classList.add("hidden");
    $("wallet-connected-view").classList.remove("hidden");
    $("connected-wallet-name").textContent = state.walletName || "Solana Wallet";
    $("connected-address").textContent = truncateAddress(state.walletPubkey, 6);
    $("connected-address").title = state.walletPubkey;
    $("explorer-account-link").href = explorerUrl("account", state.walletPubkey);
    const cluster = $("cluster-select").value;
    $("connected-cluster-chip").textContent = cluster === "surfpool" ? "Surfpool" : cluster === "custom" ? "Custom RPC" : "Mainnet";
    $("wallet-surfpool-fund-btn").classList.toggle("hidden", cluster !== "surfpool" || !state.surfpoolEnabled);
  } else {
    $("wallet-disconnected-view").classList.remove("hidden");
    $("wallet-connected-view").classList.add("hidden");
    const wallets = getAvailableWallets();
    const listEl = $("wallet-list");
    const surfpoolBtnHtml = state.surfpoolEnabled
      ? `
      <button type="button" class="wallet-opt-btn" id="connect-surfpool-burner-btn" style="background:var(--ink);color:var(--bg);border-color:var(--ink)">
        <span>⚡ Surfpool Test Wallet</span>
        <span class="volt-tag">LOCALNET · NO EXTENSION</span>
      </button>`
      : "";
    if (!wallets.length) {
      listEl.innerHTML =
        surfpoolBtnHtml +
        `
        <div class="connected-card" style="margin:6px 0 0">
          <div style="font-weight:700">No browser wallet detected</div>
          <div style="font-size:13px;color:var(--ink-muted)">${
            state.surfpoolEnabled
              ? "Use the Surfpool Test Wallet above for localnet testing, or install Solflare / Phantom for Mainnet."
              : "Install Solflare, Phantom, or Backpack to connect and trade live on Solana Mainnet."
          }</div>
        </div>`;
    } else {
      listEl.innerHTML =
        surfpoolBtnHtml +
        wallets
          .map(
            (w, idx) => `
          <button type="button" class="wallet-opt-btn" data-wallet-idx="${idx}">
            <span>${escapeHtml(w.name)}</span>
            <span class="cat-stamp">${escapeHtml(w.tag)}</span>
          </button>`
          )
          .join("");
      listEl.querySelectorAll(".wallet-opt-btn[data-wallet-idx]").forEach((btn) => {
        btn.addEventListener("click", () => connectWallet(wallets[Number(btn.dataset.walletIdx)]));
      });
    }
    $("connect-surfpool-burner-btn")?.addEventListener("click", () => connectSurfpoolTestWallet(false));
  }
  safeShowModal($("wallet-dialog"));
}

async function connectWallet(entry) {
  const triggerBtn = $("wallet-trigger-btn");
  triggerBtn.disabled = true;
  triggerBtn.textContent = "Connecting...";
  try {
    let pubkey = null;
    if (entry.kind === "standard") {
      const feat = entry.wallet.features["standard:connect"];
      if (!feat) throw new Error(`${entry.name} missing standard:connect`);
      const res = await feat.connect();
      const account = res.accounts?.[0];
      if (!account) throw new Error("No account returned.");
      pubkey = account.address;
      state.walletAdapter = { ...entry, account };
    } else {
      const res = await entry.provider.connect();
      const pk = res?.publicKey || entry.provider.publicKey;
      if (!pk) throw new Error("No public key returned.");
      pubkey = pk.toString();
      state.walletAdapter = entry;
    }

    state.walletPubkey = pubkey;
    state.walletName = entry.name;
    const cluster = $("cluster-select")?.value || "mainnet";
    state.livePositions = loadScopedLivePositions(pubkey, cluster);
    state.unmatchedOnChainLegs = [];
    triggerBtn.classList.add("connected");
    triggerBtn.innerHTML = `<span class="wallet-dot" aria-hidden="true"></span><span class="mono">${escapeHtml(truncateAddress(pubkey))}</span>`;
    $("wallet-dialog").close();
    showToast(`Connected ${entry.name} (${truncateAddress(pubkey)})`);
    await loadTraderState(pubkey);
    renderScoreboard();
  } catch (err) {
    triggerBtn.textContent = "Connect Wallet";
    if (!/reject|cancel|declined/i.test(err.message)) {
      showToast(`Wallet connection failed: ${err.message}`);
    }
  } finally {
    triggerBtn.disabled = false;
  }
}

function disconnectWallet() {
  const wasBurner = state.walletAdapter?.kind === "local_burner";
  state.traderStateReqId++;
  state.walletPubkey = null;
  state.walletAdapter = null;
  state.walletName = null;
  state.phoenixOnboarded = false;
  state.phoenixUsdc = 0;
  state.isolatedUsdc = 0;
  state.solBalance = 0;
  state.walletUsdc = 0;
  state.livePositions = [];
  state.unmatchedOnChainLegs = [];
  state.closingIds.clear();
  if (wasBurner && $("cluster-select")) {
    $("cluster-select").value = "mainnet";
    $("custom-rpc-input").classList.add("hidden");
    $("custom-rpc-label").classList.add("hidden");
    $("wallet-surfpool-fund-btn").classList.add("hidden");
    $("connected-cluster-chip").textContent = "Mainnet";
  }
  const btn = $("wallet-trigger-btn");
  btn.classList.remove("connected");
  btn.textContent = "Connect Wallet";
  $("wallet-dialog").close();
  renderScoreboard();
  if ($("slip-dialog").open) updateSlipUI();
  if ($("deposit-dialog").open) updateCashDialogUI();
  showToast("Wallet disconnected.");
}

async function loadTraderState(authority) {
  if (!authority) return;
  const cluster = $("cluster-select")?.value || "mainnet";
  const customRpc = $("custom-rpc-input")?.value || "";
  const reqId = ++state.traderStateReqId;
  try {
    const qs = new URLSearchParams({ cluster, custom_rpc: customRpc });
    const res = await fetch(`/api/trader/${encodeURIComponent(authority)}?${qs.toString()}`);
    const data = await res.json();
    if (reqId !== state.traderStateReqId) return;
    if (state.walletPubkey !== authority || ($("cluster-select")?.value || "mainnet") !== cluster) return;
    if (data.error) throw new Error(data.error);

    state.solBalance = Number(data.sol_balance || 0);
    state.walletUsdc = Number(data.wallet_usdc || 0);
    state.phoenixOnboarded = Boolean(data.trader_pda_exists);
    state.phoenixUsdc =
      data.phoenix_usdc !== null && data.phoenix_usdc !== undefined ? Number(data.phoenix_usdc) : 0;
    state.isolatedUsdc =
      data.isolated_usdc !== null && data.isolated_usdc !== undefined ? Number(data.isolated_usdc) : 0;

    // Reconcile real on-chain Phoenix Trader PDA + isolated subaccount open positions
    if (Array.isArray(data.onchain_positions)) {
      syncOnChainLivePositions(data.onchain_positions);
    }

    const clusterName = cluster === "surfpool" ? "Surfpool" : cluster === "custom" ? "Custom RPC" : "Mainnet";
    const statusParts = [
      `${state.solBalance.toFixed(2)} SOL`,
      `${fmtUsd(state.walletUsdc)} wallet USDC`,
      state.phoenixOnboarded
        ? state.phoenixUsdc > 0
          ? `Phoenix Active · ${fmtUsd(state.phoenixUsdc)} margin`
          : `Phoenix Active (${clusterName})`
        : `Phoenix Not Activated (${clusterName})`,
    ];
    $("wallet-phoenix-status").textContent = statusParts.join(" · ");
  } catch (err) {
    if (reqId !== state.traderStateReqId) return;
    state.phoenixOnboarded = false;
    state.phoenixUsdc = 0;
    $("wallet-phoenix-status").textContent = `Could not inspect on-chain state on ${cluster}: ${err?.message || "RPC error"}`;
  }
  renderScoreboard();
  if ($("slip-dialog").open) updateSlipUI();
  if ($("deposit-dialog").open) updateCashDialogUI();
}

function syncOnChainLivePositions(onchain) {
  // Track remaining unmatched base_lots per (symbol, side) across both cross-margin & isolated subaccounts
  const pool = onchain.map((p) => ({
    ...p,
    remainingLots: Number(p.base_lots || 0),
  }));

  const findMatchingLeg = (sym, side) =>
    pool.find((p) => p.symbol === sym && p.side === side && p.remainingLots > 0);

  // Count how many local matchups share a given (symbol, side) so we don't clobber per-matchup lots
  const shareCounts = new Map();
  for (const pos of state.livePositions) {
    const lk = `${pos.winner}:long`;
    const sk = `${pos.rival}:short`;
    shareCounts.set(lk, (shareCounts.get(lk) || 0) + 1);
    shareCounts.set(sk, (shareCounts.get(sk) || 0) + 1);
  }

  const now = Date.now();
  const kept = [];

  for (const pos of state.livePositions) {
    const longLeg = findMatchingLeg(pos.winner, "long");
    const shortLeg = findMatchingLeg(pos.rival, "short");

    if (longLeg && shortLeg) {
      const longShared = (shareCounts.get(`${pos.winner}:long`) || 1) > 1;
      const shortShared = (shareCounts.get(`${pos.rival}:short`) || 1) > 1;
      const nextLongLots =
        longShared && pos.longBaseLots > 0
          ? Math.min(pos.longBaseLots, longLeg.remainingLots)
          : longLeg.remainingLots;
      const nextShortLots =
        shortShared && pos.shortBaseLots > 0
          ? Math.min(pos.shortBaseLots, shortLeg.remainingLots)
          : shortLeg.remainingLots;
      longLeg.remainingLots = Math.max(0, longLeg.remainingLots - nextLongLots);
      shortLeg.remainingLots = Math.max(0, shortLeg.remainingLots - nextShortLots);

      kept.push({
        ...pos,
        longBaseLots: nextLongLots,
        shortBaseLots: nextShortLots,
        entryLongPrice: longLeg.entry_price || pos.entryLongPrice,
        entryShortPrice: shortLeg.entry_price || pos.entryShortPrice,
      });
    } else if (now - (pos.openedAt || 0) < 25000) {
      // Confirmation grace window for freshly submitted Mainnet transactions
      kept.push(pos);
    }
  }

  // Pair any newly discovered on-chain long + short legs cleanly
  const remainingLongs = pool.filter((p) => p.side === "long" && p.remainingLots > 0);
  const remainingShorts = pool.filter((p) => p.side === "short" && p.remainingLots > 0);
  const pairCount = Math.min(remainingLongs.length, remainingShorts.length);
  for (let i = 0; i < pairCount; i++) {
    const l = remainingLongs[i];
    const s = remainingShorts[i];
    const avgNotional = Math.max(((l.notional_usd || 0) + (s.notional_usd || 0)) / 2, 1);
    l.remainingLots = 0;
    s.remainingLots = 0;
    kept.push({
      id: `chain-${l.symbol}-${s.symbol}-${l.subaccount_index || 0}-${s.subaccount_index || 0}`,
      mode: "live",
      externalSync: true,
      winner: l.symbol,
      rival: s.symbol,
      stake: Math.round(avgNotional * 100) / 100,
      leverage: 1,
      entryLongPrice: l.entry_price || state.assetMap.get(l.symbol)?.mark_price || 1,
      entryShortPrice: s.entry_price || state.assetMap.get(s.symbol)?.mark_price || 1,
      longBaseLots: l.base_lots,
      shortBaseLots: s.base_lots,
      guardEnabled: false,
      tpPct: 25,
      slPct: 15,
      openedAt: now,
    });
  }

  // Surface any remaining unpaired single on-chain legs so the user never has hidden exposure
  state.unmatchedOnChainLegs = pool
    .filter((p) => p.remainingLots > 0)
    .map((p) => ({ ...p, base_lots: p.remainingLots }));

  state.livePositions = kept;
  persistState();
}

async function handleFundSurfpool() {
  if (!state.walletPubkey) {
    openWalletDialog();
    return;
  }
  try {
    showToast("Funding wallet on local Surfpool (+5 SOL & $2,500 test USDC)...");
    const res = await fetch("/api/surfpool/fund", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        authority: state.walletPubkey,
        sol_amount: 5,
        usdc_amount: 2500,
      }),
    });
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    showToast("Surfpool wallet funded with 5 SOL & $2,500 USDC!");
    await loadTraderState(state.walletPubkey);
  } catch (err) {
    showToast(`Surfpool fund failed: ${err.message}`);
  }
}

async function handleOnboardPhoenix(inlineBox = null) {
  if (!state.walletPubkey || !state.walletAdapter) {
    openWalletDialog();
    return;
  }
  const cluster = $("cluster-select")?.value || "mainnet";
  const clusterLabel = cluster === "surfpool" ? "Surfpool (127.0.0.1:8899)" : cluster === "custom" ? "Custom RPC" : "Solana Mainnet";
  const setProgress = (msg, kind = "") => {
    if (inlineBox) {
      inlineBox.className = kind ? `tx-status-box ${kind}` : "tx-status-box";
      inlineBox.textContent = msg;
    }
    if ($("wallet-dialog").open && $("wallet-phoenix-status")) {
      $("wallet-phoenix-status").textContent = msg;
    }
    showToast(msg);
  };

  const walletBtn = $("wallet-onboard-btn");
  const inlineScoreBtn = $("onboard-inline-btn");
  if (walletBtn) walletBtn.disabled = true;
  if (inlineScoreBtn) inlineScoreBtn.disabled = true;

  try {
    setProgress("1/3 Building Phoenix Cross-Margin activation transaction...");
    const res = await fetch("/api/tx/onboard", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        authority: state.walletPubkey,
        cluster,
        custom_rpc: $("custom-rpc-input").value,
      }),
    });
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    if (data.preflight && !data.preflight.ok) {
      throw new Error(data.preflight.err || "Onboard simulation failed (check SOL balance on this cluster)");
    }

    const cu = data.preflight?.units_consumed ? ` (${data.preflight.units_consumed.toLocaleString()} CU)` : "";
    setProgress(`2/3 Preflight passed${cu}. Approve in ${state.walletName || "wallet"}...`);

    const bytes = Uint8Array.from(atob(data.tx_base64), (c) => c.charCodeAt(0));
    const signedBytes = await signOnlyBytes(bytes);

    setProgress(`3/3 Submitting activation & enabling trading capabilities on ${clusterLabel}...`);
    const subRes = await fetch("/api/tx/onboard-submit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        authority: state.walletPubkey,
        signed_tx_base64: bytesToBase64(signedBytes),
        cluster,
        custom_rpc: $("custom-rpc-input").value,
      }),
    });
    const subData = await subRes.json();
    if (subData.error) throw new Error(subData.error);
    const sig = subData.signature;

    setProgress(`✓ Activated on ${clusterLabel}! Sig: ${truncateAddress(sig, 6)} — now deposit USDC.`, "ok");
    if (inlineBox) {
      inlineBox.innerHTML = `
        <div><strong>Phoenix Cross-Margin activated on ${escapeHtml(clusterLabel)}!</strong></div>
        <div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">
          <button type="button" class="btn btn-ink btn-sm" id="post-onboard-deposit-btn">Next: Deposit USDC →</button>
          <a class="btn btn-outline btn-sm" href="${escapeHtml(explorerUrl("tx", sig))}" target="_blank" rel="noreferrer">Solscan ↗</a>
        </div>`;
      $("post-onboard-deposit-btn")?.addEventListener("click", () => {
        $("slip-dialog").close();
        openCashDialog("deposit");
      });
    }
    const onboardedAuthority = state.walletPubkey;
    setTimeout(() => {
      if (state.walletPubkey === onboardedAuthority) loadTraderState(onboardedAuthority);
    }, 1500);
  } catch (err) {
    console.error("[NEON] Phoenix activation error:", err);
    if (/reject|cancel|declined/i.test(err.message)) {
      setProgress("Activation cancelled in wallet.");
    } else {
      setProgress(`Activation error: ${err.message}`, "err");
    }
  } finally {
    if (walletBtn) walletBtn.disabled = false;
    if (inlineScoreBtn) inlineScoreBtn.disabled = false;
  }
}

function openCashDialog(mode = "deposit", prefillAmount = null) {
  state.cashMode = mode;
  if (prefillAmount !== null && Number.isFinite(Number(prefillAmount)) && Number(prefillAmount) > 0) {
    $("deposit-amount").value = String(prefillAmount);
  }
  $("deposit-tx-status").className = "tx-status-box hidden";
  updateCashDialogUI();
  safeShowModal($("deposit-dialog"));
}

function updateCashDialogUI() {
  const isWithdraw = state.cashMode === "withdraw";
  $("tab-deposit").classList.toggle("active", !isWithdraw);
  $("tab-deposit").setAttribute("aria-selected", String(!isWithdraw));
  $("tab-withdraw").classList.toggle("active", isWithdraw);
  $("tab-withdraw").setAttribute("aria-selected", String(isWithdraw));

  const avail = isWithdraw ? state.phoenixUsdc : state.walletUsdc;
  $("cash-avail-hint").textContent = isWithdraw
    ? `Phoenix margin: ${fmtUsd(avail)}`
    : `Wallet USDC: ${fmtUsd(avail)}`;
  $("cash-dialog-sub").textContent = isWithdraw
    ? "Withdraw free USDC from your Phoenix Cross-Margin account straight back to your Solana wallet."
    : "Funds stay non-custodial inside your personal Phoenix Cross-Margin account on Solana.";

  const val = Number($("deposit-amount").value) || 0;
  $("confirm-deposit-btn").textContent = isWithdraw
    ? `Withdraw ${fmtUsdCompact(val)} USDC`
    : `Deposit ${fmtUsdCompact(val)} USDC`;
}

async function handleDepositSubmit(e) {
  e.preventDefault();
  if (!state.walletPubkey || !state.walletAdapter) {
    $("deposit-dialog").close();
    openWalletDialog();
    return;
  }
  const isWithdraw = state.cashMode === "withdraw";
  const raw = $("deposit-amount").value.trim();
  const amount = Number(raw);
  const box = $("deposit-tx-status");
  if (!raw || !Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) {
    box.className = "tx-status-box err";
    box.textContent = "Enter a valid positive USDC amount.";
    return;
  }
  const maxAvail = isWithdraw ? state.phoenixUsdc : state.walletUsdc;
  if (amount > maxAvail + 0.0001) {
    box.className = "tx-status-box err";
    box.textContent = isWithdraw
      ? `Exceeds available Phoenix margin (${fmtUsd(maxAvail)}).`
      : `Exceeds your wallet USDC balance (${fmtUsd(maxAvail)}).`;
    return;
  }
  const btn = $("confirm-deposit-btn");
  btn.disabled = true;
  box.className = "tx-status-box";
  box.textContent = isWithdraw ? "Simulating USDC withdrawal on Solana..." : "Simulating USDC deposit on Solana...";

  try {
    const endpoint = isWithdraw ? "/api/tx/withdraw" : "/api/tx/deposit";
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        authority: state.walletPubkey,
        usdc_amount: amount,
        cluster: $("cluster-select").value,
        custom_rpc: $("custom-rpc-input").value,
      }),
    });
    const data = await res.json();
    if (data.error) throw new Error(data.error);

    if (data.preflight && !data.preflight.ok) {
      box.className = "tx-status-box err";
      box.textContent = humanizeSolanaError(data.preflight.err);
      btn.disabled = false;
      return;
    }

    box.textContent = isWithdraw ? "Signing & broadcasting withdrawal..." : "Signing & broadcasting deposit...";
    const bytes = Uint8Array.from(atob(data.tx_base64), (c) => c.charCodeAt(0));
    const sig = await signAndSendBytes(bytes);

    box.className = "tx-status-box ok";
    box.innerHTML = `${isWithdraw ? "Withdrew" : "Deposited"} ${fmtUsd(amount)} USDC! <a href="${escapeHtml(explorerUrl("tx", sig))}" target="_blank" rel="noreferrer">Solscan ↗</a>`;
    showToast(`${isWithdraw ? "Withdrew" : "Deposited"} ${fmtUsd(amount)} USDC ${isWithdraw ? "to your wallet" : "into Phoenix Cross-Margin"}!`);
    const submittedAuthority = state.walletPubkey;
    setTimeout(() => {
      if (state.walletPubkey === submittedAuthority) loadTraderState(submittedAuthority);
    }, 1200);
  } catch (err) {
    if (/reject|cancel|declined/i.test(err.message)) {
      box.classList.add("hidden");
    } else {
      box.className = "tx-status-box err";
      box.textContent = humanizeSolanaError(err.message);
    }
  } finally {
    btn.disabled = false;
  }
}

/* ================= SHAREABLE POSTER + 2X PNG CANVAS EXPORT ================= */
function openSharePoster(ctx) {
  state.shareContext = ctx;
  const color = ctx.positive === false ? "#ff6b7a" : "#e8ff3b";
  $("poster-card").innerHTML = `
    <div class="poster-inner">
      <div class="poster-top">
        <span class="volt-tag">NEON ARENA TICKET</span>
        <span class="mono" style="font-size:11px;opacity:0.75">PHOENIX CROSS-MARGIN</span>
      </div>
      <div class="poster-headline">${escapeHtml(ctx.headline)}</div>
      <div class="poster-pnl mono" style="color:${color}">${escapeHtml(ctx.metric)}</div>
      <div style="font-size:13px;opacity:0.8">${escapeHtml(ctx.subline)}</div>
    </div>
  `;
  safeShowModal($("share-dialog"));
}

function drawRoundedRect(c, x, y, w, h, r) {
  c.beginPath();
  c.moveTo(x + r, y);
  c.arcTo(x + w, y, x + w, y + h, r);
  c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r);
  c.arcTo(x, y, x + w, y, r);
  c.closePath();
}

function renderPosterCanvas(ctx) {
  const W = 1200;
  const H = 675;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const c = canvas.getContext("2d");

  // Obsidian broadcast stage backdrop
  c.fillStyle = "#141311";
  c.fillRect(0, 0, W, H);

  // Subtle editorial dot grid
  c.fillStyle = "rgba(244, 241, 234, 0.05)";
  for (let gx = 28; gx < W; gx += 32) {
    for (let gy = 28; gy < H; gy += 32) {
      c.fillRect(gx, gy, 2, 2);
    }
  }

  // Vermilion + Cobalt corner spotlights
  const gA = c.createRadialGradient(140, 120, 20, 140, 120, 480);
  gA.addColorStop(0, "rgba(212, 47, 8, 0.36)");
  gA.addColorStop(1, "rgba(212, 47, 8, 0)");
  c.fillStyle = gA;
  c.fillRect(0, 0, W, H);

  const gB = c.createRadialGradient(1060, 560, 20, 1060, 560, 500);
  gB.addColorStop(0, "rgba(37, 65, 255, 0.38)");
  gB.addColorStop(1, "rgba(37, 65, 255, 0)");
  c.fillStyle = gB;
  c.fillRect(0, 0, W, H);

  // Outer editorial frame
  c.strokeStyle = "rgba(244, 241, 234, 0.2)";
  c.lineWidth = 3;
  drawRoundedRect(c, 32, 32, W - 64, H - 64, 24);
  c.stroke();

  // Top badge: Acid Citron pill
  drawRoundedRect(c, 74, 74, 266, 44, 8);
  c.fillStyle = "#e8ff3b";
  c.fill();
  c.fillStyle = "#141311";
  c.font = '700 18px "JetBrains Mono", ui-monospace, monospace';
  c.fillText("NEON ARENA TICKET", 96, 102);

  // Top-right Phoenix label
  c.fillStyle = "rgba(244, 241, 234, 0.72)";
  c.font = '600 18px "JetBrains Mono", ui-monospace, monospace';
  c.textAlign = "right";
  c.fillText("PHOENIX PERPS · SOLANA", W - 74, 102);
  c.textAlign = "left";

  // Headline
  c.fillStyle = "#f4f1ea";
  c.font = '700 66px "Space Grotesk", -apple-system, sans-serif';
  const headline = String(ctx.headline || `${ctx.left} vs. ${ctx.right}`);
  c.fillText(headline.slice(0, 32), 74, 236);

  // Hero Metric (P&L or Spread)
  c.fillStyle = ctx.positive === false ? "#ff6b7a" : "#e8ff3b";
  c.font = '700 78px "JetBrains Mono", ui-monospace, monospace';
  c.fillText(String(ctx.metric || ""), 74, 344);

  // Subline
  c.fillStyle = "rgba(244, 241, 234, 0.82)";
  c.font = '500 26px "Space Grotesk", -apple-system, sans-serif';
  c.fillText(String(ctx.subline || ""), 74, 412);

  // Tug-of-war accent bar
  const barX = 74;
  const barY = 472;
  const barW = W - 148;
  const splitW = ctx.positive === false ? barW * 0.36 : barW * 0.64;
  drawRoundedRect(c, barX, barY, splitW - 4, 18, 9);
  c.fillStyle = "#ff451a";
  c.fill();
  drawRoundedRect(c, barX + splitW + 4, barY, barW - splitW - 4, 18, 9);
  c.fillStyle = "#2541ff";
  c.fill();

  // Footer strip
  c.fillStyle = "rgba(244, 241, 234, 0.55)";
  c.font = '600 19px "JetBrains Mono", ui-monospace, monospace';
  c.fillText(`LONG ${ctx.left}  /  SHORT ${ctx.right}`, 74, H - 78);
  c.textAlign = "right";
  c.fillStyle = "#e8ff3b";
  c.fillText(`NEON · ?a=${ctx.left}&b=${ctx.right}`, W - 74, H - 78);
  c.textAlign = "left";

  return canvas;
}

function posterCanvasToBlob(ctx) {
  return new Promise((resolve, reject) => {
    const canvas = renderPosterCanvas(ctx);
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("Canvas export failed"));
    }, "image/png");
  });
}

function buildShareUrl(left, right) {
  const url = new URL(window.location.href);
  url.searchParams.set("a", left);
  url.searchParams.set("b", right);
  url.hash = "forge-section";
  return url.toString();
}

/* ================= MODE SWITCHING & EVENTS ================= */
function setMode(mode) {
  state.mode = mode;
  $("mode-practice-btn").classList.toggle("active", mode === "practice");
  $("mode-practice-btn").setAttribute("aria-pressed", String(mode === "practice"));
  $("mode-live-btn").classList.toggle("active", mode === "live");
  $("mode-live-btn").setAttribute("aria-pressed", String(mode === "live"));
  renderScoreboard();
  if ($("slip-dialog").open) updateSlipUI();
  showToast(mode === "practice" ? "Practice Mode: $1k Demo Stack on live Phoenix prices" : "Live Solana Mode: real Phoenix Cross-Margin execution");
}

function bindEvents() {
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
    renderArenasGrid();
  });

  $("arena-search").addEventListener("input", (e) => {
    state.search = e.target.value.trim().toLowerCase();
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
    openSlip(state.tape.left, state.tape.right, "a");
  });
  $("tape-back-right")?.addEventListener("click", () => {
    $("tape-dialog").close();
    openSlip(state.tape.right, state.tape.left, "b");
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
async function init() {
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
