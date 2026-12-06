use anyhow::{anyhow, Result};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use phoenix_rise::api::PhoenixHttpClient;
use phoenix_rise::core::{
    LimitOrderTicket, MarketOrderTicket, PhoenixMetadata, PhoenixTxBuilder, TraderKey,
};
use phoenix_rise::ix::types::{IsolatedCollateralFlow, OrderFlags, Side};
use reqwest::Client;
use solana_commitment_config::CommitmentConfig;
use solana_instruction::Instruction;
use solana_pubkey::Pubkey;
use solana_rpc_client::nonblocking::rpc_client::RpcClient;
use solana_transaction::Transaction;
use std::collections::HashSet;
use std::str::FromStr;

use crate::phoenix::PHOENIX_API_BASE;

use super::accounts::{
    market_max_leverage, pick_isolated_subaccount, scan_onchain_subaccounts,
    usd_to_base_lots_checked, ScannedTraderAccounts,
};
use super::rpc::{
    fetch_priority_fee_micro_lamports, prepend_compute_budget, redact_rpc_url, resolve_rpc_url,
    simulate_order_tx, simulate_tx,
};
use super::{
    BuildPerpShortRequest, BuiltTxResponse, MatchupCloseRequest, MatchupOpenRequest, MatchupTxLeg,
    MatchupTxResponse, SingleLegCloseRequest, JUP_QUOTE_API, MAX_SOLANA_LEGACY_TX_BYTES, USDC_MINT,
};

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

