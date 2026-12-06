mod accounts;
mod matchup;
mod onboarding;
mod rpc;
mod squad;

use serde::{Deserialize, Serialize};
use std::collections::HashMap;

pub use accounts::fetch_trader_state;
pub use matchup::{
    build_jupiter_swap_tx, build_matchup_close_tx, build_matchup_open_tx, build_perp_order_tx,
    build_single_leg_close_tx, fetch_jupiter_quote,
};
pub use onboarding::{
    build_deposit_usdc_tx, build_onboard_tx, build_withdraw_usdc_tx, fund_surfpool_wallet,
    submit_onboard_tx,
};
pub use rpc::{confirm_tx_signature, send_signed_tx, surfpool_enabled};
pub use squad::{build_squad_close_tx, build_squad_open_tx};

pub const USDC_MINT: &str = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
pub const JUP_QUOTE_API: &str = "https://lite-api.jup.ag/swap/v1";
pub(crate) const COMPUTE_BUDGET_PROGRAM_ID: &str = "ComputeBudget111111111111111111111111111111";
pub(crate) const PHOENIX_PROGRAM_ID_STR: &str = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
pub(crate) const MAX_SOLANA_LEGACY_TX_BYTES: usize = 1232;
pub(crate) const MAX_ISOLATED_SUBACCOUNT_SCAN: u8 = 16;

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

#[derive(Debug, Clone, Serialize)]
pub struct PreflightResult {
    pub ok: bool,
    pub units_consumed: Option<u64>,
    pub err: Option<String>,
    pub logs: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct BuiltTxResponse {
    pub tx_base64: String,
    pub rpc_url: String,
    pub trader_pda: String,
    pub num_base_lots: u64,
    pub preflight: Option<PreflightResult>,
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
    pub side: String,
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
    pub effective_leverage: f64,
    pub leg_notional_usd: f64,
    pub long_base_lots: u64,
    pub short_base_lots: u64,
    pub txs: Vec<MatchupTxLeg>,
}

#[derive(Debug, Deserialize)]
pub struct DepositRequest {
    pub authority: String,
    pub usdc_amount: f64,
    pub cluster: String,
    pub custom_rpc: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct OnboardRequest {
    pub authority: String,
    pub cluster: String,
    pub custom_rpc: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct SubmitOnboardRequest {
    pub authority: String,
    pub signed_tx_base64: String,
    pub cluster: String,
    pub custom_rpc: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct SurfpoolFundRequest {
    pub authority: String,
    pub sol_amount: Option<f64>,
    pub usdc_amount: Option<f64>,
}

#[derive(Debug, Deserialize)]
pub struct SendSignedTxRequest {
    pub signed_tx_base64: String,
    pub cluster: String,
    pub custom_rpc: Option<String>,
    pub skip_preflight: Option<bool>,
}

#[derive(Debug, Deserialize)]
pub struct ConfirmTxRequest {
    pub signature: String,
    pub cluster: String,
    pub custom_rpc: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct SendSignedTxResponse {
    pub signature: String,
    pub rpc_url: String,
}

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
    pub effective_leverage: f64,
    pub total_side_notional_usd: f64,
    pub leg_lots: HashMap<String, u64>,
    pub txs: Vec<MatchupTxLeg>,
}

#[cfg(test)]
mod tests {
    use super::accounts::{market_max_leverage, usd_to_base_lots_checked};
    use super::rpc::{redact_rpc_url, set_compute_unit_limit_ix, set_compute_unit_price_ix};
    use crate::matchups::compute_pair_max_leverage;

    #[test]
    fn redacts_rpc_api_keys_completely() {
        let secret = "https://mainnet.helius-rpc.com/?api-key=super-secret-123";
        let safe = redact_rpc_url(secret);
        assert_eq!(safe, "https://mainnet.helius-rpc.com");
        assert!(!safe.contains("super-secret"));
        assert!(!safe.contains("api-key"));

        let path_secret = "https://example-node.quiknode.pro/abcdef1234567890/";
        assert_eq!(redact_rpc_url(path_secret), "https://example-node.quiknode.pro");

        let local = "http://127.0.0.1:8899";
        assert_eq!(redact_rpc_url(local), "http://127.0.0.1:8899");
    }

    #[test]
    fn gross_im_leverage_caps_match_phoenix_margin_math() {
        // 1v1 SOL (25x) vs ETH (25x) => floor(0.95 / (0.04 + 0.04)) = 11
        assert_eq!(compute_pair_max_leverage(&[25.0], &[25.0]), 11.0);
        // 1v2 SOL (25x) vs BTC (40x) + ETH (25x) => floor(0.95 / (0.04 + 0.0325)) = 13
        assert_eq!(compute_pair_max_leverage(&[25.0], &[40.0, 25.0]), 13.0);
        // 2v2 NVDA (20x) + AMD (10x) vs AAPL (20x) + MSFT (20x) => floor(0.95 / (0.075 + 0.05)) = 7
        assert_eq!(compute_pair_max_leverage(&[20.0, 10.0], &[20.0, 20.0]), 7.0);
        // Very low leverage markets still clamp to >= 1x
        assert_eq!(compute_pair_max_leverage(&[1.0], &[1.0]), 1.0);
    }

    #[test]
    fn compute_budget_ix_encoding_is_valid() {
        let limit = set_compute_unit_limit_ix(650_000);
        assert_eq!(limit.data.len(), 5);
        assert_eq!(limit.data[0], 2u8);
        assert_eq!(u32::from_le_bytes(limit.data[1..5].try_into().unwrap()), 650_000);

        let price = set_compute_unit_price_ix(50_000);
        assert_eq!(price.data.len(), 9);
        assert_eq!(price.data[0], 3u8);
        assert_eq!(u64::from_le_bytes(price.data[1..9].try_into().unwrap()), 50_000);
    }

    #[test]
    fn lot_and_tier_math_handles_edge_cases() {
        assert_eq!(usd_to_base_lots_checked(100.0, 100.0, 3).unwrap(), 1000);
        assert!(usd_to_base_lots_checked(0.0001, 100_000.0, 2).is_err());

        let tiers = vec![(25.0, 50_000.0), (10.0, 500_000.0), (5.0, 5_000_000.0)];
        assert_eq!(market_max_leverage(tiers.iter().copied(), 10_000.0), 25.0);
        assert_eq!(market_max_leverage(tiers.iter().copied(), 100_000.0), 10.0);
        assert_eq!(market_max_leverage(tiers.iter().copied(), 10_000_000.0), 5.0);
    }
}

