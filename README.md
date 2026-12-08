# NEON

**Head-to-head asset matchups on Solana, powered by Phoenix Perpetuals.**

NEON lets you trade relative-value rivalries across crypto, 24/7 US equities, commodities, pre-IPO markets, and memes without manually juggling orderbooks or hedges. Pick who outperforms (`SOL vs. ETH`, `NVDA vs. AMD`, `SPCX vs. ANT`, or multi-leg squads like `NVDA + AMD vs. AAPL + MSFT`), stake USDC, and cash out anytime.

---

## Overview

When you back a side on NEON, the app builds an equal-dollar **Long** on your pick and **Short** on the rival inside your own non-custodial **Phoenix Trader PDA** on Solana:

- **Market-neutral payoff:** Profit comes from the relative spread between the two sides, so you can win even if the broader market sells off.
- **No binary expiries or prediction-market odds:** Positions are real perpetual futures on Phoenix CLOB markets (`phoenix-rise 0.14.0`). Add stake, flip sides, or close with ReduceOnly orders at any time.
- **Practice Mode & Live Mainnet:** Try every matchup immediately with a `$1,000` Demo Stack running on live Phoenix WebSocket prices, or switch to **Live Solana** with Phantom, Solflare, or Backpack.

### Core Capabilities

- **1v1 Curated Rivalries:** Ready-to-trade head-to-head pairs across crypto, US stocks, commodities, pre-IPO, and memes with live 24H/7D spread curves and net funding differentials.
- **Squad Battles (1v2 & 2v2):** Equal-weighted multi-leg baskets (`Solana vs. The Market`, `AI Silicon vs. Big Tech`, `Crypto Core vs. Wall Street`, `Meme Squad vs. Majors`) packed into a single atomic Solana transaction when legs fit within legacy packet and compute limits.
- **Custom Matchup Forge:** Pair any two of the 115+ live Phoenix markets, inspect historical relative performance, and execute directly.
- **Tale of the Tape & Live CLOB Impact:** Inspect live Phoenix bid/ask depth, funding APR, margin mode, and estimated VWAP price impact before signing.
- **Live Scoreboard & Account Health:** Real-time P&L computed from actual filled on-chain lots, account-level gross maintenance margin tracking across your Phoenix Trader PDA, one-click `+ Add`, `Flip`, and `Cash Out`, trade history ledger, and 2x PNG share cards.

---

## Architecture

```
Browser (HTML5 / Modular CSS / Native ES Modules + Solana Wallet Standard)
   │
   ├── REST (/api/matchups, /api/orderbook, /api/trader, /api/tx/*)
   └── WebSocket (/ws/prices, /ws/orderbook/{symbol})
          │
          ▼
NEON Rust Server (Axum + Tokio + phoenix-rise 0.14.0)
   ├── Phoenix API & WS (perp-api.phoenix.trade)
   │     • 115+ market metadata & 168h hourly history cache
   │     • Live allMids WebSocket fan-out
   │     • Hosted Mainnet trader onboarding co-signer
   └── Solana Mainnet RPC (Helius / SOLANA_RPC_URL)
         • Single-shot getMultipleAccounts scan (subaccounts 0..=16)
         • Dynamic priority fees (getRecentPrioritizationFees)
         • Preflight simulation + zero-fill Program return checks
         • Confirmed finality polling (/api/tx/confirm)
```

### How On-Chain Execution Works