#[allow(clippy::too_many_arguments)]
pub(crate) async fn build_isolated_open_leg_ixs(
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

    // Ensure isolated collateral covers Phoenix initial margin (+8% fee/slippage buffer)
    // without silently exceeding user's stake when gross-IM leverage is valid.
    let min_im_usd = (leg_notional_usd / market_max_lev.max(1.0)) * 1.08;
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

pub(crate) async fn build_close_leg_ixs(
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

    if sub_idx > 0 {
        ixs.extend(builder.build_transfer_collateral_child_to_parent(
            sub_key.authority(),
            sub_key.pda(),
            parent_key.pda(),
        )?);
    }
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
        return Err(anyhow!(
            "Stake ($1–$10M) and leverage (1x–100x) must be finite positive numbers"
        ));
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
    let pair_max_lev =
        crate::matchups::compute_pair_max_leverage(&[long_max_lev], &[short_max_lev]);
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
    let safe_rpc = redact_rpc_url(&rpc_url);
    let rpc = RpcClient::new_with_commitment(rpc_url.clone(), CommitmentConfig::confirmed());

    let needs_iso = long_mkt.isolated_only || short_mkt.isolated_only;
    let scanned = if needs_iso {
        scan_onchain_subaccounts(&rpc, &authority, metadata).await?
    } else {
        ScannedTraderAccounts::default()
    };
    let mut reserved_subs = HashSet::new();
    let iso_share = req.stake_usd * 0.5;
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

    let (blockhash_res, prio_fee) = tokio::join!(
        rpc.get_latest_blockhash(),
        fetch_priority_fee_micro_lamports(&rpc, &req.cluster),
    );
    let blockhash =
        blockhash_res.map_err(|e| anyhow!("RPC blockhash fetch failed ({}): {}", safe_rpc, e))?;

    let mut combined_body = Vec::with_capacity(long_ixs.len() + short_ixs.len());
    combined_body.extend(long_ixs.clone());
    combined_body.extend(short_ixs.clone());
    let combined_ixs = prepend_compute_budget(combined_body, 650_000, prio_fee);

    let mut atomic_tx = Transaction::new_with_payer(&combined_ixs, Some(&authority));
    atomic_tx.message.recent_blockhash = blockhash;
    let atomic_raw = bincode::serialize(&atomic_tx)?;

    if atomic_raw.len() <= MAX_SOLANA_LEGACY_TX_BYTES {
        let preflight = simulate_order_tx(&rpc, &atomic_tx, &req.cluster, false).await;
        return Ok(MatchupTxResponse {
            atomic: true,
            rpc_url: safe_rpc,
            trader_pda: trader.pda().to_string(),
            long_symbol: req.long_symbol.clone(),
            short_symbol: req.short_symbol.clone(),
            effective_leverage: clamped_lev,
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

    let leg1_ixs = prepend_compute_budget(long_ixs, 400_000, prio_fee);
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

    let leg2_ixs = prepend_compute_budget(short_ixs, 400_000, prio_fee);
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
        rpc_url: safe_rpc,
        trader_pda: trader.pda().to_string(),
        long_symbol: req.long_symbol.clone(),
        short_symbol: req.short_symbol.clone(),
        effective_leverage: clamped_lev,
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
    let safe_rpc = redact_rpc_url(&rpc_url);
    let rpc = RpcClient::new_with_commitment(rpc_url.clone(), CommitmentConfig::confirmed());

    let scanned = scan_onchain_subaccounts(&rpc, &authority, metadata).await?;

    let live_long = scanned
        .positions
        .iter()
        .find(|p| p.symbol.eq_ignore_ascii_case(&req.long_symbol) && p.base_lots > 0);
    let live_short = scanned
        .positions
        .iter()
        .find(|p| p.symbol.eq_ignore_ascii_case(&req.short_symbol) && p.base_lots < 0);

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

    let (blockhash_res, prio_fee) = tokio::join!(
        rpc.get_latest_blockhash(),
        fetch_priority_fee_micro_lamports(&rpc, &req.cluster),
    );
    let blockhash =
        blockhash_res.map_err(|e| anyhow!("RPC blockhash fetch failed ({}): {}", safe_rpc, e))?;

    let mut combined_body = Vec::with_capacity(close_long_ixs.len() + close_short_ixs.len());
    combined_body.extend(close_long_ixs.clone());
    combined_body.extend(close_short_ixs.clone());
    let combined_ixs = prepend_compute_budget(combined_body, 650_000, prio_fee);

    let mut atomic_tx = Transaction::new_with_payer(&combined_ixs, Some(&authority));
    atomic_tx.message.recent_blockhash = blockhash;
    let atomic_raw = bincode::serialize(&atomic_tx)?;

    if atomic_raw.len() <= MAX_SOLANA_LEGACY_TX_BYTES {
        let preflight = simulate_order_tx(&rpc, &atomic_tx, &req.cluster, true).await;
        return Ok(MatchupTxResponse {
            atomic: true,
            rpc_url: safe_rpc,
            trader_pda: trader.pda().to_string(),
            long_symbol: req.long_symbol.clone(),
            short_symbol: req.short_symbol.clone(),
            effective_leverage: 1.0,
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
        let leg1_ixs = prepend_compute_budget(close_long_ixs, 400_000, prio_fee);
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
        let leg2_ixs = prepend_compute_budget(close_short_ixs, 400_000, prio_fee);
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
        rpc_url: safe_rpc,
        trader_pda: trader.pda().to_string(),
        long_symbol: req.long_symbol.clone(),
        short_symbol: req.short_symbol.clone(),
        effective_leverage: 1.0,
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
    let safe_rpc = redact_rpc_url(&rpc_url);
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

    let (blockhash_res, prio_fee) = tokio::join!(
        rpc.get_latest_blockhash(),
        fetch_priority_fee_micro_lamports(&rpc, &req.cluster),
    );
    let blockhash =
        blockhash_res.map_err(|e| anyhow!("RPC blockhash fetch failed ({}): {}", safe_rpc, e))?;

    let ixs = prepend_compute_budget(close_ixs, 400_000, prio_fee);
    let mut tx = Transaction::new_with_payer(&ixs, Some(&authority));
    tx.message.recent_blockhash = blockhash;

    let preflight = Some(simulate_order_tx(&rpc, &tx, &req.cluster, true).await);
    let raw = bincode::serialize(&tx)?;

    Ok(BuiltTxResponse {
        tx_base64: BASE64.encode(raw),
        rpc_url: safe_rpc,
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

    let rpc_url = resolve_rpc_url(&req.cluster, req.custom_rpc.as_deref()).await?;
    let safe_rpc = redact_rpc_url(&rpc_url);
    let rpc = RpcClient::new_with_commitment(rpc_url.clone(), CommitmentConfig::confirmed());
    let (blockhash_res, prio_fee) = tokio::join!(
        rpc.get_latest_blockhash(),
        fetch_priority_fee_micro_lamports(&rpc, &req.cluster),
    );
    let blockhash =
        blockhash_res.map_err(|e| anyhow!("RPC get_latest_blockhash failed ({}): {}", safe_rpc, e))?;

    let ixs = prepend_compute_budget(instructions, 350_000, prio_fee);
    let mut tx = Transaction::new_with_payer(&ixs, Some(&authority));
    tx.message.recent_blockhash = blockhash;

    let preflight = Some(simulate_tx(&rpc, &tx).await);
    let raw = bincode::serialize(&tx)?;

    Ok(BuiltTxResponse {
        tx_base64: BASE64.encode(raw),
        rpc_url: safe_rpc,
        trader_pda: trader.pda().to_string(),
        num_base_lots,
        preflight,
    })
}

