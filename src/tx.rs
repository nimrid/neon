use anyhow::{anyhow, Result};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use phoenix_rise::accounts::trader::Trader as OnChainTrader;
use phoenix_rise::api::{BuildRegisterIxsRequest, PhoenixHttpClient, SendRegisterIxsRequest};
use phoenix_rise::core::{
    LimitOrderTicket, MarketOrderTicket, PhoenixMetadata, PhoenixTxBuilder, TraderKey,
};
use phoenix_rise::ix::prelude::get_associated_token_address;
use phoenix_rise::ix::types::{IsolatedCollateralFlow, OrderFlags, Side};
use phoenix_rise::ix::PHOENIX_PROGRAM_ID;
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use solana_commitment_config::CommitmentConfig;
use solana_instruction::{AccountMeta, Instruction};
use solana_pubkey::Pubkey;
use solana_rpc_client::nonblocking::rpc_client::RpcClient;
use solana_transaction::Transaction;
use std::collections::{HashMap, HashSet};
use std::net::IpAddr;
use std::str::FromStr;

use crate::phoenix::PHOENIX_API_BASE;

pub const USDC_MINT: &str = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
pub const JUP_QUOTE_API: &str = "https://lite-api.jup.ag/swap/v1";
const COMPUTE_BUDGET_PROGRAM_ID: &str = "ComputeBudget111111111111111111111111111111";
const PHOENIX_PROGRAM_ID_STR: &str = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
const MAX_SOLANA_LEGACY_TX_BYTES: usize = 1232;
const MAX_ISOLATED_SUBACCOUNT_SCAN: u8 = 16;

/// Native Solana ComputeBudget::SetComputeUnitLimit instruction (discriminant 2 + u32 LE).
fn set_compute_unit_limit_ix(units: u32) -> Instruction {
    let mut data = Vec::with_capacity(5);
    data.push(2u8);
    data.extend_from_slice(&units.to_le_bytes());
    Instruction {
        program_id: Pubkey::from_str(COMPUTE_BUDGET_PROGRAM_ID).expect("compute budget id"),
        accounts: vec![],
        data,
    }
}

/// Surfpool localnet cheatcodes are enabled by default in debug/local builds,
/// and disabled in release/production builds unless `ENABLE_SURFPOOL=true` is set.
pub fn surfpool_enabled() -> bool {
    match std::env::var("ENABLE_SURFPOOL") {
        Ok(v) => matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"),
        Err(_) => cfg!(debug_assertions),
    }
}

fn is_non_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let oct = v4.octets();
            v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_documentation()
                || v4.is_unspecified()
                || v4.is_multicast()
                // CGNAT 100.64.0.0/10 & benchmarking 198.18.0.0/15
                || (oct[0] == 100 && (oct[1] & 0b1100_0000) == 64)
                || (oct[0] == 198 && (oct[1] == 18 || oct[1] == 19))
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_non_public_ip(IpAddr::V4(v4));
            }
            let seg0 = v6.segments()[0];
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                // Unique Local (fc00::/7) & Link-Local (fe80::/10)
                || (seg0 & 0xfe00) == 0xfc00
                || (seg0 & 0xffc0) == 0xfe80
        }
    }
}

/// Validates and resolves the target Solana RPC URL, preventing SSRF against
/// cloud metadata endpoints, VPC private ranges, or localhost services.
pub async fn resolve_rpc_url(cluster: &str, custom_rpc: Option<&str>) -> Result<String> {
    if let Some(raw) = custom_rpc.map(str::trim).filter(|s| !s.is_empty()) {
        let parsed = Url::parse(raw).map_err(|_| anyhow!("Invalid Custom RPC URL"))?;
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err(anyhow!("Custom RPC URL cannot contain credentials"));
        }
        let host = parsed
            .host_str()
            .ok_or_else(|| anyhow!("Custom RPC URL missing host"))?;
        let is_local_surfpool = surfpool_enabled()
            && matches!(host, "127.0.0.1" | "localhost")
            && parsed.port_or_known_default() == Some(8899);

        if is_local_surfpool {
            if parsed.scheme() != "http" && parsed.scheme() != "https" {
                return Err(anyhow!("Custom RPC URL must use https://"));
            }
            return Ok(parsed.to_string());
        }

        if parsed.scheme() != "https" {
            return Err(anyhow!("Custom RPC URL must use https://"));
        }
        if let Ok(ip) = host.parse::<IpAddr>() {
            if is_non_public_ip(ip) {
                return Err(anyhow!("Custom RPC host resolves to a restricted address"));
            }
        } else {
            let port = parsed.port_or_known_default().unwrap_or(443);
            let addrs = tokio::net::lookup_host((host, port))
                .await
                .map_err(|_| anyhow!("Could not resolve Custom RPC host"))?;
            let mut saw_any = false;
            for addr in addrs {
                saw_any = true;
                if is_non_public_ip(addr.ip()) {
                    return Err(anyhow!("Custom RPC host resolves to a restricted address"));
                }
            }
            if !saw_any {
                return Err(anyhow!("Custom RPC host did not resolve"));
            }
        }
        return Ok(parsed.to_string());
    }

    match cluster {
        "surfpool" | "localnet" => {
            if !surfpool_enabled() {
                return Err(anyhow!(
                    "Surfpool localnet mode is disabled on this deployment. Switch to Solana Mainnet."
                ));
            }
            Ok("http://127.0.0.1:8899".to_string())
        }
        _ => Ok(std::env::var("SOLANA_RPC_URL")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "https://api.mainnet-beta.solana.com".to_string())),
    }
}

#[derive(Debug, Deserialize)]
pub struct CarryQuoteRequest {
    pub symbol: String,
    pub spot_mint: Option<String>,
    pub usdc_notional: f64,
}

#[derive(Debug, Serialize)]
pub struct CarryQuoteResponse {
    pub symbol: String,
    pub spot_mint: Option<String>,
    pub spot_quote: Option<serde_json::Value>,
    pub estimated_spot_units: Option<f64>,
    pub price_impact_pct: Option<String>,
}

pub async fn fetch_jupiter_quote(
    http: &Client,
    output_mint: &str,
    usdc_amount: f64,
) -> Result<serde_json::Value> {
    let mint_pk = Pubkey::from_str(output_mint.trim())
        .map_err(|_| anyhow!("Invalid output_mint Solana address"))?;
    if !usdc_amount.is_finite() || usdc_amount <= 0.0 || usdc_amount > 10_000_000.0 {
        return Err(anyhow!("usdc_notional must be a finite positive USD amount"));
    }
    let atomic_usdc = (usdc_amount * 1_000_000.0).round() as u64;
    if atomic_usdc == 0 {
        return Err(anyhow!("usdc_notional too small"));
    }
    let url = format!("{}/quote", JUP_QUOTE_API);
    let resp = http
        .get(&url)
        .query(&[
            ("inputMint", USDC_MINT),
            ("outputMint", &mint_pk.to_string()),
            ("amount", &atomic_usdc.to_string()),
            ("slippageBps", "50"),
        ])
        .send()
        .await?;
    if !resp.status().is_success() {
        return Err(anyhow!("Jupiter quote returned HTTP {}", resp.status()));
    }
    Ok(resp.json().await?)
}

pub async fn build_jupiter_swap_tx(
    http: &Client,
    quote_response: serde_json::Value,
    user_pubkey: &str,
) -> Result<String> {
    let pk = Pubkey::from_str(user_pubkey.trim())
        .map_err(|_| anyhow!("Invalid user_pubkey Solana address"))?;
    let url = format!("{}/swap", JUP_QUOTE_API);
    let body = serde_json::json!({
        "quoteResponse": quote_response,
        "userPublicKey": pk.to_string(),
        "wrapAndUnwrapSol": true,
        "dynamicComputeUnitLimit": true,
    });
    let resp = http.post(&url).json(&body).send().await?;
    if !resp.status().is_success() {
        return Err(anyhow!("Jupiter swap build returned HTTP {}", resp.status()));
    }
    let val: serde_json::Value = resp.json().await?;
    val.get("swapTransaction")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| anyhow!("Missing swapTransaction in Jupiter response"))
}

