use anyhow::{anyhow, Result};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use phoenix_rise::core::{MarketOrderTicket, PhoenixMetadata, PhoenixTxBuilder, TraderKey};
use phoenix_rise::ix::types::Side;
use solana_commitment_config::CommitmentConfig;
use solana_instruction::Instruction;
use solana_pubkey::Pubkey;
use solana_rpc_client::nonblocking::rpc_client::RpcClient;
use solana_transaction::Transaction;
use std::collections::{HashMap, HashSet};
use std::str::FromStr;

use super::accounts::{
    market_max_leverage, scan_onchain_subaccounts, usd_to_base_lots_checked, ScannedTraderAccounts,
};
use super::matchup::{build_close_leg_ixs, build_isolated_open_leg_ixs};
use super::rpc::{
    fetch_priority_fee_micro_lamports, prepend_compute_budget, redact_rpc_url, resolve_rpc_url,
    simulate_order_tx,
};
use super::{
    MatchupTxLeg, PreflightResult, SquadCloseRequest, SquadOpenRequest, SquadTxResponse,
    MAX_SOLANA_LEGACY_TX_BYTES,
};

fn is_cu_exceeded_error(pf: &PreflightResult) -> bool {
    if pf.ok {
        return false;
    }
    let err_s = pf.err.as_deref().unwrap_or("");
    let logs_match = pf
        .logs
        .iter()
        .any(|l| l.contains("exceeded CUs meter") || l.contains("ComputationalBudgetExceeded"));
    err_s.contains("ComputationalBudgetExceeded")
        || err_s.contains("ProgramFailedToComplete")
        || logs_match
}

/// Greedily packs multi-leg Phoenix basket instructions into the minimum number of
/// Solana legacy transactions (<= 1,232 bytes, <= 1.35M CU, up to 4 legs/tx, WITH Mainnet
/// priority fees). If a 3- or 4-leg atomic batch ever hits Solana's CU limit during preflight,
/// it automatically splits that batch in half so Mainnet execution never gets stuck.
async fn pack_and_simulate_squad_legs(
    rpc: &RpcClient,
    safe_rpc: &str,
    authority: &Pubkey,
    legs: Vec<(String, Vec<Instruction>)>,
    cluster: &str,
    is_close: bool,
) -> Result<Vec<MatchupTxLeg>> {
    let (blockhash_res, prio_fee) = tokio::join!(
        rpc.get_latest_blockhash(),
        fetch_priority_fee_micro_lamports(rpc, cluster),
    );
    let blockhash =
        blockhash_res.map_err(|e| anyhow!("RPC blockhash fetch failed ({}): {}", safe_rpc, e))?;

    let mut batches: Vec<Vec<(String, Vec<Instruction>)>> = Vec::new();
    let mut cur_batch: Vec<(String, Vec<Instruction>)> = Vec::new();

    for (lbl, ixs) in legs {
        let next_count = cur_batch.len() + 1;
        let cu_limit = (350_000_u32 * next_count as u32).min(1_400_000);
        let mut candidate_body: Vec<Instruction> = cur_batch
            .iter()
            .flat_map(|(_, existing)| existing.iter().cloned())
            .collect();
        candidate_body.extend(ixs.iter().cloned());
        let candidate_ixs = prepend_compute_budget(candidate_body, cu_limit, prio_fee);

        let mut test_tx = Transaction::new_with_payer(&candidate_ixs, Some(authority));
        test_tx.message.recent_blockhash = blockhash;
        let test_raw = bincode::serialize(&test_tx)?;

        if !cur_batch.is_empty() && (test_raw.len() > MAX_SOLANA_LEGACY_TX_BYTES || next_count > 4)
        {
            batches.push(std::mem::take(&mut cur_batch));
        }
        cur_batch.push((lbl, ixs));
    }
    if !cur_batch.is_empty() {
        batches.push(cur_batch);
    }

    // Simulate every batch; if a multi-leg batch hits CU limit on Mainnet, auto-split in half!
    let mut resolved: Vec<(Vec<String>, Vec<u8>, PreflightResult)> = Vec::new();
    let mut queue: std::collections::VecDeque<Vec<(String, Vec<Instruction>)>> = batches.into();
    while let Some(batch) = queue.pop_front() {
        let cu_limit = (350_000_u32 * batch.len() as u32).min(1_400_000);
        let body_ixs: Vec<Instruction> = batch
            .iter()
            .flat_map(|(_, ixs)| ixs.iter().cloned())
            .collect();
        let final_ixs = prepend_compute_budget(body_ixs, cu_limit, prio_fee);
        let mut tx = Transaction::new_with_payer(&final_ixs, Some(authority));
        tx.message.recent_blockhash = blockhash;
        let raw = bincode::serialize(&tx)?;
        if raw.len() > MAX_SOLANA_LEGACY_TX_BYTES {
            return Err(anyhow!(
                "Squad batch exceeds Solana legacy packet limit ({} > {} bytes)",
                raw.len(),
                MAX_SOLANA_LEGACY_TX_BYTES
            ));
        }
        let pf = simulate_order_tx(rpc, &tx, cluster, is_close).await;
        if is_cu_exceeded_error(&pf) && batch.len() > 2 {
            let mid = batch.len() / 2;
            let right = batch[mid..].to_vec();
            let left = batch[..mid].to_vec();
            queue.push_front(right);
            queue.push_front(left);
            continue;
        }
        let labels = batch.into_iter().map(|(l, _)| l).collect();
        resolved.push((labels, raw, pf));
    }

    let total_batches = resolved.len();
    let mut out_txs = Vec::with_capacity(total_batches);
    for (idx, (labels, raw, preflight)) in resolved.into_iter().enumerate() {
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
        return Err(anyhow!(
            "Stake ($1–$10M) and leverage (1x–100x) must be finite positive numbers"
        ));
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
    let mut long_levs = Vec::with_capacity(req.long_symbols.len());
    let mut short_levs = Vec::with_capacity(req.short_symbols.len());
    let mut needs_iso = false;

    for (sym, count, is_long) in req
        .long_symbols
        .iter()
        .map(|s| (s, req.long_symbols.len(), true))
        .chain(
            req.short_symbols
                .iter()
                .map(|s| (s, req.short_symbols.len(), false)),
        )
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
        if is_long {
            long_levs.push(lev);
        } else {
            short_levs.push(lev);
        }
        if mkt.isolated_only {
            needs_iso = true;
        }
    }

    let squad_max_lev = crate::matchups::compute_pair_max_leverage(&long_levs, &short_levs);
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
    let safe_rpc = redact_rpc_url(&rpc_url);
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

    let txs = pack_and_simulate_squad_legs(&rpc, &safe_rpc, &authority, legs, &req.cluster, false)
        .await?;

    Ok(SquadTxResponse {
        atomic: txs.len() == 1,
        rpc_url: safe_rpc,
        trader_pda: trader.pda().to_string(),
        long_symbols: req.long_symbols.clone(),
        short_symbols: req.short_symbols.clone(),
        effective_leverage: clamped_lev,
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
    let safe_rpc = redact_rpc_url(&rpc_url);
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

    let txs = pack_and_simulate_squad_legs(&rpc, &safe_rpc, &authority, legs, &req.cluster, true)
        .await?;

    Ok(SquadTxResponse {
        atomic: txs.len() == 1,
        rpc_url: safe_rpc,
        trader_pda: trader.pda().to_string(),
        long_symbols: req.long_symbols.clone(),
        short_symbols: req.short_symbols.clone(),
        effective_leverage: 1.0,
        total_side_notional_usd: 0.0,
        leg_lots,
        txs,
    })
}
