// NEON Solana wallet discovery, signing, Mainnet confirmation wait, Phoenix onboarding & USDC cash flows.
import { state, $, BURNER_STORAGE_KEY, fmtUsd, fmtSignedUsd, fmtUsdCompact, fmtPrice, fmtPct, truncateAddress, escapeHtml, base58Encode, bytesToBase64, safeShowModal, showToast, explorerUrl, humanizeSolanaError, loadScopedLivePositions, persistState } from "./state.js";
import { renderScoreboard } from "./scoreboard.js";
import { updateSlipUI } from "./slip.js";
import { setMode } from "./main.js";

/* ================= WALLET STANDARD + LEGACY DISCOVERY ================= */
export function initWalletDiscovery() {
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

export function getAvailableWallets() {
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


export function findInjectedProviderByName(name) {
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

export function withSignTimeout(promise, walletName, ms = 45000) {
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

export function getOrCreateSurfpoolKeypair(forceNew = false) {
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

export async function connectSurfpoolTestWallet(forceNew = false) {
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

export async function signOnlyBytes(txBytes) {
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
    const beforeBh = tx.recentBlockhash || tx.message?.recentBlockhash || null;
    const signed = await withSignTimeout(injected.signTransaction(tx), state.walletName);
    const afterBh = signed?.recentBlockhash || signed?.message?.recentBlockhash || null;
    if (beforeBh && afterBh && beforeBh !== afterBh) {
      console.warn("[NEON] Wallet replaced tx recentBlockhash:", { beforeBh, afterBh });
    }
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

export async function relaySignedBytes(signedBytes) {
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

export async function confirmMainnetSignature(signature) {
  if (!signature || signature === "confirmed") return signature;
  const cluster = $("cluster-select")?.value || "mainnet";
  const custom_rpc = ($("custom-rpc-input")?.value || "").trim() || null;
  const res = await fetch("/api/tx/confirm", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ signature, cluster, custom_rpc }),
  });
  const data = await res.json();
  if (data.error) throw new Error(data.error);
  return data.signature || signature;
}

export async function signAndSendBytes(txBytes) {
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
    const sig = res?.signature
      ? typeof res.signature === "string"
        ? res.signature
        : base58Encode(new Uint8Array(res.signature))
      : "";
    if (!sig) throw new Error("Wallet did not return a Solana transaction signature.");
    return confirmMainnetSignature(sig);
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
  const sig = res?.signature || String(res || "");
  if (!sig) throw new Error("Wallet did not return a Solana transaction signature.");
  return confirmMainnetSignature(sig);
}


export function updateHeaderStatusPill() {
  const count = state.assets.length || 102;
  const dotCls = state.wsConnected ? "pulse-dot ws-live" : "pulse-dot";
  const suffix = state.wsConnected ? "LIVE WS" : "PHOENIX ASSETS";
  $("asset-count-pill").innerHTML = `<span class="${dotCls}" aria-hidden="true"></span><span>${count} ${suffix}</span>`;
}


/* ================= WALLET & PHOENIX ACCOUNT FLOWS ================= */
export function openWalletDialog() {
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

export async function connectWallet(entry) {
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

export function disconnectWallet() {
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

export async function loadTraderState(authority) {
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

export function syncOnChainLivePositions(onchain) {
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
    if (pos.isSquad && Array.isArray(pos.longSymbols) && Array.isArray(pos.shortSymbols)) {
      const matchedLongs = pos.longSymbols.map((s) => findMatchingLeg(s, "long"));
      const matchedShorts = pos.shortSymbols.map((s) => findMatchingLeg(s, "short"));
      if (matchedLongs.every(Boolean) && matchedShorts.every(Boolean)) {
        const nextLegLots = { ...(pos.legLots || {}) };
        const nextLegUnits = { ...(pos.legUnits || {}) };
        const nextEntry = { ...(pos.entryPrices || {}) };
        for (let i = 0; i < pos.longSymbols.length; i++) {
          const sym = pos.longSymbols[i];
          const leg = matchedLongs[i];
          const want = Number(nextLegLots[sym] || 0);
          const take = want > 0 ? Math.min(want, leg.remainingLots) : leg.remainingLots;
          const totalLots = Math.max(1, Number(leg.base_lots || take));
          leg.remainingLots = Math.max(0, leg.remainingLots - take);
          nextLegLots[sym] = take;
          if (Number(leg.size_units) > 0) {
            nextLegUnits[sym] = Number(leg.size_units) * (take / totalLots);
          }
          if (leg.entry_price > 0) nextEntry[sym] = leg.entry_price;
        }
        for (let i = 0; i < pos.shortSymbols.length; i++) {
          const sym = pos.shortSymbols[i];
          const leg = matchedShorts[i];
          const want = Number(nextLegLots[sym] || 0);
          const take = want > 0 ? Math.min(want, leg.remainingLots) : leg.remainingLots;
          const totalLots = Math.max(1, Number(leg.base_lots || take));
          leg.remainingLots = Math.max(0, leg.remainingLots - take);
          nextLegLots[sym] = take;
          if (Number(leg.size_units) > 0) {
            nextLegUnits[sym] = Number(leg.size_units) * (take / totalLots);
          }
          if (leg.entry_price > 0) nextEntry[sym] = leg.entry_price;
        }
        kept.push({ ...pos, legLots: nextLegLots, legUnits: nextLegUnits, entryPrices: nextEntry });
      } else if (now - (pos.openedAt || 0) < 25000) {
        kept.push(pos);
      }
      continue;
    }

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
      const longTotalLots = Math.max(1, Number(longLeg.base_lots || nextLongLots));
      const shortTotalLots = Math.max(1, Number(shortLeg.base_lots || nextShortLots));
      const nextLongUnits =
        Number(longLeg.size_units) > 0 ? Number(longLeg.size_units) * (nextLongLots / longTotalLots) : pos.longUnits || 0;
      const nextShortUnits =
        Number(shortLeg.size_units) > 0 ? Number(shortLeg.size_units) * (nextShortLots / shortTotalLots) : pos.shortUnits || 0;
      longLeg.remainingLots = Math.max(0, longLeg.remainingLots - nextLongLots);
      shortLeg.remainingLots = Math.max(0, shortLeg.remainingLots - nextShortLots);

      kept.push({
        ...pos,
        longBaseLots: nextLongLots,
        shortBaseLots: nextShortLots,
        longUnits: nextLongUnits,
        shortUnits: nextShortUnits,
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
    const lFrac = Number(l.base_lots) > 0 ? l.remainingLots / Number(l.base_lots) : 1;
    const sFrac = Number(s.base_lots) > 0 ? s.remainingLots / Number(s.base_lots) : 1;
    const lNotional = (l.notional_usd || 0) * lFrac;
    const sNotional = (s.notional_usd || 0) * sFrac;
    const avgNotional = Math.max((lNotional + sNotional) / 2, 1);
    const lLots = l.remainingLots;
    const sLots = s.remainingLots;
    const lUnits = Number(l.size_units || 0) * lFrac;
    const sUnits = Number(s.size_units || 0) * sFrac;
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
      longBaseLots: lLots,
      shortBaseLots: sLots,
      longUnits: lUnits,
      shortUnits: sUnits,
      guardEnabled: false,
      tpPct: 25,
      slPct: 15,
      openedAt: now,
    });
  }

  // Surface any remaining unpaired single on-chain legs so the user never has hidden exposure
  state.unmatchedOnChainLegs = pool
    .filter((p) => p.remainingLots > 0)
    .map((p) => {
      const frac = Number(p.base_lots) > 0 ? p.remainingLots / Number(p.base_lots) : 1;
      return {
        ...p,
        base_lots: p.remainingLots,
        size_units: Number(p.size_units || 0) * frac,
        notional_usd: Number(p.notional_usd || 0) * frac,
      };
    });

  state.livePositions = kept;
  persistState();
}

export async function handleFundSurfpool() {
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

export async function handleOnboardPhoenix(inlineBox = null) {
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
    // Ensure injected wallet is unlocked/connected BEFORE fetching a fresh Mainnet blockhash
    // so unlocking Phantom/Solflare never burns the blockhash TTL.
    const injected =
      state.walletAdapter.kind === "legacy"
        ? state.walletAdapter.provider
        : findInjectedProviderByName(state.walletAdapter.name);
    if (injected && !injected.isConnected && !injected.publicKey && typeof injected.connect === "function") {
      setProgress(`Connecting ${state.walletName || "wallet"}...`);
      await withSignTimeout(injected.connect(), state.walletName, 20000);
    }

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

export function openCashDialog(mode = "deposit", prefillAmount = null) {
  state.cashMode = mode;
  if (prefillAmount !== null && Number.isFinite(Number(prefillAmount)) && Number(prefillAmount) > 0) {
    $("deposit-amount").value = String(prefillAmount);
  }
  $("deposit-tx-status").className = "tx-status-box hidden";
  updateCashDialogUI();
  safeShowModal($("deposit-dialog"));
}

export function updateCashDialogUI() {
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

export async function handleDepositSubmit(e) {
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