#[derive(Debug, Deserialize)]
pub struct BuildPerpShortRequest {
    pub authority: String,
    pub symbol: String,
    pub side: String,
    pub price: f64,
    pub size_usd: f64,
    pub post_only: bool,
    pub cluster: String,
    pub custom_rpc: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct BuiltTxResponse {
    pub tx_base64: String,
    pub rpc_url: String,
    pub trader_pda: String,
    pub num_base_lots: u64,
    pub preflight: Option<PreflightResult>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PreflightResult {
    pub ok: bool,
    pub units_consumed: Option<u64>,
    pub err: Option<String>,
    pub logs: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub struct MatchupOpenRequest {
    pub authority: String,
    pub long_symbol: String,
    pub short_symbol: String,
    pub stake_usd: f64,
    pub leverage: f64,
    pub long_price: f64,
    pub short_price: f64,
    pub slippage_bps: Option<f64>,
    pub cluster: String,
    pub custom_rpc: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct MatchupCloseRequest {
    pub authority: String,
    pub long_symbol: String,
    pub short_symbol: String,
    pub long_base_lots: Option<u64>,
    pub short_base_lots: Option<u64>,
    pub leg_notional_usd: Option<f64>,
    pub long_price: f64,
    pub short_price: f64,
    pub slippage_bps: Option<f64>,
    pub cluster: String,
    pub custom_rpc: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct SingleLegCloseRequest {
    pub authority: String,
    pub symbol: String,
    pub side: String, // "long" or "short" (the existing position's side)
    pub subaccount_index: Option<u8>,
    pub base_lots: Option<u64>,
    pub price: f64,
    pub slippage_bps: Option<f64>,
    pub cluster: String,
    pub custom_rpc: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct MatchupTxLeg {
    pub label: String,
    pub tx_base64: String,
    pub byte_len: usize,
    pub preflight: Option<PreflightResult>,
}

#[derive(Debug, Serialize)]
pub struct MatchupTxResponse {
    pub atomic: bool,
    pub rpc_url: String,
    pub trader_pda: String,
    pub long_symbol: String,
    pub short_symbol: String,
    pub leg_notional_usd: f64,
    pub long_base_lots: u64,
    pub short_base_lots: u64,
    pub txs: Vec<MatchupTxLeg>,
}

async fn simulate_tx(rpc: &RpcClient, tx: &Transaction) -> PreflightResult {
    match rpc.simulate_transaction(tx).await {
        Ok(sim) => {
            let all_logs = sim.value.logs.unwrap_or_default();
            let keep = 18_usize;
            let start = all_logs.len().saturating_sub(keep);
            PreflightResult {
                ok: sim.value.err.is_none(),
                units_consumed: sim.value.units_consumed,
                err: sim.value.err.map(|e| format!("{:?}", e)),
                logs: all_logs[start..].to_vec(),
            }
        }
        Err(e) => PreflightResult {
            ok: false,
            units_consumed: None,
            err: Some(format!("RPC simulate error: {}", e)),
            logs: vec![],
        },
    }
}

/// Simulates a Phoenix market-order transaction and verifies that every Phoenix
/// `Program return:` payload is non-zero (i.e. at least 1 lot actually filled).
async fn simulate_order_tx(
    rpc: &RpcClient,
    tx: &Transaction,
    cluster: &str,
    is_close: bool,
) -> PreflightResult {
    match rpc.simulate_transaction(tx).await {
        Ok(sim) => {
            let all_logs = sim.value.logs.unwrap_or_default();
            let mut zero_fill_legs = 0_usize;
            for line in &all_logs {
                if let Some(rest) = line.strip_prefix("Program return: ") {
                    let mut parts = rest.split_whitespace();
                    let prog = parts.next().unwrap_or("");
                    if prog != PHOENIX_PROGRAM_ID_STR {
                        continue;
                    }
                    if let Some(b64) = parts.next() {
                        if let Ok(bytes) = BASE64.decode(b64) {
                            if !bytes.is_empty() && bytes.iter().all(|&b| b == 0) {
                                zero_fill_legs += 1;
                            }
                        }
                    }
                }
            }
            let keep = 18_usize;
            let start = all_logs.len().saturating_sub(keep);
            let mut ok = sim.value.err.is_none();
            let mut err = sim.value.err.map(|e| format!("{:?}", e));
            if ok && zero_fill_legs > 0 {
                ok = false;
                let action = if is_close { "closed" } else { "filled" };
                let hint = if cluster == "surfpool" || cluster == "localnet" {
                    "On local Surfpool, this market's forked orderbook drifted from live prices — restart Surfpool for a fresh snapshot or pick another pair."
                } else {
                    "Orderbook resting liquidity missed the slippage limit — retry with updated prices."
                };
                err = Some(format!(
                    "0 lots {} on {} leg(s) in preflight simulation. {}",
                    action, zero_fill_legs, hint
                ));
            }
            PreflightResult {
                ok,
                units_consumed: sim.value.units_consumed,
                err,
                logs: all_logs[start..].to_vec(),
            }
        }
        Err(e) => PreflightResult {
            ok: false,
            units_consumed: None,
            err: Some(format!("RPC simulate error: {}", e)),
            logs: vec![],
        },
    }
}

/// On local Surfpool forks (127.0.0.1:8899), Phoenix's hosted onboarder cannot co-sign local txs.
/// After `RegisterTrader` initializes the Trader PDA, enable the standard 0x3E capability bits
/// (CAN_PLACE_LIMIT | CAN_PLACE_MARKET | CAN_RISK_INCREASE | CAN_DEPOSIT | CAN_WITHDRAW)
/// directly on the local Surfpool fork via `surfnet_setAccount`, preserving any existing HOT bit.
pub async fn ensure_surfpool_trader_capabilities(
    http: &Client,
    authority: &Pubkey,
) -> Result<bool> {
    if !surfpool_enabled() {
        return Ok(false);
    }
    let trader_pda = TraderKey::new(*authority).pda();
    let rpc_url = "http://127.0.0.1:8899";
    let rpc = RpcClient::new_with_commitment(rpc_url.to_string(), CommitmentConfig::confirmed());

    let Ok(mut account) = rpc.get_account(&trader_pda).await else {
        return Ok(false);
    };
    if account.owner != *PHOENIX_PROGRAM_ID || account.data.len() < 100 {
        return Ok(false);
    }

    // Exact TraderHeader layout (SequenceNumber = 16 bytes):
    // 0..8 discriminant, 8..24 sequence_number, 24..56 key, 56..88 authority,
    // 88..96 quote_lot_collateral (i64), 96..100 flags (u32)
    let current_flags = u32::from_le_bytes(account.data[96..100].try_into().unwrap());
    let required_flags: u32 = 0x0000_003E;
    if (current_flags & required_flags) == required_flags {
        return Ok(true);
    }

    let merged_flags = current_flags | required_flags;
    account.data[96..100].copy_from_slice(&merged_flags.to_le_bytes());
    let mut hex_data = String::with_capacity(account.data.len() * 2);
    for b in &account.data {
        use std::fmt::Write;
        let _ = write!(&mut hex_data, "{:02x}", b);
    }

    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "surfnet_setAccount",
        "params": [
            trader_pda.to_string(),
            {
                "lamports": account.lamports,
                "owner": account.owner.to_string(),
                "executable": account.executable,
                "data": hex_data
            }
        ]
    });

    let resp = http.post(rpc_url).json(&body).send().await?;
    let val: serde_json::Value = resp.json().await?;
    if let Some(err) = val.get("error") {
        return Err(anyhow!("Surfpool setAccount failed: {}", err));
    }
    Ok(true)
}

#[derive(Debug, Clone)]
struct DecodedSubaccountPos {
    subaccount_index: u8,
    asset_id: u64,
    symbol: String,
    base_lots: i64,
    vquote_lots: i64,
    base_lots_decimals: i8,
}

#[derive(Debug, Default)]
struct ScannedTraderAccounts {
    parent_exists: bool,
    parent_collateral_usd: Option<f64>,
    parent_flags: u32,
    existing_subaccounts: HashMap<u8, f64>, // subaccount_index -> collateral_usd
    positions: Vec<DecodedSubaccountPos>,
}

/// Scans cross-margin (`subaccount_index = 0`) and isolated subaccounts (`1..=16`)
/// in a single `getMultipleAccounts` RPC round-trip. Works identically on Mainnet & Surfpool!
async fn scan_onchain_subaccounts(
    rpc: &RpcClient,
    authority: &Pubkey,
    metadata: &PhoenixMetadata,
) -> Result<ScannedTraderAccounts> {
    let pdas: Vec<Pubkey> = (0..=MAX_ISOLATED_SUBACCOUNT_SCAN)
        .map(|sub_idx| TraderKey::new_with_idx(*authority, 0, sub_idx).pda())
        .collect();

    let accounts = rpc
        .get_multiple_accounts(&pdas)
        .await
        .map_err(|e| anyhow!("Solana RPC getMultipleAccounts failed: {}", e))?;

    let by_id: HashMap<u64, (&str, i8)> = metadata
        .exchange()
        .markets
        .values()
        .map(|m| (m.asset_id as u64, (m.symbol.as_str(), m.base_lots_decimals)))
        .collect();

    let mut out = ScannedTraderAccounts::default();

    for (idx, maybe_acc) in accounts.into_iter().enumerate() {
        let sub_idx = idx as u8;
        let Some(acc) = maybe_acc else {
            continue;
        };
        if acc.owner != *PHOENIX_PROGRAM_ID || acc.data.len() < 100 {
            continue;
        }
        let Ok(trader_view) = OnChainTrader::try_from_account_bytes(&acc.data) else {
            continue;
        };

        let quote_lots = i64::from_le_bytes(acc.data[88..96].try_into().unwrap());
        let coll_usd = quote_lots as f64 / 1_000_000.0;
        let flags = u32::from_le_bytes(acc.data[96..100].try_into().unwrap());

        if sub_idx == 0 {
            out.parent_exists = true;
            out.parent_collateral_usd = Some(coll_usd);
            out.parent_flags = flags;
        } else {
            out.existing_subaccounts.insert(sub_idx, coll_usd);
        }

        for (asset_id, pos) in trader_view.positions() {
            let base = pos.base_lot_position().as_inner();
            if base == 0 {
                continue;
            }
            if let Some(&(sym, dec)) = by_id.get(&asset_id) {
                out.positions.push(DecodedSubaccountPos {
                    subaccount_index: sub_idx,
                    asset_id,
                    symbol: sym.to_string(),
                    base_lots: base,
                    vquote_lots: pos.virtual_quote_lot_position().as_inner(),
                    base_lots_decimals: dec,
                });
            }
        }
    }

    Ok(out)
}

fn usd_to_base_lots_checked(notional_usd: f64, price: f64, base_lots_decimals: i8) -> Result<u64> {
    if !notional_usd.is_finite() || notional_usd <= 0.0 || !price.is_finite() || price <= 0.0 {
        return Err(anyhow!("Order notional and price must be finite positive numbers"));
    }
    let base_units = notional_usd / price;
    let scale = 10_f64.powi(base_lots_decimals as i32);
    let raw = base_units * scale;
    if !raw.is_finite() || raw <= 0.0 || raw > (u64::MAX as f64) * 0.5 {
        return Err(anyhow!("Order size out of valid lot bounds"));
    }
    let rounded = raw.round();
    if rounded < 1.0 {
        return Err(anyhow!(
            "Stake too small for this market's minimum lot size — increase stake or leverage"
        ));
    }
    Ok(rounded as u64)
}

fn market_max_leverage(tiers: impl Iterator<Item = (f64, f64)>, leg_notional_usd: f64) -> f64 {
    // Pick the highest max_leverage tier whose notional cap accommodates leg_notional_usd,
    // falling back to the smallest/safest tier if notional exceeds all brackets.
    let mut best = 0.0_f64;
    let mut fallback = f64::INFINITY;
    for (max_lev, notional_cap) in tiers {
        if max_lev.is_finite() && max_lev > 0.0 {
            fallback = fallback.min(max_lev);
            if notional_cap <= 0.0 || leg_notional_usd <= notional_cap {
                best = best.max(max_lev);
            }
        }
    }
    if best > 0.0 {
        best
    } else if fallback.is_finite() {
        fallback
    } else {
        5.0
    }
}

/// Allocates a non-colliding isolated subaccount index (1..=16) for `symbol`:
/// 1. Reuse an existing isolated subaccount already holding `symbol`.
/// 2. Reuse an existing empty isolated subaccount (not reserved by the other leg).
/// 3. Allocate the lowest unused subaccount index in 1..=16.
fn pick_isolated_subaccount(
    scanned: &ScannedTraderAccounts,
    symbol: &str,
    reserved: &mut HashSet<u8>,
) -> Result<(u8, bool, f64)> {
    // 1. Existing subaccount holding this symbol
    if let Some(pos) = scanned
        .positions
        .iter()
        .find(|p| p.subaccount_index > 0 && p.symbol.eq_ignore_ascii_case(symbol))
    {
        if !reserved.contains(&pos.subaccount_index) {
            reserved.insert(pos.subaccount_index);
            let coll = scanned
                .existing_subaccounts
                .get(&pos.subaccount_index)
                .copied()
                .unwrap_or(0.0);
            return Ok((pos.subaccount_index, true, coll));
        }
    }

    // 2. Existing empty subaccount
    let mut occupied: HashSet<u8> = scanned
        .positions
        .iter()
        .filter(|p| p.subaccount_index > 0)
        .map(|p| p.subaccount_index)
        .collect();
    for &r in reserved.iter() {
        occupied.insert(r);
    }

    for idx in 1..=MAX_ISOLATED_SUBACCOUNT_SCAN {
        if let Some(&coll) = scanned.existing_subaccounts.get(&idx) {
            if !occupied.contains(&idx) {
                reserved.insert(idx);
                return Ok((idx, true, coll));
            }
        }
    }

    // 3. Fresh subaccount index
    for idx in 1..=MAX_ISOLATED_SUBACCOUNT_SCAN {
        if !scanned.existing_subaccounts.contains_key(&idx) && !reserved.contains(&idx) {
            reserved.insert(idx);
            return Ok((idx, false, 0.0));
        }
    }

    Err(anyhow!(
        "No available isolated subaccount slots (1..={}) — close an existing isolated position first",
        MAX_ISOLATED_SUBACCOUNT_SCAN
    ))
}

#[allow(clippy::too_many_arguments)]
async fn build_isolated_open_leg_ixs(
    builder: &PhoenixTxBuilder<'_>,
    parent_key: &TraderKey,
    scanned: &ScannedTraderAccounts,
    reserved: &mut HashSet<u8>,
    symbol: &str,
    side: Side,
    limit_price: f64,
    num_base_lots: u64,
    leg_notional_usd: f64,
    market_max_lev: f64,
    target_stake_share_usd: f64,
) -> Result<Vec<Instruction>> {
    let (sub_idx, exists, existing_coll_usd) = pick_isolated_subaccount(scanned, symbol, reserved)?;
    let child_key = TraderKey::new_with_idx(parent_key.authority(), 0, sub_idx);

    let mut ixs = Vec::new();
    if !exists {
        ixs.extend(builder.build_register_trader(child_key.authority(), 0, sub_idx)?);
        ixs.extend(builder.build_sync_parent_to_child(
            child_key.authority(),
            parent_key.pda(),
            child_key.pda(),
        )?);
    }

    // Ensure isolated collateral strictly covers Phoenix initial margin (+15% fee/slippage buffer)
    // without silently exceeding the user's stake when leverage is valid.
    let min_im_usd = (leg_notional_usd / market_max_lev.max(1.0)) * 1.15;
    let desired_coll_usd = target_stake_share_usd.max(min_im_usd).max(5.0);
    let transfer_delta_usd = (desired_coll_usd - existing_coll_usd.max(0.0)).max(0.0);
    if transfer_delta_usd >= 0.01 {
        ixs.extend(builder.build_transfer_collateral(
            child_key.authority(),
            parent_key.pda(),
            child_key.pda(),
            transfer_delta_usd,
        )?);
    }

    let ticket = MarketOrderTicket::builder()
        .authority(child_key.authority())
        .trader_account(child_key.pda())
        .subaccount_index(sub_idx)
        .symbol(symbol)
        .side(side)
        .price(limit_price)
        .num_base_lots(num_base_lots)
        .build()?;
    ixs.extend(builder.place_market_order(ticket).await?);

    Ok(ixs)
}

pub async fn build_matchup_open_tx(
    metadata: &PhoenixMetadata,
    req: &MatchupOpenRequest,
) -> Result<MatchupTxResponse> {
    if req.long_symbol.eq_ignore_ascii_case(&req.short_symbol) {
        return Err(anyhow!("Pick two different assets for a matchup"));
    }
    if !req.stake_usd.is_finite()
        || req.stake_usd < 1.0
        || req.stake_usd > 10_000_000.0
        || !req.leverage.is_finite()
        || req.leverage < 1.0
        || req.leverage > 100.0
    {
        return Err(anyhow!("Stake ($1–$10M) and leverage (1x–100x) must be finite positive numbers"));
    }
    if !req.long_price.is_finite()
        || req.long_price <= 0.0
        || !req.short_price.is_finite()
        || req.short_price <= 0.0
    {
        return Err(anyhow!("Live finite prices required for both sides"));
    }

    let authority = Pubkey::from_str(req.authority.trim())
        .map_err(|e| anyhow!("Invalid wallet address: {}", e))?;
    let trader = TraderKey::new(authority);

    let long_mkt = metadata
        .get_market(&req.long_symbol)
        .ok_or_else(|| anyhow!("Unknown Phoenix market: {}", req.long_symbol))?;
    let short_mkt = metadata
        .get_market(&req.short_symbol)
        .ok_or_else(|| anyhow!("Unknown Phoenix market: {}", req.short_symbol))?;

    let raw_notional = req.stake_usd * req.leverage;
    let long_scale = 10_f64.powi(long_mkt.base_lots_decimals as i32);
    let short_scale = 10_f64.powi(short_mkt.base_lots_decimals as i32);
    let long_max_lev = market_max_leverage(
        long_mkt
            .leverage_tiers
            .iter()
            .map(|t| (t.max_leverage, (t.max_size_base_lots as f64 / long_scale) * req.long_price)),
        raw_notional,
    );
    let short_max_lev = market_max_leverage(
        short_mkt
            .leverage_tiers
            .iter()
            .map(|t| (t.max_leverage, (t.max_size_base_lots as f64 / short_scale) * req.short_price)),
        raw_notional,
    );
    let pair_max_lev = long_max_lev.min(short_max_lev).max(1.0);
    let clamped_lev = req.leverage.clamp(1.0, pair_max_lev);
    let leg_notional_usd = req.stake_usd * clamped_lev;

    let slippage = req.slippage_bps.unwrap_or(150.0);
    if !slippage.is_finite() {
        return Err(anyhow!("Invalid slippage_bps"));
    }
    let slippage = slippage.clamp(10.0, 500.0) / 10_000.0;
    let long_cap_price = req.long_price * (1.0 + slippage);
    let short_floor_price = (req.short_price * (1.0 - slippage)).max(1e-9);

    let long_base_lots =
        usd_to_base_lots_checked(leg_notional_usd, req.long_price, long_mkt.base_lots_decimals)?;
    let short_base_lots =
        usd_to_base_lots_checked(leg_notional_usd, req.short_price, short_mkt.base_lots_decimals)?;

    let rpc_url = resolve_rpc_url(&req.cluster, req.custom_rpc.as_deref()).await?;
    let rpc = RpcClient::new_with_commitment(rpc_url.clone(), CommitmentConfig::confirmed());

    let needs_iso = long_mkt.isolated_only || short_mkt.isolated_only;
    let scanned = if needs_iso {
        scan_onchain_subaccounts(&rpc, &authority, metadata).await?
    } else {
        ScannedTraderAccounts::default()
    };
    let mut reserved_subs = HashSet::new();

    // Split stake share across legs when isolated margin transfers are needed
    let iso_share = if long_mkt.isolated_only && short_mkt.isolated_only {
        req.stake_usd * 0.5
    } else {
        req.stake_usd * 0.5
    };

    let builder = PhoenixTxBuilder::new(metadata);

    let long_ixs = if long_mkt.isolated_only {
        build_isolated_open_leg_ixs(
            &builder,
            &trader,
            &scanned,
            &mut reserved_subs,
            &req.long_symbol,
            Side::Bid,
            long_cap_price,
            long_base_lots,
            leg_notional_usd,
            long_max_lev,
            iso_share,
        )
        .await?
    } else {
        let long_ticket = MarketOrderTicket::builder()
            .authority(trader.authority())
            .trader_account(trader.pda())
            .symbol(&req.long_symbol)
            .side(Side::Bid)
            .price(long_cap_price)
            .num_base_lots(long_base_lots)
            .build()?;
        builder.place_market_order(long_ticket).await?
    };

    let short_ixs = if short_mkt.isolated_only {
        build_isolated_open_leg_ixs(
            &builder,
            &trader,
            &scanned,
            &mut reserved_subs,
            &req.short_symbol,
            Side::Ask,
            short_floor_price,
            short_base_lots,
            leg_notional_usd,
            short_max_lev,
            iso_share,
        )
        .await?
    } else {
        let short_ticket = MarketOrderTicket::builder()
            .authority(trader.authority())
            .trader_account(trader.pda())
            .symbol(&req.short_symbol)
            .side(Side::Ask)
            .price(short_floor_price)
            .num_base_lots(short_base_lots)
            .build()?;
        builder.place_market_order(short_ticket).await?
    };

    let blockhash = rpc
        .get_latest_blockhash()
        .await
        .map_err(|e| anyhow!("RPC blockhash fetch failed ({}): {}", rpc_url, e))?;

    // Try atomic 1-transaction batching with explicit 650k CU budget (2 Phoenix legs use ~350-450k CU)
    let mut combined_ixs = Vec::with_capacity(1 + long_ixs.len() + short_ixs.len());
    combined_ixs.push(set_compute_unit_limit_ix(650_000));
    combined_ixs.extend(long_ixs.clone());
    combined_ixs.extend(short_ixs.clone());

    let mut atomic_tx = Transaction::new_with_payer(&combined_ixs, Some(&authority));
    atomic_tx.message.recent_blockhash = blockhash;
    let atomic_raw = bincode::serialize(&atomic_tx)?;

    if atomic_raw.len() <= MAX_SOLANA_LEGACY_TX_BYTES {
        let preflight = simulate_order_tx(&rpc, &atomic_tx, &req.cluster, false).await;
        return Ok(MatchupTxResponse {
            atomic: true,
            rpc_url,
            trader_pda: trader.pda().to_string(),
            long_symbol: req.long_symbol.clone(),
            short_symbol: req.short_symbol.clone(),
            leg_notional_usd,
            long_base_lots,
            short_base_lots,
            txs: vec![MatchupTxLeg {
                label: format!("Long {} + Short {} (Atomic)", req.long_symbol, req.short_symbol),
                tx_base64: BASE64.encode(&atomic_raw),
                byte_len: atomic_raw.len(),
                preflight: Some(preflight),
            }],
        });
    }

    // Fallback: two ordered transactions, each with explicit 400k CU budget
    let mut leg1_ixs = Vec::with_capacity(1 + long_ixs.len());
    leg1_ixs.push(set_compute_unit_limit_ix(400_000));
    leg1_ixs.extend(long_ixs);
    let mut tx1 = Transaction::new_with_payer(&leg1_ixs, Some(&authority));
    tx1.message.recent_blockhash = blockhash;
    let raw1 = bincode::serialize(&tx1)?;
    if raw1.len() > MAX_SOLANA_LEGACY_TX_BYTES {
        return Err(anyhow!(
            "Long leg transaction exceeds Solana legacy packet limit ({} > {} bytes)",
            raw1.len(),
            MAX_SOLANA_LEGACY_TX_BYTES
        ));
    }
    let pf1 = simulate_order_tx(&rpc, &tx1, &req.cluster, false).await;

    let mut leg2_ixs = Vec::with_capacity(1 + short_ixs.len());
    leg2_ixs.push(set_compute_unit_limit_ix(400_000));
    leg2_ixs.extend(short_ixs);
    let mut tx2 = Transaction::new_with_payer(&leg2_ixs, Some(&authority));
    tx2.message.recent_blockhash = blockhash;
    let raw2 = bincode::serialize(&tx2)?;
    if raw2.len() > MAX_SOLANA_LEGACY_TX_BYTES {
        return Err(anyhow!(
            "Short leg transaction exceeds Solana legacy packet limit ({} > {} bytes)",
            raw2.len(),
            MAX_SOLANA_LEGACY_TX_BYTES
        ));
    }
    let pf2 = simulate_order_tx(&rpc, &tx2, &req.cluster, false).await;

    Ok(MatchupTxResponse {
        atomic: false,
        rpc_url,
        trader_pda: trader.pda().to_string(),
        long_symbol: req.long_symbol.clone(),
        short_symbol: req.short_symbol.clone(),
        leg_notional_usd,
        long_base_lots,
        short_base_lots,
        txs: vec![
            MatchupTxLeg {
                label: format!("1/2 Long {}", req.long_symbol),
                tx_base64: BASE64.encode(&raw1),
                byte_len: raw1.len(),
                preflight: Some(pf1),
            },
            MatchupTxLeg {
                label: format!("2/2 Short {}", req.short_symbol),
                tx_base64: BASE64.encode(&raw2),
                byte_len: raw2.len(),
                preflight: Some(pf2),
            },
        ],
    })
}

async fn build_close_leg_ixs(
    builder: &PhoenixTxBuilder<'_>,
    parent_key: &TraderKey,
    symbol: &str,
    sub_idx: u8,
    close_side: Side,
    limit_price: f64,
    num_base_lots: u64,
) -> Result<Vec<Instruction>> {
    let sub_key = TraderKey::new_with_idx(parent_key.authority(), 0, sub_idx);
    let ticket = MarketOrderTicket::builder()
        .authority(sub_key.authority())
        .trader_account(sub_key.pda())
        .subaccount_index(sub_idx)
        .symbol(symbol)
        .side(close_side)
        .price(limit_price)
        .num_base_lots(num_base_lots)
        .order_flags(OrderFlags::ReduceOnly)
        .build()?;
    let mut ixs = builder.place_market_order(ticket).await?;

    // Sweep remaining isolated collateral + realized PnL back to cross-margin parent
    if sub_idx > 0 {
        ixs.extend(builder.build_transfer_collateral_child_to_parent(
            sub_key.authority(),
            sub_key.pda(),
            parent_key.pda(),
        )?);
    }
    Ok(ixs)
}

pub async fn build_matchup_close_tx(
    metadata: &PhoenixMetadata,
    req: &MatchupCloseRequest,
) -> Result<MatchupTxResponse> {
    if req.long_symbol.eq_ignore_ascii_case(&req.short_symbol) {
        return Err(anyhow!("Long and short symbols must differ"));
    }
    if !req.long_price.is_finite()
        || req.long_price <= 0.0
        || !req.short_price.is_finite()
        || req.short_price <= 0.0
    {
        return Err(anyhow!("Live finite prices required to cash out"));
    }

    let authority = Pubkey::from_str(req.authority.trim())
        .map_err(|e| anyhow!("Invalid wallet address: {}", e))?;
    let trader = TraderKey::new(authority);

    let _long_mkt = metadata
        .get_market(&req.long_symbol)
        .ok_or_else(|| anyhow!("Unknown Phoenix market: {}", req.long_symbol))?;
    let _short_mkt = metadata
        .get_market(&req.short_symbol)
        .ok_or_else(|| anyhow!("Unknown Phoenix market: {}", req.short_symbol))?;

    let rpc_url = resolve_rpc_url(&req.cluster, req.custom_rpc.as_deref()).await?;
    let rpc = RpcClient::new_with_commitment(rpc_url.clone(), CommitmentConfig::confirmed());

    // Scan cross-margin (0) AND isolated subaccounts (1..=16) for exact live on-chain positions
    let scanned = scan_onchain_subaccounts(&rpc, &authority, metadata).await?;

    let live_long = scanned
        .positions
        .iter()
        .find(|p| p.symbol.eq_ignore_ascii_case(&req.long_symbol) && p.base_lots > 0);
    let live_short = scanned
        .positions
        .iter()
        .find(|p| p.symbol.eq_ignore_ascii_case(&req.short_symbol) && p.base_lots < 0);

    // Clamp requested lots against live on-chain lots so concurrent matchups sharing an asset
    // never over-close the sibling matchup's exposure, while closing 100% if no lot cap passed.
    let long_close = live_long.map(|p| {
        let onchain = p.base_lots.unsigned_abs();
        let lots = match req.long_base_lots.filter(|&v| v > 0) {
            Some(requested) => onchain.min(requested),
            None => onchain,
        };
        (p.subaccount_index, lots)
    });
    let short_close = live_short.map(|p| {
        let onchain = p.base_lots.unsigned_abs();
        let lots = match req.short_base_lots.filter(|&v| v > 0) {
            Some(requested) => onchain.min(requested),
            None => onchain,
        };
        (p.subaccount_index, lots)
    });

    if long_close.is_none() && short_close.is_none() {
        return Err(anyhow!(
            "No open on-chain position found for {} vs {} — it may already be closed",
            req.long_symbol,
            req.short_symbol
        ));
    }

    let is_surfpool = req.cluster == "surfpool" || req.cluster == "localnet";
    let default_slip = if is_surfpool { 800.0 } else { 300.0 };
    let slip_bps = req.slippage_bps.unwrap_or(default_slip);
    if !slip_bps.is_finite() {
        return Err(anyhow!("Invalid slippage_bps"));
    }
    let slippage = slip_bps.clamp(25.0, 1200.0) / 10_000.0;

    // Close Long via Ask (sell), Close Short via Bid (buy) — both ReduceOnly
    let close_long_floor = (req.long_price * (1.0 - slippage)).max(1e-9);
    let close_short_cap = req.short_price * (1.0 + slippage);

    let builder = PhoenixTxBuilder::new(metadata);

    let close_long_ixs = match long_close {
        Some((sub_idx, lots)) if lots > 0 => {
            build_close_leg_ixs(
                &builder,
                &trader,
                &req.long_symbol,
                sub_idx,
                Side::Ask,
                close_long_floor,
                lots,
            )
            .await?
        }
        _ => Vec::new(),
    };
    let close_short_ixs = match short_close {
        Some((sub_idx, lots)) if lots > 0 => {
            build_close_leg_ixs(
                &builder,
                &trader,
                &req.short_symbol,
                sub_idx,
                Side::Bid,
                close_short_cap,
                lots,
            )
            .await?
        }
        _ => Vec::new(),
    };

    let long_base_lots = long_close.map(|(_, l)| l).unwrap_or(0);
    let short_base_lots = short_close.map(|(_, l)| l).unwrap_or(0);
    let notional = req
        .leg_notional_usd
        .filter(|v| v.is_finite() && *v > 0.0)
        .unwrap_or(100.0);

    let blockhash = rpc
        .get_latest_blockhash()
        .await
        .map_err(|e| anyhow!("RPC blockhash fetch failed ({}): {}", rpc_url, e))?;

    let mut combined_ixs = Vec::with_capacity(1 + close_long_ixs.len() + close_short_ixs.len());
    combined_ixs.push(set_compute_unit_limit_ix(650_000));
    combined_ixs.extend(close_long_ixs.clone());
    combined_ixs.extend(close_short_ixs.clone());

    let mut atomic_tx = Transaction::new_with_payer(&combined_ixs, Some(&authority));
    atomic_tx.message.recent_blockhash = blockhash;
    let atomic_raw = bincode::serialize(&atomic_tx)?;

    if atomic_raw.len() <= MAX_SOLANA_LEGACY_TX_BYTES {
        let preflight = simulate_order_tx(&rpc, &atomic_tx, &req.cluster, true).await;
        return Ok(MatchupTxResponse {
            atomic: true,
            rpc_url,
            trader_pda: trader.pda().to_string(),
            long_symbol: req.long_symbol.clone(),
            short_symbol: req.short_symbol.clone(),
            leg_notional_usd: notional,
            long_base_lots,
            short_base_lots,
            txs: vec![MatchupTxLeg {
                label: format!("Cash Out {} vs {} (Atomic)", req.long_symbol, req.short_symbol),
                tx_base64: BASE64.encode(&atomic_raw),
                byte_len: atomic_raw.len(),
                preflight: Some(preflight),
            }],
        });
    }

    let mut txs = Vec::new();
    if !close_long_ixs.is_empty() {
        let mut leg1_ixs = Vec::with_capacity(1 + close_long_ixs.len());
        leg1_ixs.push(set_compute_unit_limit_ix(400_000));
        leg1_ixs.extend(close_long_ixs);
        let mut tx1 = Transaction::new_with_payer(&leg1_ixs, Some(&authority));
        tx1.message.recent_blockhash = blockhash;
        let raw1 = bincode::serialize(&tx1)?;
        let pf1 = simulate_order_tx(&rpc, &tx1, &req.cluster, true).await;
        txs.push(MatchupTxLeg {
            label: format!("1/2 Close Long {}", req.long_symbol),
            tx_base64: BASE64.encode(&raw1),
            byte_len: raw1.len(),
            preflight: Some(pf1),
        });
    }
    if !close_short_ixs.is_empty() {
        let mut leg2_ixs = Vec::with_capacity(1 + close_short_ixs.len());
        leg2_ixs.push(set_compute_unit_limit_ix(400_000));
        leg2_ixs.extend(close_short_ixs);
        let mut tx2 = Transaction::new_with_payer(&leg2_ixs, Some(&authority));
        tx2.message.recent_blockhash = blockhash;
        let raw2 = bincode::serialize(&tx2)?;
        let pf2 = simulate_order_tx(&rpc, &tx2, &req.cluster, true).await;
        txs.push(MatchupTxLeg {
            label: format!("2/2 Close Short {}", req.short_symbol),
            tx_base64: BASE64.encode(&raw2),
            byte_len: raw2.len(),
            preflight: Some(pf2),
        });
    }

    Ok(MatchupTxResponse {
        atomic: false,
        rpc_url,
        trader_pda: trader.pda().to_string(),
        long_symbol: req.long_symbol.clone(),
        short_symbol: req.short_symbol.clone(),
        leg_notional_usd: notional,
        long_base_lots,
        short_base_lots,
        txs,
    })
}

/// Closes a single unmatched on-chain perp leg (Cross-Margin or Isolated) with ReduceOnly.
pub async fn build_single_leg_close_tx(
    metadata: &PhoenixMetadata,
    req: &SingleLegCloseRequest,
) -> Result<BuiltTxResponse> {
    if !req.price.is_finite() || req.price <= 0.0 {
        return Err(anyhow!("Live finite price required"));
    }
    let authority = Pubkey::from_str(req.authority.trim())
        .map_err(|e| anyhow!("Invalid wallet address: {}", e))?;
    let trader = TraderKey::new(authority);

    let _mkt = metadata
        .get_market(&req.symbol)
        .ok_or_else(|| anyhow!("Unknown Phoenix market: {}", req.symbol))?;

    let rpc_url = resolve_rpc_url(&req.cluster, req.custom_rpc.as_deref()).await?;
    let rpc = RpcClient::new_with_commitment(rpc_url.clone(), CommitmentConfig::confirmed());

    let scanned = scan_onchain_subaccounts(&rpc, &authority, metadata).await?;
    let want_long = if req.side.eq_ignore_ascii_case("long") {
        true
    } else if req.side.eq_ignore_ascii_case("short") {
        false
    } else {
        return Err(anyhow!("side must be 'long' or 'short'"));
    };

    let live_pos = scanned
        .positions
        .iter()
        .find(|p| {
            p.symbol.eq_ignore_ascii_case(&req.symbol)
                && (if want_long { p.base_lots > 0 } else { p.base_lots < 0 })
                && req
                    .subaccount_index
                    .map(|idx| idx == p.subaccount_index)
                    .unwrap_or(true)
        })
        .ok_or_else(|| anyhow!("No matching open on-chain position for {}", req.symbol))?;

    let onchain_lots = live_pos.base_lots.unsigned_abs();
    let num_base_lots = match req.base_lots.filter(|&v| v > 0) {
        Some(requested) => onchain_lots.min(requested),
        None => onchain_lots,
    };

    let is_surfpool = req.cluster == "surfpool" || req.cluster == "localnet";
    let slip_bps = req.slippage_bps.unwrap_or(if is_surfpool { 800.0 } else { 300.0 });
    let slippage = slip_bps.clamp(25.0, 1200.0) / 10_000.0;
    let (close_side, limit_price) = if want_long {
        (Side::Ask, (req.price * (1.0 - slippage)).max(1e-9))
    } else {
        (Side::Bid, req.price * (1.0 + slippage))
    };

    let builder = PhoenixTxBuilder::new(metadata);
    let close_ixs = build_close_leg_ixs(
        &builder,
        &trader,
        &req.symbol,
        live_pos.subaccount_index,
        close_side,
        limit_price,
        num_base_lots,
    )
    .await?;

    let mut ixs = Vec::with_capacity(1 + close_ixs.len());
    ixs.push(set_compute_unit_limit_ix(400_000));
    ixs.extend(close_ixs);

    let blockhash = rpc
        .get_latest_blockhash()
        .await
        .map_err(|e| anyhow!("RPC blockhash fetch failed ({}): {}", rpc_url, e))?;
    let mut tx = Transaction::new_with_payer(&ixs, Some(&authority));
    tx.message.recent_blockhash = blockhash;

    let preflight = Some(simulate_order_tx(&rpc, &tx, &req.cluster, true).await);
    let raw = bincode::serialize(&tx)?;

    Ok(BuiltTxResponse {
        tx_base64: BASE64.encode(raw),
        rpc_url,
        trader_pda: TraderKey::new_with_idx(authority, 0, live_pos.subaccount_index)
            .pda()
            .to_string(),
        num_base_lots,
        preflight,
    })
}

pub async fn build_perp_order_tx(
    metadata: &PhoenixMetadata,
    req: &BuildPerpShortRequest,
) -> Result<BuiltTxResponse> {
    let authority = Pubkey::from_str(req.authority.trim())
        .map_err(|e| anyhow!("Invalid authority pubkey: {}", e))?;
    let trader = TraderKey::new(authority);

    let market = metadata
        .get_market(&req.symbol)
        .ok_or_else(|| anyhow!("Unknown Phoenix market: {}", req.symbol))?;

    if !req.price.is_finite()
        || req.price <= 0.0
        || !req.size_usd.is_finite()
        || req.size_usd <= 0.0
        || req.size_usd > 10_000_000.0
    {
        return Err(anyhow!("Price and size_usd must be finite positive numbers"));
    }

    let num_base_lots =
        usd_to_base_lots_checked(req.size_usd, req.price, market.base_lots_decimals)?;

    let side = if req.side.eq_ignore_ascii_case("bid") || req.side.eq_ignore_ascii_case("long") {
        Side::Bid
    } else if req.side.eq_ignore_ascii_case("ask") || req.side.eq_ignore_ascii_case("short") {
        Side::Ask
    } else {
        return Err(anyhow!("side must be 'long'/'bid' or 'short'/'ask'"));
    };

    let builder = PhoenixTxBuilder::new(metadata);
    let instructions = if market.isolated_only {
        let mkt_scale = 10_f64.powi(market.base_lots_decimals as i32);
        let max_lev = market_max_leverage(
            market
                .leverage_tiers
                .iter()
                .map(|t| (t.max_leverage, (t.max_size_base_lots as f64 / mkt_scale) * req.price)),
            req.size_usd,
        )
        .max(1.0);
        let iso_collateral_usdc =
            (((req.size_usd / max_lev) * 1.15).max(10.0) * 1_000_000.0).round() as u64;
        let http = PhoenixHttpClient::new(PHOENIX_API_BASE)?;
        http.build_isolated_limit_order_tx(
            &authority,
            &req.symbol,
            side,
            req.price,
            num_base_lots,
            Some(IsolatedCollateralFlow::TransferFromCrossMargin {
                collateral: iso_collateral_usdc,
            }),
            req.post_only,
        )
        .await?
    } else {
        let ticket = LimitOrderTicket::builder()
            .authority(trader.authority())
            .trader_account(trader.pda())
            .symbol(&req.symbol)
            .side(side)
            .price(req.price)
            .num_base_lots(num_base_lots)
            .post_only(req.post_only)
            .build()?;
        builder.place_limit_order(ticket).await?
    };

    let mut ixs = Vec::with_capacity(1 + instructions.len());
    ixs.push(set_compute_unit_limit_ix(350_000));
    ixs.extend(instructions);

    let rpc_url = resolve_rpc_url(&req.cluster, req.custom_rpc.as_deref()).await?;
    let rpc = RpcClient::new_with_commitment(rpc_url.clone(), CommitmentConfig::confirmed());
    let blockhash = rpc
        .get_latest_blockhash()
        .await
        .map_err(|e| anyhow!("RPC get_latest_blockhash failed ({}): {}", rpc_url, e))?;

    let mut tx = Transaction::new_with_payer(&ixs, Some(&authority));
    tx.message.recent_blockhash = blockhash;

    let preflight = Some(simulate_tx(&rpc, &tx).await);
    let raw = bincode::serialize(&tx)?;

    Ok(BuiltTxResponse {
        tx_base64: BASE64.encode(raw),
        rpc_url,
        trader_pda: trader.pda().to_string(),
        num_base_lots,
        preflight,
    })
}

#[derive(Debug, Deserialize)]
pub struct DepositRequest {
    pub authority: String,
    pub usdc_amount: f64,
    pub cluster: String,
    pub custom_rpc: Option<String>,
}

pub async fn build_deposit_usdc_tx(
    http_client: &Client,
    metadata: &PhoenixMetadata,
    req: &DepositRequest,
) -> Result<BuiltTxResponse> {
    if !req.usdc_amount.is_finite() || req.usdc_amount <= 0.0 || req.usdc_amount > 10_000_000.0 {
        return Err(anyhow!("usdc_amount must be a finite positive USD amount"));
    }
    let authority = Pubkey::from_str(req.authority.trim())
        .map_err(|e| anyhow!("Invalid authority pubkey: {}", e))?;
    let trader = TraderKey::new(authority);

    let rpc_url = resolve_rpc_url(&req.cluster, req.custom_rpc.as_deref()).await?;
    if (req.cluster == "surfpool" || req.cluster == "localnet") && surfpool_enabled() {
        let _ = ensure_surfpool_trader_capabilities(http_client, &authority).await;
    }

    let builder = PhoenixTxBuilder::new(metadata);
    let instructions =
        builder.build_deposit_funds(trader.authority(), trader.pda(), req.usdc_amount)?;

    let rpc = RpcClient::new_with_commitment(rpc_url.clone(), CommitmentConfig::confirmed());
    let blockhash = rpc
        .get_latest_blockhash()
        .await
        .map_err(|e| anyhow!("RPC get_latest_blockhash failed ({}): {}", rpc_url, e))?;

    let mut tx = Transaction::new_with_payer(&instructions, Some(&authority));
    tx.message.recent_blockhash = blockhash;

    let preflight = Some(simulate_tx(&rpc, &tx).await);
    let raw = bincode::serialize(&tx)?;

    Ok(BuiltTxResponse {
        tx_base64: BASE64.encode(raw),
        rpc_url,
        trader_pda: trader.pda().to_string(),
        num_base_lots: 0,
        preflight,
    })
}

pub async fn build_withdraw_usdc_tx(
    http_client: &Client,
    metadata: &PhoenixMetadata,
    req: &DepositRequest,
) -> Result<BuiltTxResponse> {
    if !req.usdc_amount.is_finite() || req.usdc_amount <= 0.0 || req.usdc_amount > 10_000_000.0 {
        return Err(anyhow!("usdc_amount must be a finite positive USD amount"));
    }
    let authority = Pubkey::from_str(req.authority.trim())
        .map_err(|e| anyhow!("Invalid authority pubkey: {}", e))?;
    let trader = TraderKey::new(authority);

    let rpc_url = resolve_rpc_url(&req.cluster, req.custom_rpc.as_deref()).await?;
    if (req.cluster == "surfpool" || req.cluster == "localnet") && surfpool_enabled() {
        let _ = ensure_surfpool_trader_capabilities(http_client, &authority).await;
    }

    let builder = PhoenixTxBuilder::new(metadata);
    let instructions =
        builder.build_withdraw_funds(trader.authority(), trader.pda(), req.usdc_amount)?;

    let rpc = RpcClient::new_with_commitment(rpc_url.clone(), CommitmentConfig::confirmed());
    let blockhash = rpc
        .get_latest_blockhash()
        .await
        .map_err(|e| anyhow!("RPC get_latest_blockhash failed ({}): {}", rpc_url, e))?;

    let mut tx = Transaction::new_with_payer(&instructions, Some(&authority));
    tx.message.recent_blockhash = blockhash;

    let preflight = Some(simulate_tx(&rpc, &tx).await);
    let raw = bincode::serialize(&tx)?;

    Ok(BuiltTxResponse {
        tx_base64: BASE64.encode(raw),
        rpc_url,
        trader_pda: trader.pda().to_string(),
        num_base_lots: 0,
        preflight,
    })
}

#[derive(Debug, Deserialize)]
pub struct OnboardRequest {
    pub authority: String,
    pub cluster: String,
    pub custom_rpc: Option<String>,
}

pub async fn build_onboard_tx(
    metadata: &PhoenixMetadata,
    req: &OnboardRequest,
) -> Result<BuiltTxResponse> {
    let authority = Pubkey::from_str(req.authority.trim())
        .map_err(|e| anyhow!("Invalid wallet address: {}", e))?;
    let trader = TraderKey::new(authority);

    let rpc_url = resolve_rpc_url(&req.cluster, req.custom_rpc.as_deref()).await?;
    let is_surfpool = req.cluster == "surfpool" || req.cluster == "localnet";

    let (instructions, trader_pda_str) = if is_surfpool {
        let builder = PhoenixTxBuilder::new(metadata);
        (
            builder.build_register_trader(trader.authority(), 0, 0)?,
            trader.pda().to_string(),
        )
    } else {
        let http = PhoenixHttpClient::new(PHOENIX_API_BASE)?;
        let reg = http
            .exchange()
            .build_register_ixs(&BuildRegisterIxsRequest {
                trader_authority: authority.to_string(),
                tx_fee_payer: authority.to_string(),
                max_positions: Some(128),
            })
            .await?;
        if reg.instructions.is_empty() {
            return Err(anyhow!(
                "Phoenix Cross-Margin account is already activated for this wallet"
            ));
        }
        let mut ixs = Vec::with_capacity(reg.instructions.len());
        for ix in reg.instructions {
            let program_id = Pubkey::from_str(&ix.program_id)?;
            let accounts = ix
                .keys
                .into_iter()
                .map(|a| {
                    let pk = Pubkey::from_str(&a.pubkey)?;
                    Ok(if a.is_writable {
                        AccountMeta::new(pk, a.is_signer)
                    } else {
                        AccountMeta::new_readonly(pk, a.is_signer)
                    })
                })
                .collect::<Result<Vec<_>>>()?;
            ixs.push(Instruction {
                program_id,
                accounts,
                data: ix.data,
            });
        }
        (ixs, reg.trader_pda)
    };

    let rpc = RpcClient::new_with_commitment(rpc_url.clone(), CommitmentConfig::confirmed());
    let blockhash = rpc
        .get_latest_blockhash()
        .await
        .map_err(|e| anyhow!("RPC blockhash fetch failed ({}): {}", rpc_url, e))?;

    let mut tx = Transaction::new_with_payer(&instructions, Some(&authority));
    tx.message.recent_blockhash = blockhash;

    let preflight = if is_surfpool {
        Some(simulate_tx(&rpc, &tx).await)
    } else {
        None
    };
    let raw = bincode::serialize(&tx)?;

    Ok(BuiltTxResponse {
        tx_base64: BASE64.encode(raw),
        rpc_url,
        trader_pda: trader_pda_str,
        num_base_lots: 0,
        preflight,
    })
}

#[derive(Debug, Deserialize)]
pub struct SubmitOnboardRequest {
    pub authority: String,
    pub signed_tx_base64: String,
    pub cluster: String,
    pub custom_rpc: Option<String>,
}

async fn poll_signature_confirmed(http: &Client, rpc_url: &str, signature: &str) -> Result<()> {
    let status_body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "getSignatureStatuses",
        "params": [[signature], { "searchTransactionHistory": false }]
    });

    // Poll up to ~25s (50 × 500ms; first few faster at 250ms for local Surfpool responsiveness)
    for attempt in 0..50 {
        let delay_ms = if attempt < 8 { 250 } else { 500 };
        tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
        if let Ok(sr) = http.post(rpc_url).json(&status_body).send().await {
            if let Ok(sval) = sr.json::<serde_json::Value>().await {
                if let Some(st) = sval
                    .get("result")
                    .and_then(|r| r.get("value"))
                    .and_then(|arr| arr.get(0))
                    .filter(|v| !v.is_null())
                {
                    if let Some(tx_err) = st.get("err").filter(|e| !e.is_null()) {
                        return Err(anyhow!("Transaction failed on-chain: {}", tx_err));
                    }
                    let conf = st
                        .get("confirmationStatus")
                        .and_then(|s| s.as_str())
                        .unwrap_or("");
                    if conf == "confirmed" || conf == "finalized" {
                        return Ok(());
                    }
                }
            }
        }
    }

    Err(anyhow!(
        "Transaction {} was broadcast but did not confirm within 25s — check Solscan before retrying",
        signature
    ))
}

/// Submits a user-signed onboarding transaction:
/// - On Mainnet: relays to Phoenix `/v1/exchange/send-register-ixs` so Phoenix co-signs capabilities, then confirms.
/// - On Surfpool: broadcasts to `127.0.0.1:8899` and grants 0x3E trader capabilities on the fork.
pub async fn submit_onboard_tx(
    http: &Client,
    req: &SubmitOnboardRequest,
) -> Result<SendSignedTxResponse> {
    let authority = Pubkey::from_str(req.authority.trim())
        .map_err(|e| anyhow!("Invalid wallet address: {}", e))?;
    let rpc_url = resolve_rpc_url(&req.cluster, req.custom_rpc.as_deref()).await?;

    if req.cluster == "surfpool" || req.cluster == "localnet" {
        let sent = send_signed_tx(
            http,
            &SendSignedTxRequest {
                signed_tx_base64: req.signed_tx_base64.clone(),
                cluster: req.cluster.clone(),
                custom_rpc: req.custom_rpc.clone(),
                skip_preflight: Some(false),
            },
        )
        .await?;
        for _ in 0..6 {
            if ensure_surfpool_trader_capabilities(http, &authority)
                .await
                .unwrap_or(false)
            {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(250)).await;
        }
        return Ok(sent);
    }

    // Mainnet: let Phoenix onboarder co-sign and submit
    let phoenix_http = PhoenixHttpClient::new(PHOENIX_API_BASE)?;
    let resp = phoenix_http
        .exchange()
        .send_register_ixs(&SendRegisterIxsRequest {
            transaction: req.signed_tx_base64.trim().to_string(),
            trader_authority: authority.to_string(),
            tx_fee_payer: authority.to_string(),
            max_positions: Some(128),
            trader_pda_index: Some(0),
            trader_subaccount_index: Some(0),
        })
        .await?;

    // Confirm on-chain so immediate follow-up balance/deposit calls see the activated PDA
    let _ = poll_signature_confirmed(http, &rpc_url, &resp.signature).await;

    Ok(SendSignedTxResponse {
        signature: resp.signature,
        rpc_url,
    })
}

pub async fn fetch_trader_state(
    http: &Client,
    metadata: &PhoenixMetadata,
    authority: &str,
    cluster: &str,
    custom_rpc: Option<&str>,
) -> Result<serde_json::Value> {
    let authority_pk = Pubkey::from_str(authority.trim())
        .map_err(|e| anyhow!("Invalid wallet address: {}", e))?;
    let trader = TraderKey::new(authority_pk);
    let trader_pda = trader.pda();
    let rpc_url = resolve_rpc_url(cluster, custom_rpc).await?;
    let rpc = RpcClient::new_with_commitment(rpc_url.clone(), CommitmentConfig::confirmed());

    let usdc_mint = Pubkey::from_str(USDC_MINT)?;
    let usdc_ata = get_associated_token_address(&authority_pk, &usdc_mint)?;

    let (bal_res, scanned_res, ata_res) = tokio::join!(
        rpc.get_balance(&authority_pk),
        scan_onchain_subaccounts(&rpc, &authority_pk, metadata),
        rpc.get_token_account_balance(&usdc_ata),
    );

    // Propagate RPC outages instead of silently returning 0 balances & empty positions
    let lamports = bal_res.map_err(|e| anyhow!("RPC get_balance failed: {}", e))?;
    let scanned = scanned_res?;

    let sol_balance = lamports as f64 / 1e9;
    // ATA doesn't exist for wallets with 0 USDC (expected error); treat missing ATA as 0.0
    let wallet_usdc = ata_res.ok().and_then(|ui| ui.ui_amount).unwrap_or(0.0);

    let trader_pda_exists = scanned.parent_exists;
    let mut phoenix_usdc = scanned.parent_collateral_usd;
    let capability_flags = scanned.parent_flags;

    let isolated_collateral_usd: f64 = scanned
        .existing_subaccounts
        .values()
        .copied()
        .filter(|v| v.is_finite() && *v > 0.0)
        .sum();

    let onchain_positions: Vec<serde_json::Value> = scanned
        .positions
        .into_iter()
        .map(|p| {
            let scale = 10_f64.powi(p.base_lots_decimals as i32);
            let size_units = (p.base_lots as f64) / scale;
            let cost_usd = (p.vquote_lots as f64).abs() / 1_000_000.0;
            let entry_price = if size_units.abs() > 0.0 {
                cost_usd / size_units.abs()
            } else {
                0.0
            };
            serde_json::json!({
                "asset_id": p.asset_id,
                "symbol": p.symbol,
                "subaccount_index": p.subaccount_index,
                "isolated": p.subaccount_index > 0,
                "side": if p.base_lots > 0 { "long" } else { "short" },
                "base_lots": p.base_lots.unsigned_abs(),
                "signed_base_lots": p.base_lots,
                "size_units": size_units.abs(),
                "entry_price": entry_price,
                "notional_usd": cost_usd,
            })
        })
        .collect();

    let mut phoenix_state: Option<serde_json::Value> = None;
    if cluster != "surfpool" && cluster != "localnet" {
        let url = format!("{}/v1/trader/state/{}", PHOENIX_API_BASE, authority_pk);
        if let Ok(resp) = http.get(&url).send().await {
            if resp.status().is_success() {
                if let Ok(val) = resp.json::<serde_json::Value>().await {
                    if phoenix_usdc.is_none() {
                        let subs = val
                            .get("snapshot")
                            .and_then(|s| s.get("subaccounts"))
                            .or_else(|| val.get("subaccounts"))
                            .and_then(|v| v.as_array());
                        if let Some(first) = subs.and_then(|arr| arr.first()) {
                            // Phoenix API returns `collateral` in quote lots (1e-6 USD)
                            phoenix_usdc = first
                                .get("collateral")
                                .and_then(|v| {
                                    v.as_f64()
                                        .or_else(|| v.as_str().and_then(|s| s.parse::<f64>().ok()))
                                })
                                .filter(|v| v.is_finite())
                                .map(|lots| lots / 1_000_000.0);
                        }
                    }
                    phoenix_state = Some(val);
                }
            }
        }
    }

    Ok(serde_json::json!({
        "authority": authority_pk.to_string(),
        "trader_pda": trader_pda.to_string(),
        "cluster": cluster,
        "rpc_url": rpc_url,
        "sol_balance": sol_balance,
        "wallet_usdc": wallet_usdc,
        "trader_pda_exists": trader_pda_exists,
        "capability_flags": capability_flags,
        "can_deposit": (capability_flags & 0x10) != 0,
        "phoenix_usdc": phoenix_usdc,
        "isolated_usdc": isolated_collateral_usd,
        "onchain_positions": onchain_positions,
        "phoenix_state": phoenix_state,
    }))
}

#[derive(Debug, Deserialize)]
pub struct SurfpoolFundRequest {
    pub authority: String,
    pub sol_amount: Option<f64>,
    pub usdc_amount: Option<f64>,
}

/// Dev helper for local Surfpool forks (127.0.0.1:8899): airdrops SOL & sets USDC ATA balance via Surfpool cheatcode.
pub async fn fund_surfpool_wallet(
    http: &Client,
    req: &SurfpoolFundRequest,
) -> Result<serde_json::Value> {
    if !surfpool_enabled() {
        return Err(anyhow!("Surfpool dev faucet is disabled in production"));
    }
    let authority_pk = Pubkey::from_str(req.authority.trim())
        .map_err(|e| anyhow!("Invalid wallet address: {}", e))?;
    let rpc_url = "http://127.0.0.1:8899";

    let sol_req = req.sol_amount.unwrap_or(5.0);
    let usdc_req = req.usdc_amount.unwrap_or(2500.0);
    if !sol_req.is_finite() || !usdc_req.is_finite() {
        return Err(anyhow!("Amounts must be finite"));
    }
    let sol_lamports = (sol_req.clamp(0.1, 100.0) * 1e9).round() as u64;
    let usdc_raw = (usdc_req.clamp(10.0, 100_000.0) * 1_000_000.0).round() as u64;

    let airdrop_body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "requestAirdrop",
        "params": [authority_pk.to_string(), sol_lamports]
    });
    let usdc_body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "surfnet_setTokenAccount",
        "params": [
            authority_pk.to_string(),
            USDC_MINT,
            {
                "amount": usdc_raw,
                "state": "initialized"
            }
        ]
    });

    let (airdrop_resp, usdc_resp) = tokio::try_join!(
        http.post(rpc_url).json(&airdrop_body).send(),
        http.post(rpc_url).json(&usdc_body).send(),
    )?;

    let airdrop_val: serde_json::Value = airdrop_resp.json().await?;
    let usdc_val: serde_json::Value = usdc_resp.json().await?;

    if let Some(err) = usdc_val.get("error") {
        return Err(anyhow!("Surfpool setTokenAccount failed: {}", err));
    }

    Ok(serde_json::json!({
        "ok": true,
        "authority": authority_pk.to_string(),
        "airdrop_sig": airdrop_val.get("result"),
        "usdc_set": usdc_raw as f64 / 1_000_000.0,
        "sol_airdropped": sol_lamports as f64 / 1e9,
    }))
}