1. **Atomic Multi-Leg Packing (up to 4 legs in 1 tx):**
   - `1v1` Cross-Margin pair: `~694 bytes` (1 tx)
   - `1v2` Cross-Margin squad: `~824 bytes` (1 tx)
   - `2v2` Cross-Margin squad: `~978 bytes` (1 tx, well under Solana's `1,232-byte` legacy packet limit, including dynamic Mainnet `SetComputeUnitPrice` priority fees)
   - If a 3- or 4-leg preflight ever hits Solana's compute unit cap (`ExceededCUsMeter`), the packer automatically splits the batch into smaller transactions and re-simulates so users are never stuck.

2. **Cross-Margin & Isolated Subaccounts Together:**
   - Commodities and isolated-only markets (such as `GOLD` and `SILVER`) require dedicated isolated subaccounts on Phoenix.
   - `scan_onchain_subaccounts` reads Cross-Margin (`subaccount 0`) plus Isolated subaccounts (`1..=16`) in a single `getMultipleAccounts` RPC call, allocates non-colliding subaccounts on open, and sweeps collateral + realized P&L back to the parent Cross-Margin PDA on ReduceOnly close.

3. **True Phoenix Gross Initial Margin & Exact Lot P&L:**
   - Phoenix offsets unrealized P&L across a Cross-Margin Trader PDA, but charges initial and maintenance margin on the **gross** notional of both Long and Short legs.
   - Both Rust and JS enforce the exact gross-IM leverage cap with 5% fee/slippage headroom:
     ```
     max_leverage = max(1, floor(0.95 / (avg(1 / M_long) + avg(1 / M_short))))
     ```
   - Live P&L on synced positions is computed directly from exact on-chain filled `size_units` and weighted-average entry prices decoded via zero-copy `OnChainTrader::try_from_account_bytes`.

4. **Mainnet Preflight & Confirmation Guards:**
   - Every market-order open/close is simulated before wallet signing, and Phoenix `Program return:` bytes are inspected to reject 0-lot fills early.
   - Mainnet onboarding fetches a `finalized` blockhash so Phoenix's co-signer RPC and your configured RPC stay in sync, with automatic transient retry.
   - Mainnet transactions poll `getSignatureStatuses` until `confirmed` (and `err == null`) before updating client state.

---

## Project Structure

```
.
├── Cargo.toml
├── .env.example
├── brand.md
├── src/
│   ├── main.rs              # Axum HTTP/WS server, .env loader, route handlers
│   ├── phoenix.rs           # Phoenix 0.14.0 metadata, 168h history cache, allMids WS fan-out
│   ├── matchups.rs          # Curated 1v1 pairs, 1v2/2v2 squads, gross-IM leverage math
│   ├── carry.rs             # Funding & carry metrics helpers
│   └── tx/
│       ├── mod.rs           # Shared request/response types, constants, Rust unit tests
│       ├── rpc.rs           # SSRF-safe RPC resolver, URL redaction, priority fees, preflight & confirm
│       ├── accounts.rs      # Unified subaccount 0..=16 scanner, lot/tier math, trader state
│       ├── onboarding.rs    # Phoenix Mainnet activation, USDC deposit/withdraw, Surfpool dev faucet
│       ├── matchup.rs       # 1v1 atomic open/close, isolated leg routing, single-leg ReduceOnly close
│       └── squad.rs         # Multi-leg 1v2/2v2 greedy packer + CU-overflow fallback
└── static/
    ├── index.html           # Semantic HTML5 shell, native <dialog> modals & popover toasts
    ├── css/
    │   ├── tokens.css       # Design tokens, typography, buttons, header
    │   ├── spotlight.css    # Main Event obsidian stage & auto-carousel
    │   ├── scoreboard.css   # Live scoreboard, Account Health pill, active tickets
    │   ├── arena.css        # Custom Forge, curated fight cards, footer
    │   ├── dialogs.css      # Native dialog system & Matchup Slip
    │   └── modals-and-squads.css # Wallet/cash modals, poster, history, charts, Squad Battles
    └── js/
        ├── state.js         # Shared client state, formatters, scoped localStorage
        ├── math.js          # Pure gross-IM leverage, exact lot P&L, gross MM, CLOB VWAP impact
        ├── charts.js        # Interactive SVG spread charts & Tale of the Tape modal
        ├── poster.js        # 2x Retina 1200x675 Canvas PNG poster generator
        ├── wallet.js        # Wallet Standard / legacy adapters, signing, Mainnet confirmation, cash flows
        ├── arena.js         # Spotlight carousel, Squad Battles deck, Curated Grid, Forge
        ├── scoreboard.js    # Scoreboard rendering, live tick patching, Account Health, History modal
        ├── actions.js       # 1-click Flip, atomic Cash Out, single-leg ReduceOnly close
        ├── slip.js          # 1v1 & Squad Slip, live CLOB preview, preflight recovery
        └── main.js          # App bootstrap, WebSocket client, event bindings
```

---

## Getting Started

### Prerequisites

- **Rust** (stable toolchain, edition 2021)
- A dedicated **Solana Mainnet RPC URL** (Helius, Triton, QuickNode, etc.) for Live Solana trading (the free public Mainnet RPC aggressively rate-limits `getMultipleAccounts` and `simulateTransaction`).
- *(Optional)* **Node.js 20+** for running frontend math unit tests.

### Configuration

Copy `.env.example` to `.env` and add your Mainnet RPC endpoint:

```bash
cp .env.example .env
```

```env
# Recommended: dedicated Mainnet RPC (never exposed to browser clients)
SOLANA_RPC_URL=https://mainnet.helius-rpc.com/?api-key=YOUR_KEY

# Optional overrides
PORT=3030
ENABLE_SURFPOOL=false
RUST_LOG=neon=info,tower_http=info
```

### Run Locally

```bash
# Development build
cargo run

# Release build (recommended for production / Mainnet)
cargo build --release
ENABLE_SURFPOOL=false PORT=3030 ./target/release/neon
```

Open `http://127.0.0.1:3030` in your browser.

- **Practice Mode** works immediately with zero wallet setup.
- **Live Solana Mode** requires a Solana wallet (Phantom, Solflare, or Backpack) on Mainnet with `~0.015–0.02 SOL` for one-time Phoenix Trader PDA rent + fees, and USDC for margin (`$5+` for 1v1 matchups, `$20+` recommended for `2v2` squads or BTC legs).

---

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3030` | HTTP/WebSocket bind port (`0.0.0.0:$PORT`). |
| `SOLANA_RPC_URL` | `HELIUS_RPC_URL` or public Mainnet | Primary Solana Mainnet RPC endpoint. Checked first. |
| `HELIUS_RPC_URL` | — | Fallback env name if `SOLANA_RPC_URL` is not set. |
| `ENABLE_SURFPOOL` | `true` in debug, `false` in release | Enables local Surfpool fork (`127.0.0.1:8899`) dev helpers. Always `false` in production. |
| `ALLOWED_ORIGINS` | — | Optional comma-separated CORS allowlist for production deployments. |
| `RUST_LOG` | `neon=info,tower_http=info` | Tracing log filter. |

---

## API Reference

| Method | Endpoint | Purpose |
|---|---|---|
| `GET` | `/api/health` | Server health, SDK version, and Surfpool flag status. |
| `GET` | `/api/markets` | Full live Phoenix market summaries and collateral assets. |
| `GET` | `/api/matchups` | Curated 1v1 matchups, 1v2/2v2 squads, and all 115+ tradable assets. |
| `GET` | `/api/matchup/history/{left}/{right}` | 24H / 7D relative spread curve for any 1v1 pair. |
| `GET` | `/api/squad/history` | Equal-weighted relative spread curve for any multi-leg squad. |
| `GET` | `/api/orderbook/{symbol}` | Live Phoenix L2 orderbook snapshot for VWAP impact & depth. |
| `GET` | `/api/funding/{symbol}` | Historical funding rates for a Phoenix market. |
| `GET` | `/api/trader/{authority}` | SOL balance, USDC ATA, Cross-Margin + Isolated subaccount (`0..=16`) positions. |
| `POST` | `/api/tx/onboard` | Build Phoenix Cross-Margin Trader PDA registration transaction. |
| `POST` | `/api/tx/onboard-submit` | Relay user-signed activation tx to Phoenix co-signer and confirm on-chain. |
| `POST` | `/api/tx/deposit` | Build & simulate USDC margin deposit into Phoenix Trader PDA. |
| `POST` | `/api/tx/withdraw` | Build & simulate USDC margin withdrawal back to wallet. |
| `POST` | `/api/tx/matchup/open` | Build, pack, and preflight-simulate atomic 1v1 Long + Short open. |
| `POST` | `/api/tx/matchup/close` | Build & preflight-simulate ReduceOnly 1v1 close (+ isolated sweep). |
| `POST` | `/api/tx/squad/open` | Build, pack (up to 4 legs/tx), and simulate multi-leg Squad open. |
| `POST` | `/api/tx/squad/close` | Build & simulate ReduceOnly multi-leg Squad close. |
| `POST` | `/api/tx/position/close` | ReduceOnly close for an unpaired single on-chain leg. |
| `POST` | `/api/tx/send` | Relay a signed transaction via configured RPC and wait for `confirmed`. |
| `POST` | `/api/tx/confirm` | Poll an already-broadcast Mainnet signature until `confirmed` or error. |
| `WS` | `/ws/prices` | Real-time Phoenix `allMids` price stream fan-out. |
| `WS` | `/ws/orderbook/{symbol}` | Real-time Phoenix L2 orderbook stream for a single market. |

---

## Testing

Run the Rust unit test suite (gross-IM leverage math, RPC API-key redaction, ComputeBudget instruction encoding, lot/tier clamping):

```bash
cargo test
```

Verify frontend ES module syntax and pure financial math (`static/js/math.js`):

```bash
for f in static/js/*.js; do node --check "$f"; done
```

---

## Security & Non-Custodial Guarantees

- **Non-custodial:** NEON never handles private keys or seed phrases. Every transaction is built unsigned, preflight-simulated, and signed directly by the user's wallet.
- **RPC secret redaction:** Private RPC keys in `SOLANA_RPC_URL` / `HELIUS_RPC_URL` live only in `.env` (gitignored) and are stripped by `redact_rpc_url` before any response or error leaves the server.
- **SSRF protection:** User-supplied Custom RPC URLs are restricted to `https://` and verified against private, loopback, link-local, CGNAT, and cloud metadata IP ranges before any request is made.
- **Production gating:** Local Surfpool dev endpoints are automatically disabled in release builds unless explicitly opted in via `ENABLE_SURFPOOL=true`.



