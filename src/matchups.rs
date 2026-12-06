use serde::{Deserialize, Serialize};
use std::collections::HashMap;

use crate::phoenix::MarketSummary;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MatchupCategory {
    Frontier,
    Crypto,
    AiTech,
    WallStVsCrypto,
    Commodities,
    Memes,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MatchupFighter {
    pub symbol: String,
    pub name: String,
    pub logo_uri: Option<String>,
    pub display_color: Option<String>,
    pub mark_price: f64,
    pub change_24h_pct: f64,
    pub annualized_funding_pct: f64,
    pub day_volume_usd: f64,
    pub max_leverage: f64,
    pub isolated_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MatchupCard {
    pub id: String,
    pub title: String,
    pub subtitle: String,
    pub category: MatchupCategory,
    pub featured: bool,
    pub cross_margin_ready: bool,
    pub max_pair_leverage: f64,
    pub left: MatchupFighter,
    pub right: MatchupFighter,
    /// Left 24h % minus Right 24h % (positive means Left is winning the 24h sprint)
    pub spread_24h_pct: f64,
    /// Net annualized funding (%) if you Back Left (Long Left + Short Right): funding(Right) - funding(Left)
    pub funding_edge_left_apr: f64,
    /// Net annualized funding (%) if you Back Right (Long Right + Short Left): funding(Left) - funding(Right)
    pub funding_edge_right_apr: f64,
    pub combined_volume_usd: f64,
}

struct CuratedSeed {
    left: &'static str,
    right: &'static str,
    title: &'static str,
    subtitle: &'static str,
    category: MatchupCategory,
    featured: bool,
}

const CURATED_SEEDS: &[CuratedSeed] = &[
    CuratedSeed {
        left: "SPCX",
        right: "ANT",
        title: "Frontier Titans",
        subtitle: "SpaceX + xAI versus Anthropic — who owns the frontier?",
        category: MatchupCategory::Frontier,
        featured: true,
    },
    CuratedSeed {
        left: "SOL",
        right: "ETH",
        title: "L1 Crown",
        subtitle: "Solana speed vs. Ethereum incumbency",
        category: MatchupCategory::Crypto,
        featured: true,
    },
    CuratedSeed {
        left: "NVDA",
        right: "TSLA",
        title: "Silicon vs. Autonomy",
        subtitle: "AI compute monopoly against robotaxi & robotics hype",
        category: MatchupCategory::AiTech,
        featured: true,
    },
    CuratedSeed {
        left: "BTC",
        right: "GOLD",
        title: "Digital Gold vs. Real Gold",
        subtitle: "Bitcoin versus physical XAU — the ultimate store-of-value showdown",
        category: MatchupCategory::Commodities,
        featured: false,
    },
    CuratedSeed {
        left: "GOLD",
        right: "SILVER",
        title: "Precious Metals Duel",
        subtitle: "Safe-haven gold versus high-beta industrial silver",
        category: MatchupCategory::Commodities,
        featured: false,
    },
    CuratedSeed {
        left: "BTC",
        right: "SPY",
        title: "Hard Money vs. Wall St",
        subtitle: "Bitcoin against the S&P 500 — pure macro regime call",
        category: MatchupCategory::WallStVsCrypto,
        featured: false,
    },
    CuratedSeed {
        left: "SOL",
        right: "HYPE",
        title: "On-Chain Turf War",
        subtitle: "Solana ecosystem vs. Hyperliquid perp dominance",
        category: MatchupCategory::Crypto,
        featured: false,
    },
    CuratedSeed {
        left: "COIN",
        right: "HOOD",
        title: "Retail Gatekeepers",
        subtitle: "Coinbase crypto-native flow vs. Robinhood consumer reach",
        category: MatchupCategory::WallStVsCrypto,
        featured: false,
    },
    CuratedSeed {
        left: "NVDA",
        right: "AMD",
        title: "The GPU Civil War",
        subtitle: "CUDA moat vs. challenger datacenter silicon",
        category: MatchupCategory::AiTech,
        featured: false,
    },
    CuratedSeed {
        left: "BTC",
        right: "MSTR",
        title: "Spot vs. Levered Proxy",
        subtitle: "Pure Bitcoin against Strategy's treasury beta",
        category: MatchupCategory::WallStVsCrypto,
        featured: false,
    },
    CuratedSeed {
        left: "AAPL",
        right: "MSFT",
        title: "Trillion-Dollar Duel",
        subtitle: "Consumer hardware ecosystem vs. enterprise AI cloud",
        category: MatchupCategory::AiTech,
        featured: false,
    },
    CuratedSeed {
        left: "PLTR",
        right: "SNOW",
        title: "Enterprise AI Stack",
        subtitle: "Defense & AIP velocity vs. cloud data gravity",
        category: MatchupCategory::AiTech,
        featured: false,
    },
    CuratedSeed {
        left: "META",
        right: "GOOGL",
        title: "Attention & AI Ads",
        subtitle: "Social graph monetization vs. search & Gemini",
        category: MatchupCategory::AiTech,
        featured: false,
    },
    CuratedSeed {
        left: "kBONK",
        right: "kPEPE",
        title: "Meme Heavyweight",
        subtitle: "Solana's flagship dog vs. Ethereum's culture frog",
        category: MatchupCategory::Memes,
        featured: false,
    },
];

fn to_fighter(m: &MarketSummary) -> MatchupFighter {
    MatchupFighter {
        symbol: m.symbol.clone(),
        name: m.name.clone().unwrap_or_else(|| m.symbol.clone()),
        logo_uri: m.logo_uri.clone(),
        display_color: m.display_color.clone(),
        mark_price: m.mark_price,
        change_24h_pct: m.change_24h_pct,
        annualized_funding_pct: m.annualized_funding_pct,
        day_volume_usd: m.day_volume_usd,
        max_leverage: m.max_leverage,
        isolated_only: m.isolated_only,
    }
}

/// True Phoenix gross-initial-margin max leverage for an equal-weighted dollar-neutral
/// Long basket vs Short basket. Phoenix sums `initial_margin` across EVERY open leg
/// (no cross-asset correlation discount), so total IM = stake * lev * (avg(1/M_L) + avg(1/M_S)).
/// Leaving 5% headroom for taker fees & slippage yields floor(0.95 / (avg_im_L + avg_im_S)).
pub fn compute_pair_max_leverage(long_levs: &[f64], short_levs: &[f64]) -> f64 {
    if long_levs.is_empty() || short_levs.is_empty() {
        return 1.0;
    }
    let avg_im_l =
        long_levs.iter().map(|&l| 1.0 / l.max(1.0)).sum::<f64>() / long_levs.len() as f64;
    let avg_im_r =
        short_levs.iter().map(|&l| 1.0 / l.max(1.0)).sum::<f64>() / short_levs.len() as f64;
    let total_im_rate = avg_im_l + avg_im_r;
    if !(total_im_rate > 0.0) || !total_im_rate.is_finite() {
        return 1.0;
    }
    (0.95 / total_im_rate).floor().max(1.0)
}

pub fn build_matchup_card(
    left: &MarketSummary,
    right: &MarketSummary,
    title: impl Into<String>,
    subtitle: impl Into<String>,
    category: MatchupCategory,
    featured: bool,
) -> MatchupCard {
    let spread_24h_pct = left.change_24h_pct - right.change_24h_pct;
    // Long Left + Short Right earns Right's funding minus Left's funding
    let funding_edge_left_apr = right.annualized_funding_pct - left.annualized_funding_pct;
    let funding_edge_right_apr = left.annualized_funding_pct - right.annualized_funding_pct;
    let max_pair_leverage = compute_pair_max_leverage(&[left.max_leverage], &[right.max_leverage]);
    let cross_margin_ready = !left.isolated_only && !right.isolated_only;

    MatchupCard {
        id: format!("{}-vs-{}", left.symbol, right.symbol),
        title: title.into(),
        subtitle: subtitle.into(),
        category,
        featured,
        cross_margin_ready,
        max_pair_leverage,
        left: to_fighter(left),
        right: to_fighter(right),
        spread_24h_pct,
        funding_edge_left_apr,
        funding_edge_right_apr,
        combined_volume_usd: left.day_volume_usd + right.day_volume_usd,
    }
}

pub fn build_curated_matchups(markets: &[MarketSummary]) -> Vec<MatchupCard> {
    let by_sym: HashMap<&str, &MarketSummary> =
        markets.iter().map(|m| (m.symbol.as_str(), m)).collect();

    let mut out = Vec::new();
    for seed in CURATED_SEEDS {
        if let (Some(l), Some(r)) = (by_sym.get(seed.left), by_sym.get(seed.right)) {
            if l.mark_price > 0.0 && r.mark_price > 0.0 {
                out.push(build_matchup_card(
                    l,
                    r,
                    seed.title,
                    seed.subtitle,
                    seed.category,
                    seed.featured,
                ));
            }
        }
    }
    out
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SquadSide {
    pub name: String,
    pub assets: Vec<MatchupFighter>,
    pub avg_change_24h_pct: f64,
    pub avg_funding_apr: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SquadCard {
    pub id: String,
    pub title: String,
    pub subtitle: String,
    pub badge: String,
    pub cross_margin_ready: bool,
    pub max_pair_leverage: f64,
    pub left: SquadSide,
    pub right: SquadSide,
    pub spread_24h_pct: f64,
    pub funding_edge_left_apr: f64,
    pub funding_edge_right_apr: f64,
}

struct SquadSeed {
    id: &'static str,
    title: &'static str,
    subtitle: &'static str,
    badge: &'static str,
    left_name: &'static str,
    left_syms: &'static [&'static str],
    right_name: &'static str,
    right_syms: &'static [&'static str],
}

const SQUAD_SEEDS: &[SquadSeed] = &[
    SquadSeed {
        id: "squad-sol-vs-market",
        title: "Solana vs. The Market",
        subtitle: "Pure Solana alpha — hedged 50/50 against BTC + ETH in one Phoenix basket.",
        badge: "1v2 ALPHA",
        left_name: "Solana",
        left_syms: &["SOL"],
        right_name: "The Market",
        right_syms: &["BTC", "ETH"],
    },
    SquadSeed {
        id: "squad-ai-vs-bigtech",
        title: "AI Silicon vs. Big Tech",
        subtitle: "GPU chipmakers (NVDA + AMD) versus legacy mega-cap tech (AAPL + MSFT).",
        badge: "2v2 SECTOR WAR",
        left_name: "AI Silicon",
        left_syms: &["NVDA", "AMD"],
        right_name: "Big Tech",
        right_syms: &["AAPL", "MSFT"],
    },
    SquadSeed {
        id: "squad-crypto-vs-wallst",
        title: "Crypto Core vs. Wall Street",
        subtitle: "24/7 digital majors (BTC + SOL) against the S&P 500 + Nasdaq 100.",
        badge: "2v2 MACRO",
        left_name: "Crypto Core",
        left_syms: &["BTC", "SOL"],
        right_name: "Wall Street",
        right_syms: &["SPY", "QQQ"],
    },
    SquadSeed {
        id: "squad-memes-vs-majors",
        title: "Meme Squad vs. Majors",
        subtitle: "Risk-on memes (kBONK + kPEPE) pitted against blue-chip majors (BTC + ETH).",
        badge: "2v2 RISK-ON",
        left_name: "Meme Squad",
        left_syms: &["kBONK", "kPEPE"],
        right_name: "Majors",
        right_syms: &["BTC", "ETH"],
    },
];

pub fn build_curated_squads(markets: &[MarketSummary]) -> Vec<SquadCard> {
    let by_sym: HashMap<&str, &MarketSummary> =
        markets.iter().map(|m| (m.symbol.as_str(), m)).collect();

    let mut out = Vec::new();
    for seed in SQUAD_SEEDS {
        let mut left_assets = Vec::new();
        let mut right_assets = Vec::new();
        let mut ok = true;

        for &sym in seed.left_syms {
            match by_sym.get(sym) {
                Some(m) if m.mark_price > 0.0 => left_assets.push(to_fighter(m)),
                _ => {
                    ok = false;
                    break;
                }
            }
        }
        if !ok {
            continue;
        }
        for &sym in seed.right_syms {
            match by_sym.get(sym) {
                Some(m) if m.mark_price > 0.0 => right_assets.push(to_fighter(m)),
                _ => {
                    ok = false;
                    break;
                }
            }
        }
        if !ok || left_assets.is_empty() || right_assets.is_empty() {
            continue;
        }

        let avg_l_chg =
            left_assets.iter().map(|a| a.change_24h_pct).sum::<f64>() / left_assets.len() as f64;
        let avg_r_chg =
            right_assets.iter().map(|a| a.change_24h_pct).sum::<f64>() / right_assets.len() as f64;
        let avg_l_fund = left_assets
            .iter()
            .map(|a| a.annualized_funding_pct)
            .sum::<f64>()
            / left_assets.len() as f64;
        let avg_r_fund = right_assets
            .iter()
            .map(|a| a.annualized_funding_pct)
            .sum::<f64>()
            / right_assets.len() as f64;

        let left_levs: Vec<f64> = left_assets.iter().map(|a| a.max_leverage).collect();
        let right_levs: Vec<f64> = right_assets.iter().map(|a| a.max_leverage).collect();
        let max_pair_leverage = compute_pair_max_leverage(&left_levs, &right_levs);
        let cross_margin_ready = left_assets
            .iter()
            .chain(right_assets.iter())
            .all(|a| !a.isolated_only);

        out.push(SquadCard {
            id: seed.id.to_string(),
            title: seed.title.to_string(),
            subtitle: seed.subtitle.to_string(),
            badge: seed.badge.to_string(),
            cross_margin_ready,
            max_pair_leverage,
            left: SquadSide {
                name: seed.left_name.to_string(),
                assets: left_assets,
                avg_change_24h_pct: avg_l_chg,
                avg_funding_apr: avg_l_fund,
            },
            right: SquadSide {
                name: seed.right_name.to_string(),
                assets: right_assets,
                avg_change_24h_pct: avg_r_chg,
                avg_funding_apr: avg_r_fund,
            },
            spread_24h_pct: avg_l_chg - avg_r_chg,
            funding_edge_left_apr: avg_r_fund - avg_l_fund,
            funding_edge_right_apr: avg_l_fund - avg_r_fund,
        });
    }
    out
}