#[derive(Debug, Deserialize)]
pub struct SendSignedTxRequest {
    pub signed_tx_base64: String,
    pub cluster: String,
    pub custom_rpc: Option<String>,
    pub skip_preflight: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct SendSignedTxResponse {
    pub signature: String,
    pub rpc_url: String,
}

/// Relays a wallet-signed Solana transaction (legacy or v0) straight to the chosen RPC
/// (Surfpool 127.0.0.1:8899, Custom HTTPS RPC, or Mainnet) and waits for confirmed status.
pub async fn send_signed_tx(
    http: &Client,
    req: &SendSignedTxRequest,
) -> Result<SendSignedTxResponse> {
    let rpc_url = resolve_rpc_url(&req.cluster, req.custom_rpc.as_deref()).await?;
    let body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "sendTransaction",
        "params": [
            req.signed_tx_base64.trim(),
            {
                "encoding": "base64",
                "skipPreflight": req.skip_preflight.unwrap_or(false),
                "preflightCommitment": "confirmed",
                "maxRetries": 3
            }
        ]
    });

    let resp = http.post(&rpc_url).json(&body).send().await?;
    if !resp.status().is_success() {
        return Err(anyhow!("RPC sendTransaction returned HTTP {}", resp.status()));
    }
    let val: serde_json::Value = resp.json().await?;
    if let Some(err) = val.get("error") {
        let msg = err
            .get("message")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string())
            .unwrap_or_else(|| "RPC error".to_string());
        return Err(anyhow!("RPC sendTransaction failed: {}", msg));
    }
    let signature = val
        .get("result")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow!("RPC sendTransaction response did not contain a valid signature"))?
        .to_string();

    // Wait for confirmed/finalized status so follow-up balance & position queries never read stale pre-tx state
    poll_signature_confirmed(http, &rpc_url, &signature).await?;

    Ok(SendSignedTxResponse { signature, rpc_url })
}

