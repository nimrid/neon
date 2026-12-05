use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MarketCategory {
    Crypto,
    Equities,
    Etfs,
    Commodities,
    Fx,
    PreIpo,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CarryTier {
    /// Spot asset is accepted directly as Phoenix cross-margin collateral (SOL, cbBTC, wETH, wHYPE)
    NativeCollateral,
    /// Tokenized SPL spot exists on Solana via Jupiter (e.g. xStocks: NVDAx, AAPLx, TSLAx, SPYx)
    TokenizedSpot,
    /// No liquid Solana SPL spot; basis / perp-only or beta-hedged
    BasisOnly,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SpotLegInfo {
    pub spot_symbol: String,
    pub mint: String,
    pub is_native_collateral: bool,
    pub collateral_discount_bps: Option<u32>,
}

/// Known Solana SPL spot mints for Phoenix perp markets (native collateral + tokenized xStocks/ETFs)
pub fn resolve_spot_leg(symbol: &str, collateral_discount_bps: Option<u32>, collateral_mint: Option<&str>) -> (CarryTier, Option<SpotLegInfo>) {
    // 1. Native Phoenix spot collateral
    match symbol {
        "SOL" => {
            return (
                CarryTier::NativeCollateral,
                Some(SpotLegInfo {
                    spot_symbol: "SOL".to_string(),
                    mint: "So11111111111111111111111111111111111111112".to_string(),
                    is_native_collateral: true,
                    collateral_discount_bps: collateral_discount_bps.or(Some(2000)),
                }),
            );
        }
        "BTC" => {
            return (
                CarryTier::NativeCollateral,
                Some(SpotLegInfo {
                    spot_symbol: "cbBTC".to_string(),
                    mint: collateral_mint.unwrap_or("cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij").to_string(),
                    is_native_collateral: true,
                    collateral_discount_bps: collateral_discount_bps.or(Some(2000)),
                }),
            );
        }
        "ETH" => {
            return (
                CarryTier::NativeCollateral,
                Some(SpotLegInfo {
                    spot_symbol: "wETH".to_string(),
                    mint: collateral_mint.unwrap_or("7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs").to_string(),
                    is_native_collateral: true,
                    collateral_discount_bps: collateral_discount_bps.or(Some(2500)),
                }),
            );
        }
        "HYPE" => {
            return (
                CarryTier::NativeCollateral,
                Some(SpotLegInfo {
                    spot_symbol: "wHYPE".to_string(),
                    mint: collateral_mint.unwrap_or("98sMhvDwXj1RQi5c5Mndm3vPe9cBqPrbLaufMXFNMh5g").to_string(),
                    is_native_collateral: true,
                    collateral_discount_bps: collateral_discount_bps.or(Some(3500)),
                }),
            );
        }
        _ => {}
    }

    // 2. Tokenized Solana SPL Equities / ETFs (xStocks / Backed Finance on Jupiter)
    //    Users buy these SPLs via Jupiter and short the matching Phoenix perp using USDC/SOL collateral.
    let tokenized_xstock = match symbol {
        "AAPL" => Some(("AAPLx", "XsbEhLAtcf6HdfpFZ5xEMdqW8nfAvcsP5bdudRLJzJp")),
        "AMZN" => Some(("AMZNx", "Xs3eBt7uRfJX8QUs4suhyU8p2M6DoUDrJyWBa8LLZsg")),
        "COIN" => Some(("COINx", "Xs7ZdzSHLU9ftNJsii5fCeJhoRWSC32SQGzGQtePxNu")),
        "GOOGL" => Some(("GOOGLx", "XsCPL9dNWBMvFtTmwcCA5v3xWPSMEBCszbQdiLLq6aN")),
        "HOOD" => Some(("HOODx", "XsvNBAYkrDRNhA7wPHQfX3ZUXZyZLdnCQDfHZ56bzpg")),
        "META" => Some(("METAx", "Xsa62P5mvPszXL1krVUnU5ar38bBSVcWAB6fmPCo5Zu")),
        "MSFT" => Some(("MSFTx", "XspzcW1PRtgf6Wj92HCiZdjzKCyFekVD8P5Ueh3dRMX")),
        "MSTR" => Some(("MSTRx", "XsP7xzNPvEHS1m6qfanPUGjNmdnmsLKEoNAnHjdxxyZ")),
        "NVDA" => Some(("NVDAx", "Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh")),
        "PLTR" => Some(("PLTRx", "XsoBhf2ufR8fTyNSjqfU71DYGaE6Z3SUGAidpzriAA4")),
        "QQQ" => Some(("QQQx", "Xs8S1uUs1zvS2p7iwtsG3b6fkhpvmwz4GYU3gWAmWHZ")),
        "SPY" => Some(("SPYx", "XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W")),
        "TSLA" => Some(("TSLAx", "XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB")),
        "LLY" => Some(("LLYx", "Xsnuv4omNoHozR6EEW5mXkw8Nrny5rB3jVfLqi6gKMH")),
        "NFLX" => Some(("NFLXx", "XsEH7wWfJJu2ZT3UCFeVfALnVA6CP5ur7Ee11KmzVpL")),
        "AVGO" => Some(("AVGOx", "XsgSaSvNSqLTtFuyWPBhK9196Xb9Bbdyjj4fH3cPJGo")),
        "ORCL" => Some(("ORCLx", "XsjFwUPiLofddX5cWFHW35GCbXcSu1BCUGfxoQAQjeL")),
        "CRM" => Some(("CRMx", "XsczbcQ3zfcgAEt9qHQES8pxKAVG5rujPSHQEXi4kaN")),
        "INTC" => Some(("INTCx", "XshPgPdXFRWB8tP1j82rebb2Q9rPgGX37RuqzohmArM")),
        _ => None,
    };

    if let Some((spot_sym, mint)) = tokenized_xstock {
        return (
            CarryTier::TokenizedSpot,
            Some(SpotLegInfo {
                spot_symbol: spot_sym.to_string(),
                mint: mint.to_string(),
                is_native_collateral: false,
                collateral_discount_bps: None,
            }),
        );
    }

    // 3. Major Solana native SPL crypto tokens
    let crypto_spot = match symbol {
        "JUP" => Some(("JUP", "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN")),
        "JTO" => Some(("JTO", "jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL")),
        "RAY" => Some(("RAY", "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R")),
        "ORCA" => Some(("ORCA", "orcaEKTdK7LKz57vaAyr9QeNsVEPfiu6QeMU1kektZE")),
        "kBONK" => Some(("BONK", "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263")),
        "WLD" => Some(("WLD", "WLD...")) ,
        _ => None,
    };
    if let Some((spot_sym, mint)) = crypto_spot {
        if !mint.ends_with("...") {
            return (
                CarryTier::TokenizedSpot,
                Some(SpotLegInfo {
                    spot_symbol: spot_sym.to_string(),
                    mint: mint.to_string(),
                    is_native_collateral: false,
                    collateral_discount_bps: None,
                }),
            );
        }
    }

    (CarryTier::BasisOnly, None)
}

pub fn classify_market(symbol: &str) -> MarketCategory {
    match symbol {
        "GOLD" | "SILVER" | "COPPER" | "WTIOIL" => MarketCategory::Commodities,
        "EURUSD" | "GBPUSD" | "USDJPY" => MarketCategory::Fx,
        "QQQ" | "SPY" | "TLT" | "SOXL" => MarketCategory::Etfs,
        "ANT" | "ANTHROPIC" | "SPCX" => MarketCategory::PreIpo,
        "AAPL" | "AMAT" | "AMD" | "AMZN" | "ARM" | "ASML" | "AVGO" | "BABA" | "CBRS"
        | "COIN" | "CRCL" | "CRDO" | "CRM" | "CRWD" | "CRWV" | "CSCO" | "DELL" | "GOOGL"
        | "HOOD" | "IBM" | "INTC" | "IREN" | "KLAC" | "LLY" | "META" | "MRNA" | "MRVL"
        | "MSFT" | "MSTR" | "MU" | "NBIS" | "NET" | "NFLX" | "NVDA" | "OPEN" | "ORCL"
        | "PANW" | "PLTR" | "QCOM" | "SKHY" | "SNDK" | "SNOW" | "TSLA" | "TSM" | "TXN" => {
            MarketCategory::Equities
        }
        _ => MarketCategory::Crypto,
    }
}

/// Compute net carry APR for a 30-day hold given annualized funding APR (%) and round-trip fee bps.
pub fn compute_net_carry_apr(annualized_funding_pct: f64, maker_only: bool, taker_fee_bps: f64, maker_fee_bps: f64) -> f64 {
    let one_way_bps = if maker_only { maker_fee_bps } else { taker_fee_bps };
    // Round-trip perp fee (entry + exit) amortized over 30 days -> annualized %
    let round_trip_pct = (one_way_bps * 2.0) / 100.0;
    let annualized_fee_drag = round_trip_pct * (365.0 / 30.0);
    annualized_funding_pct - annualized_fee_drag
}

