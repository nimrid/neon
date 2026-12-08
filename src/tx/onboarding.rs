use anyhow::{anyhow, Result};
use base64::engine::general_purpose::STANDARD as BASE64;
use base64::Engine;
use phoenix_rise::api::{BuildRegisterIxsRequest, PhoenixHttpClient, SendRegisterIxsRequest};
use phoenix_rise::core::{PhoenixMetadata, PhoenixTxBuilder, TraderKey};
use reqwest::Client;
use solana_commitment_config::CommitmentConfig;
use solana_instruction::{AccountMeta, Instruction};
use solana_pubkey::Pubkey;
use solana_rpc_client::nonblocking::rpc_client::RpcClient;
use solana_transaction::Transaction;
use std::str::FromStr;

use crate::phoenix::PHOENIX_API_BASE;

use super::accounts::ensure_surfpool_trader_capabilities;
use super::rpc::{
    fetch_priority_fee_micro_lamports, poll_signature_confirmed, prepend_compute_budget,
    redact_rpc_url, resolve_rpc_url, send_signed_tx, simulate_tx, surfpool_enabled,
};
use super::{
    BuiltTxResponse, DepositRequest, OnboardRequest, SendSignedTxRequest, SendSignedTxResponse,
    SubmitOnboardRequest, SurfpoolFundRequest, USDC_MINT,
};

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
    let safe_rpc = redact_rpc_url(&rpc_url);
    if (req.cluster == "surfpool" || req.cluster == "localnet") && surfpool_enabled() {
        let _ = ensure_surfpool_trader_capabilities(http_client, &authority).await;
    }

    let builder = PhoenixTxBuilder::new(metadata);
    let body_ixs =
        builder.build_deposit_funds(trader.authority(), trader.pda(), req.usdc_amount)?;

    let rpc = RpcClient::new_with_commitment(rpc_url.clone(), CommitmentConfig::confirmed());
    let (blockhash_res, prio_fee) = tokio::join!(
        rpc.get_latest_blockhash(),
        fetch_priority_fee_micro_lamports(&rpc, &req.cluster),
    );
    let blockhash =
        blockhash_res.map_err(|e| anyhow!("RPC get_latest_blockhash failed ({}): {}", safe_rpc, e))?;

    let ixs = prepend_compute_budget(body_ixs, 450_000, prio_fee);
    let mut tx = Transaction::new_with_payer(&ixs, Some(&authority));
    tx.message.recent_blockhash = blockhash;

    let preflight = Some(simulate_tx(&rpc, &tx).await);
    let raw = bincode::serialize(&tx)?;

    Ok(BuiltTxResponse {
        tx_base64: BASE64.encode(raw),
        rpc_url: safe_rpc,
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
    let safe_rpc = redact_rpc_url(&rpc_url);
    if (req.cluster == "surfpool" || req.cluster == "localnet") && surfpool_enabled() {
        let _ = ensure_surfpool_trader_capabilities(http_client, &authority).await;
    }

    let builder = PhoenixTxBuilder::new(metadata);
    let body_ixs =
        builder.build_withdraw_funds(trader.authority(), trader.pda(), req.usdc_amount)?;

    let rpc = RpcClient::new_with_commitment(rpc_url.clone(), CommitmentConfig::confirmed());
    let (blockhash_res, prio_fee) = tokio::join!(
        rpc.get_latest_blockhash(),
        fetch_priority_fee_micro_lamports(&rpc, &req.cluster),
    );
    let blockhash =
        blockhash_res.map_err(|e| anyhow!("RPC get_latest_blockhash failed ({}): {}", safe_rpc, e))?;

    let ixs = prepend_compute_budget(body_ixs, 450_000, prio_fee);
    let mut tx = Transaction::new_with_payer(&ixs, Some(&authority));
    tx.message.recent_blockhash = blockhash;

    let preflight = Some(simulate_tx(&rpc, &tx).await);
    let raw = bincode::serialize(&tx)?;

    Ok(BuiltTxResponse {
        tx_base64: BASE64.encode(raw),
        rpc_url: safe_rpc,
        trader_pda: trader.pda().to_string(),
        num_base_lots: 0,
        preflight,
    })
}

pub async fn build_onboard_tx(
    metadata: &PhoenixMetadata,
    req: &OnboardRequest,
) -> Result<BuiltTxResponse> {
    let authority = Pubkey::from_str(req.authority.trim())
        .map_err(|e| anyhow!("Invalid wallet address: {}", e))?;
    let trader = TraderKey::new(authority);

    let rpc_url = resolve_rpc_url(&req.cluster, req.custom_rpc.as_deref()).await?;
    let safe_rpc = redact_rpc_url(&rpc_url);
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
    // Use `finalized` on Mainnet so Phoenix's internal RPC node is guaranteed to already
    // recognize this blockhash in both its finalized and confirmed banks (eliminates
    // Helius-ahead-of-Phoenix `UiTransactionError(BlockhashNotFound)` races).
    let blockhash = if is_surfpool {
        rpc.get_latest_blockhash()
            .await
            .map_err(|e| anyhow!("RPC blockhash fetch failed ({}): {}", safe_rpc, e))?
    } else {
        rpc.get_latest_blockhash_with_commitment(CommitmentConfig::finalized())
            .await
            .map_err(|e| anyhow!("RPC finalized blockhash fetch failed ({}): {}", safe_rpc, e))?
            .0
    };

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
        rpc_url: safe_rpc,
        trader_pda: trader_pda_str,
        num_base_lots: 0,
        preflight,
    })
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

    let phoenix_http = PhoenixHttpClient::new(PHOENIX_API_BASE)?;
    let send_req = SendRegisterIxsRequest {
        transaction: req.signed_tx_base64.trim().to_string(),
        trader_authority: authority.to_string(),
        tx_fee_payer: authority.to_string(),
        max_positions: Some(128),
        trader_pda_index: Some(0),
        trader_subaccount_index: Some(0),
    };

    // Submit to Phoenix's co-signer; if Phoenix's internal RPC momentarily lags behind our RPC
    // on `BlockhashNotFound`, check validity on our RPC and retry up to 2 times without re-signing.
    let mut last_err = None;
    let mut resp_opt = None;
    for attempt in 0..3 {
        match phoenix_http.exchange().send_register_ixs(&send_req).await {
            Ok(resp) => {
                resp_opt = Some(resp);
                break;
            }
            Err(e) => {
                let msg = e.to_string();
                let is_bh_not_found = msg.contains("BlockhashNotFound");
                if is_bh_not_found && attempt < 2 {
                    let delay_ms = if attempt == 0 { 1200 } else { 2500 };
                    tracing::warn!(
                        "Phoenix send-register-ixs hit BlockhashNotFound (attempt {}/3), retrying in {}ms...",
                        attempt + 1,
                        delay_ms
                    );
                    tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
                    continue;
                }
                if is_bh_not_found {
                    // Inspect whether the signed tx blockhash is valid on Mainnet to give a precise error
                    let rpc = RpcClient::new_with_commitment(
                        rpc_url.clone(),
                        CommitmentConfig::confirmed(),
                    );
                    let bh_still_valid = BASE64
                        .decode(req.signed_tx_base64.trim())
                        .ok()
                        .and_then(|raw| bincode::deserialize::<Transaction>(&raw).ok())
                        .map(|tx| tx.message.recent_blockhash);
                    let valid_on_mainnet = match bh_still_valid {
                        Some(bh) => rpc
                            .is_blockhash_valid(&bh, CommitmentConfig::processed())
                            .await
                            .unwrap_or(false),
                        None => false,
                    };
                    if !valid_on_mainnet {
                        return Err(anyhow!(
                            "Activation blockhash expired or is not from Solana Mainnet. Make sure your wallet is set to Solana Mainnet and click Activate Phoenix again (approve within 45s)."
                        ));
                    }
                }
                last_err = Some(anyhow!("{}", msg));
                break;
            }
        }
    }
    let resp = match resp_opt {
        Some(r) => r,
        None => return Err(last_err.unwrap_or_else(|| anyhow!("Phoenix activation failed"))),
    };

    poll_signature_confirmed(http, &rpc_url, &resp.signature).await?;

    Ok(SendSignedTxResponse {
        signature: resp.signature,
        rpc_url: redact_rpc_url(&rpc_url),
    })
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