/* ================= MULTI-LEG SQUAD BATTLES (1v2 & 2v2 PHOENIX BASKETS) ================= */

#[derive(Debug, Deserialize)]
pub struct SquadOpenRequest {
    pub authority: String,
    pub long_symbols: Vec<String>,
    pub short_symbols: Vec<String>,
    pub stake_usd: f64,
    pub leverage: f64,
    pub prices: HashMap<String, f64>,
    pub slippage_bps: Option<f64>,
    pub cluster: String,
    pub custom_rpc: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct SquadCloseRequest {
    pub authority: String,
    pub long_symbols: Vec<String>,
    pub short_symbols: Vec<String>,
    pub leg_lots: Option<HashMap<String, u64>>,
    pub prices: HashMap<String, f64>,
    pub slippage_bps: Option<f64>,
    pub cluster: String,
    pub custom_rpc: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SquadTxResponse {
    pub atomic: bool,
    pub rpc_url: String,
    pub trader_pda: String,
    pub long_symbols: Vec<String>,
    pub short_symbols: Vec<String>,
    pub total_side_notional_usd: f64,
    pub leg_lots: HashMap<String, u64>,
    pub txs: Vec<MatchupTxLeg>,
}

/// Greedily packs multi-leg Phoenix basket instructions into the minimum number of
/// Solana legacy transactions (<= 1,232 bytes and <= 1.2M CU each) and preflight-simulates every tx.
async fn pack_and_simulate_squad_legs(
    rpc: &RpcClient,
    rpc_url: &str,
    authority: &Pubkey,
    legs: Vec<(String, Vec<Instruction>)>,
    cluster: &str,
    is_close: bool,
) -> Result<Vec<MatchupTxLeg>> {
    let blockhash = rpc
        .get_latest_blockhash()
        .await
        .map_err(|e| anyhow!("RPC blockhash fetch failed ({}): {}", rpc_url, e))?;

    let mut batches: Vec<(Vec<String>, Vec<Instruction>)> = Vec::new();
    let mut cur_labels: Vec<String> = Vec::new();
    let mut cur_ixs: Vec<Instruction> = Vec::new();

    for (lbl, ixs) in legs {
        let mut candidate_ixs = Vec::with_capacity(1 + cur_ixs.len() + ixs.len());
        let next_count = cur_labels.len() + 1;
        let cu_limit = (340_000_u32 * next_count as u32).min(1_200_000);
        candidate_ixs.push(set_compute_unit_limit_ix(cu_limit));
        candidate_ixs.extend(cur_ixs.iter().cloned());
        candidate_ixs.extend(ixs.iter().cloned());

        let mut test_tx = Transaction::new_with_payer(&candidate_ixs, Some(authority));
        test_tx.message.recent_blockhash = blockhash;
        let test_raw = bincode::serialize(&test_tx)?;

        if !cur_labels.is_empty() && (test_raw.len() > MAX_SOLANA_LEGACY_TX_BYTES || next_count > 3) {
            batches.push((std::mem::take(&mut cur_labels), std::mem::take(&mut cur_ixs)));
        }
        cur_labels.push(lbl);
        cur_ixs.extend(ixs);
    }
    if !cur_labels.is_empty() {
        batches.push((cur_labels, cur_ixs));
    }

    let total_batches = batches.len();
    let mut out_txs = Vec::with_capacity(total_batches);
    for (idx, (labels, body_ixs)) in batches.into_iter().enumerate() {
        let cu_limit = (340_000_u32 * labels.len() as u32).min(1_200_000);
        let mut final_ixs = Vec::with_capacity(1 + body_ixs.len());
        final_ixs.push(set_compute_unit_limit_ix(cu_limit));
        final_ixs.extend(body_ixs);

        let mut tx = Transaction::new_with_payer(&final_ixs, Some(authority));
        tx.message.recent_blockhash = blockhash;
        let raw = bincode::serialize(&tx)?;
        if raw.len() > MAX_SOLANA_LEGACY_TX_BYTES {
            return Err(anyhow!(
                "Squad batch {} exceeds Solana legacy packet limit ({} > {} bytes)",
                idx + 1,
                raw.len(),
                MAX_SOLANA_LEGACY_TX_BYTES
            ));
        }

        let preflight = simulate_order_tx(rpc, &tx, cluster, is_close).await;
        let prefix = if total_batches > 1 {
            format!("{}/{} ", idx + 1, total_batches)
        } else {
            String::new()
        };
        let suffix = if total_batches == 1 { " (Atomic)" } else { "" };
        out_txs.push(MatchupTxLeg {
            label: format!("{}{}{}", prefix, labels.join(" + "), suffix),
            tx_base64: BASE64.encode(&raw),
            byte_len: raw.len(),
            preflight: Some(preflight),
        });
    }

    Ok(out_txs)
}

pub async fn build_squad_open_tx(
    metadata: &PhoenixMetadata,
    req: &SquadOpenRequest,
) -> Result<SquadTxResponse> {
    if req.long_symbols.is_empty()
        || req.short_symbols.is_empty()
        || req.long_symbols.len() > 3
        || req.short_symbols.len() > 3
    {
        return Err(anyhow!("Each squad side must have 1–3 Phoenix markets"));
    }
    if !req.stake_usd.is_finite()
        || req.stake_usd < 1.0
        || req.stake_usd > 10_000_000.0
        || !req.leverage.is_finite()
        || req.leverage < 1.0
        || req.leverage > 100.0
    {
        return Err(anyhow!("Stake ($1–$10M) and leverage (1x–100x) must be finite positive numbers"));
    }

    let mut seen = HashSet::new();
    for s in req.long_symbols.iter().chain(req.short_symbols.iter()) {
        let up = s.trim().to_ascii_uppercase();
        if !seen.insert(up) {
            return Err(anyhow!("Duplicate or overlapping asset in squad: {}", s));
        }
    }

    let authority = Pubkey::from_str(req.authority.trim())
        .map_err(|e| anyhow!("Invalid wallet address: {}", e))?;
    let trader = TraderKey::new(authority);

    let raw_side_notional = req.stake_usd * req.leverage;
    let mut squad_max_lev = f64::INFINITY;
    let mut needs_iso = false;

    for (sym, count) in req
        .long_symbols
        .iter()
        .map(|s| (s, req.long_symbols.len()))
        .chain(req.short_symbols.iter().map(|s| (s, req.short_symbols.len())))
    {
        let mkt = metadata
            .get_market(sym)
            .ok_or_else(|| anyhow!("Unknown Phoenix market: {}", sym))?;
        let price = req
            .prices
            .get(sym)
            .copied()
            .filter(|p| p.is_finite() && *p > 0.0)
            .ok_or_else(|| anyhow!("Missing live finite price for {}", sym))?;
        let scale = 10_f64.powi(mkt.base_lots_decimals as i32);
        let leg_raw_usd = raw_side_notional / count as f64;
        let lev = market_max_leverage(
            mkt.leverage_tiers
                .iter()
                .map(|t| (t.max_leverage, (t.max_size_base_lots as f64 / scale) * price)),
            leg_raw_usd,
        );
        squad_max_lev = squad_max_lev.min(lev);
        if mkt.isolated_only {
            needs_iso = true;
        }
    }

    let clamped_lev = req.leverage.clamp(1.0, squad_max_lev.max(1.0));
    let total_side_notional_usd = req.stake_usd * clamped_lev;
    let long_leg_usd = total_side_notional_usd / req.long_symbols.len() as f64;
    let short_leg_usd = total_side_notional_usd / req.short_symbols.len() as f64;

    let slip_bps = req.slippage_bps.unwrap_or(150.0);
    if !slip_bps.is_finite() {
        return Err(anyhow!("Invalid slippage_bps"));
    }
    let slippage = slip_bps.clamp(10.0, 500.0) / 10_000.0;

    let rpc_url = resolve_rpc_url(&req.cluster, req.custom_rpc.as_deref()).await?;
    let rpc = RpcClient::new_with_commitment(rpc_url.clone(), CommitmentConfig::confirmed());

    let scanned = if needs_iso {
        scan_onchain_subaccounts(&rpc, &authority, metadata).await?
    } else {
        ScannedTraderAccounts::default()
    };
    let mut reserved_subs = HashSet::new();
    let builder = PhoenixTxBuilder::new(metadata);

    let mut legs: Vec<(String, Vec<Instruction>)> =
        Vec::with_capacity(req.long_symbols.len() + req.short_symbols.len());
    let mut leg_lots: HashMap<String, u64> = HashMap::new();

    for sym in &req.long_symbols {
        let mkt = metadata.get_market(sym).unwrap();
        let price = req.prices[sym];
        let lots = usd_to_base_lots_checked(long_leg_usd, price, mkt.base_lots_decimals)?;
        let cap_price = price * (1.0 + slippage);
        let ixs = if mkt.isolated_only {
            let scale = 10_f64.powi(mkt.base_lots_decimals as i32);
            let mlev = market_max_leverage(
                mkt.leverage_tiers
                    .iter()
                    .map(|t| (t.max_leverage, (t.max_size_base_lots as f64 / scale) * price)),
                long_leg_usd,
            );
            build_isolated_open_leg_ixs(
                &builder,
                &trader,
                &scanned,
                &mut reserved_subs,
                sym,
                Side::Bid,
                cap_price,
                lots,
                long_leg_usd,
                mlev,
                (req.stake_usd * 0.5) / req.long_symbols.len() as f64,
            )
            .await?
        } else {
            let ticket = MarketOrderTicket::builder()
                .authority(trader.authority())
                .trader_account(trader.pda())
                .symbol(sym)
                .side(Side::Bid)
                .price(cap_price)
                .num_base_lots(lots)
                .build()?;
            builder.place_market_order(ticket).await?
        };
        leg_lots.insert(sym.clone(), lots);
        legs.push((format!("Long {}", sym), ixs));
    }

    for sym in &req.short_symbols {
        let mkt = metadata.get_market(sym).unwrap();
        let price = req.prices[sym];
        let lots = usd_to_base_lots_checked(short_leg_usd, price, mkt.base_lots_decimals)?;
        let floor_price = (price * (1.0 - slippage)).max(1e-9);
        let ixs = if mkt.isolated_only {
            let scale = 10_f64.powi(mkt.base_lots_decimals as i32);
            let mlev = market_max_leverage(
                mkt.leverage_tiers
                    .iter()
                    .map(|t| (t.max_leverage, (t.max_size_base_lots as f64 / scale) * price)),
                short_leg_usd,
            );
            build_isolated_open_leg_ixs(
                &builder,
                &trader,
                &scanned,
                &mut reserved_subs,
                sym,
                Side::Ask,
                floor_price,
                lots,
                short_leg_usd,
                mlev,
                (req.stake_usd * 0.5) / req.short_symbols.len() as f64,
            )
            .await?
        } else {
            let ticket = MarketOrderTicket::builder()
                .authority(trader.authority())
                .trader_account(trader.pda())
                .symbol(sym)
                .side(Side::Ask)
                .price(floor_price)
                .num_base_lots(lots)
                .build()?;
            builder.place_market_order(ticket).await?
        };
        leg_lots.insert(sym.clone(), lots);
        legs.push((format!("Short {}", sym), ixs));
    }

    let txs = pack_and_simulate_squad_legs(&rpc, &rpc_url, &authority, legs, &req.cluster, false)
        .await?;

    Ok(SquadTxResponse {
        atomic: txs.len() == 1,
        rpc_url,
        trader_pda: trader.pda().to_string(),
        long_symbols: req.long_symbols.clone(),
        short_symbols: req.short_symbols.clone(),
        total_side_notional_usd,
        leg_lots,
        txs,
    })
}

pub async fn build_squad_close_tx(
    metadata: &PhoenixMetadata,
    req: &SquadCloseRequest,
) -> Result<SquadTxResponse> {
    if req.long_symbols.is_empty() || req.short_symbols.is_empty() {
        return Err(anyhow!("Squad close requires long_symbols and short_symbols"));
    }
    let authority = Pubkey::from_str(req.authority.trim())
        .map_err(|e| anyhow!("Invalid wallet address: {}", e))?;
    let trader = TraderKey::new(authority);

    let rpc_url = resolve_rpc_url(&req.cluster, req.custom_rpc.as_deref()).await?;
    let rpc = RpcClient::new_with_commitment(rpc_url.clone(), CommitmentConfig::confirmed());

    let scanned = scan_onchain_subaccounts(&rpc, &authority, metadata).await?;

    let is_surfpool = req.cluster == "surfpool" || req.cluster == "localnet";
    let slip_bps = req
        .slippage_bps
        .unwrap_or(if is_surfpool { 800.0 } else { 300.0 });
    if !slip_bps.is_finite() {
        return Err(anyhow!("Invalid slippage_bps"));
    }
    let slippage = slip_bps.clamp(25.0, 1200.0) / 10_000.0;

    let builder = PhoenixTxBuilder::new(metadata);
    let mut legs: Vec<(String, Vec<Instruction>)> = Vec::new();
    let mut leg_lots: HashMap<String, u64> = HashMap::new();

    for sym in &req.long_symbols {
        let Some(live) = scanned
            .positions
            .iter()
            .find(|p| p.symbol.eq_ignore_ascii_case(sym) && p.base_lots > 0)
        else {
            continue;
        };
        let price = req
            .prices
            .get(sym)
            .copied()
            .filter(|p| p.is_finite() && *p > 0.0)
            .ok_or_else(|| anyhow!("Missing live price for {}", sym))?;
        let onchain = live.base_lots.unsigned_abs();
        let lots = match req
            .leg_lots
            .as_ref()
            .and_then(|m| m.get(sym))
            .copied()
            .filter(|&v| v > 0)
        {
            Some(cap) => onchain.min(cap),
            None => onchain,
        };
        if lots == 0 {
            continue;
        }
        let ixs = build_close_leg_ixs(
            &builder,
            &trader,
            sym,
            live.subaccount_index,
            Side::Ask,
            (price * (1.0 - slippage)).max(1e-9),
            lots,
        )
        .await?;
        leg_lots.insert(sym.clone(), lots);
        legs.push((format!("Close Long {}", sym), ixs));
    }

    for sym in &req.short_symbols {
        let Some(live) = scanned
            .positions
            .iter()
            .find(|p| p.symbol.eq_ignore_ascii_case(sym) && p.base_lots < 0)
        else {
            continue;
        };
        let price = req
            .prices
            .get(sym)
            .copied()
            .filter(|p| p.is_finite() && *p > 0.0)
            .ok_or_else(|| anyhow!("Missing live price for {}", sym))?;
        let onchain = live.base_lots.unsigned_abs();
        let lots = match req
            .leg_lots
            .as_ref()
            .and_then(|m| m.get(sym))
            .copied()
            .filter(|&v| v > 0)
        {
            Some(cap) => onchain.min(cap),
            None => onchain,
        };
        if lots == 0 {
            continue;
        }
        let ixs = build_close_leg_ixs(
            &builder,
            &trader,
            sym,
            live.subaccount_index,
            Side::Bid,
            price * (1.0 + slippage),
            lots,
        )
        .await?;
        leg_lots.insert(sym.clone(), lots);
        legs.push((format!("Close Short {}", sym), ixs));
    }

    if legs.is_empty() {
        return Err(anyhow!(
            "No open on-chain positions found for this squad — it may already be closed"
        ));
    }

    let txs = pack_and_simulate_squad_legs(&rpc, &rpc_url, &authority, legs, &req.cluster, true)
        .await?;

    Ok(SquadTxResponse {
        atomic: txs.len() == 1,
        rpc_url,
        trader_pda: trader.pda().to_string(),
        long_symbols: req.long_symbols.clone(),
        short_symbols: req.short_symbols.clone(),
        total_side_notional_usd: 0.0,
        leg_lots,
        txs,
    })
}
