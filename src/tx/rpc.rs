use anyhow::{anyhow, Result};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use phoenix_rise::ix::PHOENIX_PROGRAM_ID;
use reqwest::{Client, Url};
use solana_instruction::Instruction;
use solana_pubkey::Pubkey;
use solana_rpc_client::nonblocking::rpc_client::RpcClient;
use solana_transaction::Transaction;
use std::net::IpAddr;
use std::str::FromStr;
use std::time::Duration;

use super::{
    ConfirmTxRequest, PreflightResult, SendSignedTxRequest, SendSignedTxResponse,
    COMPUTE_BUDGET_PROGRAM_ID, PHOENIX_PROGRAM_ID_STR,
};

const DEFAULT_MAINNET_PRIORITY_FEE_MICRO_LAMPORTS: u64 = 35_000;
const MIN_MAINNET_PRIORITY_FEE_MICRO_LAMPORTS: u64 = 25_000;
const MAX_MAINNET_PRIORITY_FEE_MICRO_LAMPORTS: u64 = 250_000;

/// Native Solana ComputeBudget::SetComputeUnitLimit instruction (discriminant 2 + u32 LE).
pub(crate) fn set_compute_unit_limit_ix(units: u32) -> Instruction {
    let mut data = Vec::with_capacity(5);
    data.push(2u8);
    data.extend_from_slice(&units.to_le_bytes());
    Instruction {
        program_id: Pubkey::from_str(COMPUTE_BUDGET_PROGRAM_ID).expect("compute budget id"),
        accounts: vec![],
        data,
    }
}

/// Native Solana ComputeBudget::SetComputeUnitPrice instruction (discriminant 3 + u64 LE).
pub(crate) fn set_compute_unit_price_ix(micro_lamports: u64) -> Instruction {
    let mut data = Vec::with_capacity(9);
    data.push(3u8);
    data.extend_from_slice(&micro_lamports.to_le_bytes());
    Instruction {
        program_id: Pubkey::from_str(COMPUTE_BUDGET_PROGRAM_ID).expect("compute budget id"),
        accounts: vec![],
        data,
    }
}

/// Prepends Solana ComputeBudget limit + optional priority fee instructions.
pub(crate) fn prepend_compute_budget(
    body_ixs: Vec<Instruction>,
    cu_limit: u32,
    priority_fee_micro_lamports: u64,
) -> Vec<Instruction> {
    let extra = if priority_fee_micro_lamports > 0 { 2 } else { 1 };
    let mut ixs = Vec::with_capacity(extra + body_ixs.len());
    ixs.push(set_compute_unit_limit_ix(cu_limit));
    if priority_fee_micro_lamports > 0 {
        ixs.push(set_compute_unit_price_ix(priority_fee_micro_lamports));
    }
    ixs.extend(body_ixs);
    ixs
}

/// Queries recent Solana prioritization fees for Phoenix accounts on Mainnet/Custom RPCs.
/// Returns 0 on local Surfpool forks, and clamps Mainnet fees to a safe [25k, 250k] micro-lamports/CU band.
pub(crate) async fn fetch_priority_fee_micro_lamports(rpc: &RpcClient, cluster: &str) -> u64 {
    if cluster == "surfpool" || cluster == "localnet" {
        return 0;
    }
    let query = tokio::time::timeout(
        Duration::from_millis(1500),
        rpc.get_recent_prioritization_fees(&[*PHOENIX_PROGRAM_ID]),
    )
    .await;

    let Ok(Ok(fees)) = query else {
        return DEFAULT_MAINNET_PRIORITY_FEE_MICRO_LAMPORTS;
    };
    let mut non_zero: Vec<u64> = fees
        .into_iter()
        .map(|f| f.prioritization_fee)
        .filter(|&v| v > 0)
        .collect();
    if non_zero.is_empty() {
        return DEFAULT_MAINNET_PRIORITY_FEE_MICRO_LAMPORTS;
    }
    non_zero.sort_unstable();
    let p75_idx = ((non_zero.len() - 1) * 3) / 4;
    non_zero[p75_idx].clamp(
        MIN_MAINNET_PRIORITY_FEE_MICRO_LAMPORTS,
        MAX_MAINNET_PRIORITY_FEE_MICRO_LAMPORTS,
    )
}

/// Strips query strings (`?api-key=...`), path credentials, and userinfo from RPC URLs
/// so private Helius/QuickNode/Triton keys are NEVER exposed in API responses or error messages.
pub fn redact_rpc_url(raw: &str) -> String {
    let Ok(parsed) = Url::parse(raw.trim()) else {
        return "solana-rpc".to_string();
    };
    let Some(host) = parsed.host_str() else {
        return "solana-rpc".to_string();
    };
    match parsed.port() {
        Some(port) => format!("{}://{}:{}", parsed.scheme(), host, port),
        None => format!("{}://{}", parsed.scheme(), host),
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
pub(crate) async fn resolve_rpc_url(cluster: &str, custom_rpc: Option<&str>) -> Result<String> {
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
        _ => {
            let env_url = std::env::var("SOLANA_RPC_URL")
                .ok()
                .or_else(|| std::env::var("HELIUS_RPC_URL").ok())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty());
            Ok(env_url.unwrap_or_else(|| "https://api.mainnet-beta.solana.com".to_string()))
        }
    }
}

pub(crate) async fn simulate_tx(rpc: &RpcClient, tx: &Transaction) -> PreflightResult {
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
pub(crate) async fn simulate_order_tx(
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

pub(crate) async fn poll_signature_confirmed(
    http: &Client,
    rpc_url: &str,
    signature: &str,
) -> Result<()> {
    let sig = signature.trim();
    if sig.len() < 32 || sig.len() > 128 {
        return Err(anyhow!("Invalid Solana transaction signature"));
    }
    let status_body = serde_json::json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "getSignatureStatuses",
        "params": [[sig], { "searchTransactionHistory": false }]
    });

    // Poll up to ~35s (70 × 500ms; first 8 faster at 250ms for local Surfpool / fast Mainnet slots)
    for attempt in 0..70 {
        let delay_ms = if attempt < 8 { 250 } else { 500 };
        tokio::time::sleep(Duration::from_millis(delay_ms)).await;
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
        "Transaction {} was broadcast but did not confirm within 35s — check Solscan before retrying",
        sig
    ))
}

/// Relays a wallet-signed Solana transaction (legacy or v0) straight to the chosen RPC
/// and waits for confirmed status before returning.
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

    poll_signature_confirmed(http, &rpc_url, &signature).await?;

    Ok(SendSignedTxResponse {
        signature,
        rpc_url: redact_rpc_url(&rpc_url),
    })
}

/// Confirms a transaction signature already broadcast by a Mainnet browser wallet
/// (`signAndSendTransaction`) via NEON's dedicated RPC until `confirmed` or on-chain error.
pub async fn confirm_tx_signature(
    http: &Client,
    req: &ConfirmTxRequest,
) -> Result<SendSignedTxResponse> {
    let rpc_url = resolve_rpc_url(&req.cluster, req.custom_rpc.as_deref()).await?;
    let sig = req.signature.trim().to_string();
    poll_signature_confirmed(http, &rpc_url, &sig).await?;
    Ok(SendSignedTxResponse {
        signature: sig,
        rpc_url: redact_rpc_url(&rpc_url),
    })
}

