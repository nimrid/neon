use anyhow::{anyhow, Result};
use phoenix_rise::accounts::trader::Trader as OnChainTrader;
use phoenix_rise::core::{PhoenixMetadata, TraderKey};
use phoenix_rise::ix::prelude::get_associated_token_address;
use phoenix_rise::ix::PHOENIX_PROGRAM_ID;
use reqwest::Client;
use solana_commitment_config::CommitmentConfig;
use solana_pubkey::Pubkey;
use solana_rpc_client::nonblocking::rpc_client::RpcClient;
use std::collections::{HashMap, HashSet};
use std::str::FromStr;

use crate::phoenix::PHOENIX_API_BASE;

use super::rpc::{redact_rpc_url, resolve_rpc_url, surfpool_enabled};
use super::{MAX_ISOLATED_SUBACCOUNT_SCAN, USDC_MINT};

#[derive(Debug, Clone)]
pub(crate) struct DecodedSubaccountPos {
    pub(crate) subaccount_index: u8,
    pub(crate) asset_id: u64,
    pub(crate) symbol: String,
    pub(crate) base_lots: i64,
    pub(crate) vquote_lots: i64,
    pub(crate) base_lots_decimals: i8,
}

#[derive(Debug, Default)]
pub(crate) struct ScannedTraderAccounts {
    pub(crate) parent_exists: bool,
    pub(crate) parent_collateral_usd: Option<f64>,
    pub(crate) parent_flags: u32,
    pub(crate) existing_subaccounts: HashMap<u8, f64>,
    pub(crate) positions: Vec<DecodedSubaccountPos>,
}

/// On local Surfpool forks (127.0.0.1:8899), Phoenix's hosted onboarder cannot co-sign local txs.
/// After `RegisterTrader` initializes the Trader PDA, enable the standard 0x3E capability bits
/// directly on the local Surfpool fork via `surfnet_setAccount`, preserving any existing HOT bit.
pub(crate) async fn ensure_surfpool_trader_capabilities(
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

/// Scans cross-margin (`subaccount_index = 0`) and isolated subaccounts (`1..=16`)
/// in a single `getMultipleAccounts` RPC round-trip. Works identically on Mainnet & Surfpool!
pub(crate) async fn scan_onchain_subaccounts(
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

pub(crate) fn usd_to_base_lots_checked(
    notional_usd: f64,
    price: f64,
    base_lots_decimals: i8,
) -> Result<u64> {
    if !notional_usd.is_finite() || notional_usd <= 0.0 || !price.is_finite() || price <= 0.0 {
        return Err(anyhow!(
            "Order notional and price must be finite positive numbers"
        ));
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

pub(crate) fn market_max_leverage(
    tiers: impl Iterator<Item = (f64, f64)>,
    leg_notional_usd: f64,
) -> f64 {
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
/// 2. Reuse an existing empty isolated subaccount (not reserved by another leg).
/// 3. Allocate the lowest unused subaccount index in 1..=16.
pub(crate) fn pick_isolated_subaccount(
    scanned: &ScannedTraderAccounts,
    symbol: &str,
    reserved: &mut HashSet<u8>,
) -> Result<(u8, bool, f64)> {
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

    let lamports = bal_res.map_err(|e| anyhow!("RPC get_balance failed: {}", e))?;
    let scanned = scanned_res?;

    let sol_balance = lamports as f64 / 1e9;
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
        "rpc_url": redact_rpc_url(&rpc_url),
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

