use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Result};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use tokio::sync::{broadcast, Mutex, RwLock};
use tracing::{info, warn};

use phoenix_rise::core::PhoenixMetadata;

use crate::carry::{
    classify_market, compute_net_carry_apr, resolve_spot_leg, CarryTier, MarketCategory,
    SpotLegInfo,
};

pub fn is_valid_symbol(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 24
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

struct RefreshingGuard(Arc<AtomicBool>);
impl Drop for RefreshingGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

pub const PHOENIX_API_BASE: &str = "https://perp-api.phoenix.trade";
pub const PHOENIX_WS_URL: &str = "wss://perp-api.phoenix.trade/v1/ws";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CollateralAssetView {
    pub symbol: String,
    pub decimals: u8,
    pub mint: Option<String>,
    pub is_active: bool,
    pub margin_discount_bps: Option<u32>,
    pub max_per_trader_balance: Option<String>,
    pub max_global_balance: Option<String>,
    pub curr_global_balance: Option<String>,
    pub logo_uri: Option<String>,
    pub display_color: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MarketSummary {
    pub symbol: String,
    pub name: Option<String>,
    pub logo_uri: Option<String>,
    pub display_color: Option<String>,
    pub category: MarketCategory,
    pub carry_tier: CarryTier,
    pub spot_leg: Option<SpotLegInfo>,
    pub isolated_only: bool,
    pub max_leverage: f64,
    pub maker_fee_bps: f64,
    pub taker_fee_bps: f64,
    pub mark_price: f64,
    pub oracle_price: f64,
    pub basis_pct: f64,
    pub prev_day_mark_price: f64,
    pub change_24h_pct: f64,
    pub open_interest: f64,
    pub day_volume_usd: f64,
    pub current_funding_rate: f64,
    pub eight_hour_funding_rate: f64,
    pub annualized_funding_pct: f64,
    pub net_carry_apr_maker: f64,
    pub net_carry_apr_taker: f64,
    pub is_market_open: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrderbookView {
    pub symbol: String,
    pub slot: Option<serde_json::Value>,
    pub mid: Option<f64>,
    pub bids: Vec<[f64; 2]>,
    pub asks: Vec<[f64; 2]>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MatchupHistoryPoint {
    pub ts: i64,
    pub left_price: f64,
    pub right_price: f64,
    pub left_pct: f64,
    pub right_pct: f64,
    pub spread_pct: f64,
    pub ratio: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MatchupHistoryResponse {
    pub left: String,
    pub right: String,
    pub timeframe: String,
    pub current_spread_pct: f64,
    pub points: Vec<MatchupHistoryPoint>,
}

#[derive(Debug, Clone)]
pub struct HourlyPricePoint {
    pub ts: i64,
    pub mark_price: f64,
    pub hourly_funding_pct: f64,
}

#[derive(Debug, Clone)]
pub struct AppState {
    pub http: Client,
    pub cache: Arc<RwLock<MarketCache>>,
    pub refresh_lock: Arc<Mutex<()>>,
    pub refreshing: Arc<AtomicBool>,
    pub price_tx: broadcast::Sender<String>,
}

#[derive(Default)]
pub struct MarketCache {
    pub markets: Vec<MarketSummary>,
    pub collateral: Vec<CollateralAssetView>,
    pub hourly_series: HashMap<String, Vec<HourlyPricePoint>>,
    pub live_mids: HashMap<String, f64>,
    pub metadata: Option<Arc<PhoenixMetadata>>,
    pub last_updated: Option<Instant>,
}

impl std::fmt::Debug for MarketCache {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("MarketCache")
            .field("markets_len", &self.markets.len())
            .field("collateral_len", &self.collateral.len())
            .field("live_mids_len", &self.live_mids.len())
            .field("has_metadata", &self.metadata.is_some())
            .field("last_updated", &self.last_updated)
            .finish()
    }
}

impl AppState {
    pub fn new() -> Self {
        let (price_tx, _) = broadcast::channel(64);
        Self {
            http: Client::builder()
                .timeout(Duration::from_secs(15))
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("reqwest client"),
            cache: Arc::new(RwLock::new(MarketCache::default())),
            refresh_lock: Arc::new(Mutex::new(())),
            refreshing: Arc::new(AtomicBool::new(false)),
            price_tx,
        }
    }

    pub async fn get_metadata_cached(&self) -> Result<Arc<PhoenixMetadata>> {
        {
            let guard = self.cache.read().await;
            if let Some(ref meta) = guard.metadata {
                return Ok(meta.clone());
            }
        }
        let _ = self.get_markets_cached().await?;
        let guard = self.cache.read().await;
        if let Some(ref meta) = guard.metadata {
            return Ok(meta.clone());
        }
        drop(guard);
        let phoenix_http = phoenix_rise::api::PhoenixHttpClient::new(PHOENIX_API_BASE)?;
        let exchange = phoenix_http.exchange().get_exchange().await?.into();
        let meta = Arc::new(PhoenixMetadata::new(exchange));
        let mut guard = self.cache.write().await;
        guard.metadata = Some(meta.clone());
        Ok(meta)
    }

    pub async fn current_mids_snapshot(&self) -> HashMap<String, f64> {
        let guard = self.cache.read().await;
        let mut out: HashMap<String, f64> = guard
            .markets
            .iter()
            .filter(|m| m.mark_price.is_finite() && m.mark_price > 0.0)
            .map(|m| (m.symbol.clone(), m.mark_price))
            .collect();
        for (k, &v) in &guard.live_mids {
            if v.is_finite() && v > 0.0 {
                out.insert(k.clone(), v);
            }
        }
        out
    }

    /// Background upstream Phoenix WebSocket (`allMids`) fan-out broadcaster with auto-reconnect.
    pub fn spawn_price_stream(&self) {
        let state = self.clone();
        tokio::spawn(async move {
            loop {
                match phoenix_rise::api::PhoenixWSClient::new(PHOENIX_WS_URL) {
                    Ok(client) => match client.subscribe_to_all_mids() {
                        Ok((mut rx, _handle)) => {
                            info!("Connected upstream Phoenix allMids WebSocket");
                            let mut last_prices: HashMap<String, f64> = HashMap::new();
                            let mut pending_delta: HashMap<String, f64> = HashMap::new();
                            let mut last_slot: u64 = 0;
                            let mut flush_tick = tokio::time::interval(Duration::from_millis(320));
                            flush_tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

                            loop {
                                tokio::select! {
                                    maybe_msg = rx.recv() => {
                                        let Some(msg) = maybe_msg else {
                                            warn!("Phoenix allMids WS closed; reconnecting...");
                                            break;
                                        };
                                        last_slot = msg.slot;
                                        for (sym, price) in msg.mids {
                                            if !price.is_finite() || price <= 0.0 {
                                                continue;
                                            }
                                            let changed = match last_prices.get(&sym) {
                                                Some(&prev) => (price - prev).abs() > prev * 1e-7,
                                                None => true,
                                            };
                                            if changed {
                                                last_prices.insert(sym.clone(), price);
                                                pending_delta.insert(sym, price);
                                            }
                                        }
                                    }
                                    _ = flush_tick.tick() => {
                                        if pending_delta.is_empty() {
                                            continue;
                                        }
                                        // Update in-memory market cache + live_mids so REST & WS stay synced
                                        {
                                            let mut guard = state.cache.write().await;
                                            for (sym, &p) in &pending_delta {
                                                guard.live_mids.insert(sym.clone(), p);
                                            }
                                            for m in &mut guard.markets {
                                                if let Some(&p) = pending_delta.get(&m.symbol) {
                                                    m.mark_price = p;
                                                    if m.prev_day_mark_price > 0.0 {
                                                        m.change_24h_pct = ((p - m.prev_day_mark_price) / m.prev_day_mark_price) * 100.0;
                                                    }
                                                }
                                            }
                                        }
                                        let payload = serde_json::json!({
                                            "type": "mids",
                                            "slot": last_slot,
                                            "mids": pending_delta,
                                        })
                                        .to_string();
                                        let _ = state.price_tx.send(payload);
                                        pending_delta.clear();
                                    }
                                }
                            }
                        }
                        Err(e) => {
                            warn!("Failed subscribing to Phoenix allMids: {}", e);
                        }
                    },
                    Err(e) => {
                        warn!("Failed connecting Phoenix WS: {}", e);
                    }
                }
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
        });
    }

    /// Stale-while-revalidate cache powered by just 2 batch Phoenix endpoints (zero rate-limit risk).
    pub async fn get_markets_cached(&self) -> Result<(Vec<MarketSummary>, Vec<CollateralAssetView>)> {
        {
            let guard = self.cache.read().await;
            if let Some(ts) = guard.last_updated {
                if !guard.markets.is_empty() {
                    if ts.elapsed() >= Duration::from_secs(30)
                        && !self.refreshing.swap(true, Ordering::SeqCst)
                    {
                        let state = self.clone();
                        tokio::spawn(async move {
                            let _reset_guard = RefreshingGuard(state.refreshing.clone());
                            let _ = state.refresh_markets().await;
                        });
                    }
                    return Ok((guard.markets.clone(), guard.collateral.clone()));
                }
            }
        }
        self.refresh_markets().await
    }

    pub async fn refresh_markets(&self) -> Result<(Vec<MarketSummary>, Vec<CollateralAssetView>)> {
        let _guard_lock = self.refresh_lock.lock().await;

        // Double-check after acquiring lock in case another caller just refreshed
        {
            let guard = self.cache.read().await;
            if let Some(ts) = guard.last_updated {
                if ts.elapsed() < Duration::from_secs(10) && !guard.markets.is_empty() {
                    return Ok((guard.markets.clone(), guard.collateral.clone()));
                }
            }
        }

        let phoenix_http = phoenix_rise::api::PhoenixHttpClient::new(PHOENIX_API_BASE)?;
        let exchange_client = phoenix_http.exchange();

        // Fetch exchange metadata, 168h funding/mark overview for ALL 115 markets, and collateral in 3 total requests!
        let (exchange, overview_res, coll_res) = tokio::join!(
            exchange_client.get_exchange(),
            self.fetch_funding_overview_series(),
            self.fetch_collateral(),
        );

        let exchange = exchange?;
        let (prev_hourly, prev_collateral, prev_live_mids) = {
            let guard = self.cache.read().await;
            (
                guard.hourly_series.clone(),
                guard.collateral.clone(),
                guard.live_mids.clone(),
            )
        };
        let hourly_series = match overview_res {
            Ok(map) if !map.is_empty() => map,
            _ => prev_hourly,
        };
        let collateral = match coll_res {
            Ok(vec) if !vec.is_empty() => vec,
            _ => prev_collateral,
        };
        let metadata = Arc::new(PhoenixMetadata::new(exchange.clone().into()));

        let mut coll_by_symbol: HashMap<String, CollateralAssetView> = HashMap::new();
        for c in &collateral {
            coll_by_symbol.insert(c.symbol.clone(), c.clone());
        }

        // Featured ordering weight so flagship assets appear at the top of the Custom Matchup Builder
        let featured_order = [
            "SOL", "BTC", "ETH", "NVDA", "TSLA", "SPCX", "ANT", "SPY", "QQQ", "HYPE",
            "COIN", "HOOD", "AMD", "MSTR", "AAPL", "MSFT", "PLTR", "SNOW", "META", "GOOGL",
            "AMZN", "AVGO", "NFLX", "kBONK", "kPEPE", "SUI", "DOGE", "XRP", "BNB", "JUP",
            "ORCL", "TSM", "ARM", "MU", "CRCL", "LINK", "AAVE", "EURUSD", "USDJPY",
        ];

        let mut summaries = Vec::with_capacity(exchange.markets.len());
        for m in &exchange.markets {
            let sym = m.symbol.clone();
            let category = classify_market(&sym);

            let coll_match = match sym.as_str() {
                "SOL" => coll_by_symbol.get("SOL"),
                "BTC" => coll_by_symbol.get("cbBTC"),
                "ETH" => coll_by_symbol.get("wETH"),
                "HYPE" => coll_by_symbol.get("wHYPE"),
                _ => None,
            };
            let (carry_tier, spot_leg) = resolve_spot_leg(
                &sym,
                coll_match.and_then(|c| c.margin_discount_bps),
                coll_match.and_then(|c| c.mint.as_deref()),
            );

            let max_leverage = m
                .leverage_tiers
                .iter()
                .map(|t| t.max_leverage)
                .fold(0.0_f64, f64::max);

            let maker_fee_bps = m.maker_fee * 10_000.0;
            let taker_fee_bps = m.taker_fee * 10_000.0;

            let series = hourly_series.get(&sym);
            let hourly_mark = series
                .and_then(|pts| pts.last().map(|p| p.mark_price))
                .unwrap_or(0.0);
            // Prefer fresh live WebSocket mid price so 30s background refreshes never snap prices backward
            let mark_price = prev_live_mids
                .get(&sym)
                .copied()
                .filter(|p| p.is_finite() && *p > 0.0)
                .unwrap_or(hourly_mark);

            // Derive exact 24h ago mark price from the 168h hourly series
            let prev_day_mark_price = series
                .and_then(|pts| {
                    if pts.len() >= 25 {
                        Some(pts[pts.len() - 25].mark_price)
                    } else {
                        pts.first().map(|p| p.mark_price)
                    }
                })
                .unwrap_or(mark_price);

            let change_24h_pct = if prev_day_mark_price > 0.0 {
                ((mark_price - prev_day_mark_price) / prev_day_mark_price) * 100.0
            } else {
                0.0
            };

            let current_funding_rate = series
                .and_then(|pts| pts.last().map(|p| p.hourly_funding_pct))
                .unwrap_or(0.0);
            let eight_hour_funding_rate = current_funding_rate * 8.0;

            // Use 24h average hourly funding for honest, non-spiky annualized APR
            let annualized_funding_pct = series
                .map(|pts| {
                    let window = &pts[pts.len().saturating_sub(24)..];
                    if window.is_empty() {
                        0.0
                    } else {
                        let avg_hr: f64 =
                            window.iter().map(|p| p.hourly_funding_pct).sum::<f64>()
                                / window.len() as f64;
                        avg_hr * 24.0 * 365.0
                    }
                })
                .unwrap_or(current_funding_rate * 24.0 * 365.0);

            let net_carry_apr_maker =
                compute_net_carry_apr(annualized_funding_pct, true, taker_fee_bps, maker_fee_bps);
            let net_carry_apr_taker =
                compute_net_carry_apr(annualized_funding_pct, false, taker_fee_bps, maker_fee_bps);

            let name = m.metadata.as_ref().and_then(|md| md.name.clone());
            let logo_uri = m.metadata.as_ref().and_then(|md| md.logo_uri.clone());
            let display_color = m.metadata.as_ref().and_then(|md| md.display_color.clone());

            summaries.push(MarketSummary {
                symbol: sym,
                name,
                logo_uri,
                display_color,
                category,
                carry_tier,
                spot_leg,
                isolated_only: m.isolated_only,
                max_leverage,
                maker_fee_bps,
                taker_fee_bps,
                mark_price,
                oracle_price: mark_price,
                basis_pct: 0.0,
                prev_day_mark_price,
                change_24h_pct,
                open_interest: 0.0,
                day_volume_usd: 0.0,
                current_funding_rate,
                eight_hour_funding_rate,
                annualized_funding_pct,
                net_carry_apr_maker,
                net_carry_apr_taker,
                is_market_open: None,
            });
        }

        // Sort flagship assets first, then alphabetical
        summaries.sort_by(|a, b| {
            let pa = featured_order
                .iter()
                .position(|&s| s == a.symbol)
                .unwrap_or(featured_order.len());
            let pb = featured_order
                .iter()
                .position(|&s| s == b.symbol)
                .unwrap_or(featured_order.len());
            pa.cmp(&pb).then_with(|| a.symbol.cmp(&b.symbol))
        });

        {
            let mut guard = self.cache.write().await;
            // Re-apply any WS ticks that arrived while refresh_markets was in flight
            for m in &mut summaries {
                if let Some(&p) = guard.live_mids.get(&m.symbol) {
                    if p.is_finite() && p > 0.0 {
                        m.mark_price = p;
                        if m.prev_day_mark_price > 0.0 {
                            m.change_24h_pct = ((p - m.prev_day_mark_price) / m.prev_day_mark_price) * 100.0;
                        }
                    }
                }
            }
            guard.markets = summaries.clone();
            guard.collateral = collateral.clone();
            guard.metadata = Some(metadata);
            if !hourly_series.is_empty() {
                guard.hourly_series = hourly_series;
            }
            guard.last_updated = Some(Instant::now());
        }

        Ok((summaries, collateral))
    }

    /// Instant zero-network-call historical spread curve served from the 168h Phoenix overview series!
    pub async fn fetch_matchup_history(
        &self,
        left: &str,
        right: &str,
        timeframe: &str,
        limit: usize,
    ) -> Result<MatchupHistoryResponse> {
        let _ = self.get_markets_cached().await?;

        let (left_pts, right_pts) = {
            let guard = self.cache.read().await;
            (
                guard.hourly_series.get(left).cloned(),
                guard.hourly_series.get(right).cloned(),
            )
        };

        let (Some(lp_vec), Some(rp_vec)) = (left_pts, right_pts) else {
            return Err(anyhow!("No cached history for {} vs {}", left, right));
        };

        let right_by_ts: HashMap<i64, f64> = rp_vec
            .into_iter()
            .filter(|p| p.mark_price > 0.0)
            .map(|p| (p.ts, p.mark_price))
            .collect();

        let mut aligned: Vec<(i64, f64, f64)> = lp_vec
            .into_iter()
            .filter_map(|p| {
                let rp = *right_by_ts.get(&p.ts)?;
                if p.mark_price > 0.0 && rp > 0.0 {
                    Some((p.ts, p.mark_price, rp))
                } else {
                    None
                }
            })
            .collect();

        aligned.sort_by_key(|(t, _, _)| *t);

        let want_hours = if timeframe == "4h" || timeframe == "7d" {
            168
        } else {
            limit.clamp(6, 168)
        };
        if aligned.len() > want_hours {
            aligned = aligned.split_off(aligned.len() - want_hours);
        }

        // Subsample gently for 7D so SVG stays crisp (~42 points)
        if timeframe == "4h" && aligned.len() > 48 {
            let step = (aligned.len() / 42).max(1);
            let last = *aligned.last().unwrap();
            let mut sampled: Vec<_> = aligned.into_iter().step_by(step).collect();
            if sampled.last().map(|x| x.0) != Some(last.0) {
                sampled.push(last);
            }
            aligned = sampled;
        }

        if aligned.is_empty() {
            return Err(anyhow!("No overlapping timestamps for {} vs {}", left, right));
        }

        let (_, base_l, base_r) = aligned[0];
        let points: Vec<MatchupHistoryPoint> = aligned
            .into_iter()
            .map(|(ts, lp, rp)| {
                let left_pct = ((lp - base_l) / base_l) * 100.0;
                let right_pct = ((rp - base_r) / base_r) * 100.0;
                MatchupHistoryPoint {
                    ts,
                    left_price: lp,
                    right_price: rp,
                    left_pct,
                    right_pct,
                    spread_pct: left_pct - right_pct,
                    ratio: lp / rp,
                }
            })
            .collect();

        let current_spread_pct = points.last().map(|p| p.spread_pct).unwrap_or(0.0);

        Ok(MatchupHistoryResponse {
            left: left.to_string(),
            right: right.to_string(),
            timeframe: timeframe.to_string(),
            current_spread_pct,
            points,
        })
    }

    /// Equal-weighted multi-leg basket spread curve served in ~2ms from cached 168h hourly series.
    pub async fn fetch_squad_history(
        &self,
        left_syms: &[String],
        right_syms: &[String],
        timeframe: &str,
        limit: usize,
    ) -> Result<MatchupHistoryResponse> {
        if left_syms.is_empty() || right_syms.is_empty() || left_syms.len() > 4 || right_syms.len() > 4 {
            return Err(anyhow!("Each squad side must contain 1–4 valid symbols"));
        }
        let _ = self.get_markets_cached().await?;

        let (left_maps, right_maps) = {
            let guard = self.cache.read().await;
            let mut l_maps = Vec::with_capacity(left_syms.len());
            let mut r_maps = Vec::with_capacity(right_syms.len());
            for s in left_syms {
                let pts = guard
                    .hourly_series
                    .get(s)
                    .ok_or_else(|| anyhow!("No cached history for {}", s))?;
                let map: HashMap<i64, f64> = pts
                    .iter()
                    .filter(|p| p.mark_price.is_finite() && p.mark_price > 0.0)
                    .map(|p| (p.ts, p.mark_price))
                    .collect();
                l_maps.push(map);
            }
            for s in right_syms {
                let pts = guard
                    .hourly_series
                    .get(s)
                    .ok_or_else(|| anyhow!("No cached history for {}", s))?;
                let map: HashMap<i64, f64> = pts
                    .iter()
                    .filter(|p| p.mark_price.is_finite() && p.mark_price > 0.0)
                    .map(|p| (p.ts, p.mark_price))
                    .collect();
                r_maps.push(map);
            }
            (l_maps, r_maps)
        };

        let mut common_ts: Vec<i64> = left_maps[0]
            .keys()
            .copied()
            .filter(|ts| {
                left_maps.iter().all(|m| m.contains_key(ts))
                    && right_maps.iter().all(|m| m.contains_key(ts))
            })
            .collect();
        common_ts.sort_unstable();

        let want_hours = if timeframe == "4h" || timeframe == "7d" {
            168
        } else {
            limit.clamp(6, 168)
        };
        if common_ts.len() > want_hours {
            common_ts = common_ts.split_off(common_ts.len() - want_hours);
        }
        if timeframe == "4h" && common_ts.len() > 48 {
            let step = (common_ts.len() / 42).max(1);
            let last = *common_ts.last().unwrap();
            let mut sampled: Vec<i64> = common_ts.into_iter().step_by(step).collect();
            if sampled.last().copied() != Some(last) {
                sampled.push(last);
            }
            common_ts = sampled;
        }
        if common_ts.is_empty() {
            return Err(anyhow!("No overlapping timestamps for squad basket"));
        }

        let t0 = common_ts[0];
        let base_l: Vec<f64> = left_maps.iter().map(|m| m[&t0]).collect();
        let base_r: Vec<f64> = right_maps.iter().map(|m| m[&t0]).collect();

        let points: Vec<MatchupHistoryPoint> = common_ts
            .into_iter()
            .map(|ts| {
                let left_pct = left_maps
                    .iter()
                    .enumerate()
                    .map(|(i, m)| ((m[&ts] - base_l[i]) / base_l[i]) * 100.0)
                    .sum::<f64>()
                    / left_maps.len() as f64;
                let right_pct = right_maps
                    .iter()
                    .enumerate()
                    .map(|(i, m)| ((m[&ts] - base_r[i]) / base_r[i]) * 100.0)
                    .sum::<f64>()
                    / right_maps.len() as f64;
                MatchupHistoryPoint {
                    ts,
                    left_price: 100.0 * (1.0 + left_pct / 100.0),
                    right_price: 100.0 * (1.0 + right_pct / 100.0),
                    left_pct,
                    right_pct,
                    spread_pct: left_pct - right_pct,
                    ratio: (100.0 + left_pct) / (100.0 + right_pct).max(1.0),
                }
            })
            .collect();

        let current_spread_pct = points.last().map(|p| p.spread_pct).unwrap_or(0.0);
        Ok(MatchupHistoryResponse {
            left: left_syms.join("+"),
            right: right_syms.join("+"),
            timeframe: timeframe.to_string(),
            current_spread_pct,
            points,
        })
    }

    pub async fn fetch_collateral(&self) -> Result<Vec<CollateralAssetView>> {
        #[derive(Deserialize)]
        struct Resp {
            assets: Vec<RawAsset>,
        }
        #[derive(Deserialize)]
        struct RawAsset {
            symbol: String,
            decimals: u8,
            spot: Option<RawSpot>,
            metadata: Option<RawMeta>,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct RawSpot {
            mint: Option<String>,
            is_active: Option<bool>,
            min_margin_discount_bps: Option<u32>,
            max_per_trader_balance: Option<String>,
            max_global_balance: Option<String>,
            curr_global_balance: Option<String>,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct RawMeta {
            logo_uri: Option<String>,
            display_color: Option<String>,
        }

        let url = format!("{}/v1/collateral/assets", PHOENIX_API_BASE);
        let raw_resp = self.http.get(&url).send().await?;
        if !raw_resp.status().is_success() {
            return Err(anyhow!("Phoenix collateral API returned HTTP {}", raw_resp.status()));
        }
        let resp: Resp = raw_resp.json().await?;
        Ok(resp
            .assets
            .into_iter()
            .map(|a| CollateralAssetView {
                symbol: a.symbol,
                decimals: a.decimals,
                mint: a.spot.as_ref().and_then(|s| s.mint.clone()),
                is_active: a.spot.as_ref().and_then(|s| s.is_active).unwrap_or(true),
                margin_discount_bps: a.spot.as_ref().and_then(|s| s.min_margin_discount_bps),
                max_per_trader_balance: a.spot.as_ref().and_then(|s| s.max_per_trader_balance.clone()),
                max_global_balance: a.spot.as_ref().and_then(|s| s.max_global_balance.clone()),
                curr_global_balance: a.spot.as_ref().and_then(|s| s.curr_global_balance.clone()),
                logo_uri: a.metadata.as_ref().and_then(|m| m.logo_uri.clone()),
                display_color: a.metadata.as_ref().and_then(|m| m.display_color.clone()),
            })
            .collect())
    }

    async fn fetch_funding_overview_series(&self) -> Result<HashMap<String, Vec<HourlyPricePoint>>> {
        #[derive(Deserialize)]
        struct Resp {
            series: Vec<Series>,
        }
        #[derive(Deserialize)]
        struct Series {
            symbol: String,
            points: Vec<RawPoint>,
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct RawPoint {
            timestamp: Option<i64>,
            mark_price: Option<String>,
            funding_amount_per_unit: Option<String>,
            funding_rate: Option<String>,
        }

        let url = format!("{}/v1/funding/overview", PHOENIX_API_BASE);
        let raw_resp = self.http.get(&url).send().await?;
        if !raw_resp.status().is_success() {
            return Err(anyhow!("Phoenix funding overview returned HTTP {}", raw_resp.status()));
        }
        let resp: Resp = raw_resp.json().await?;
        let mut map = HashMap::with_capacity(resp.series.len());

        for s in resp.series {
            let pts: Vec<HourlyPricePoint> = s
                .points
                .into_iter()
                .filter_map(|p| {
                    let ts = p.timestamp?;
                    let mark: f64 = p.mark_price.as_deref()?.parse().ok()?;
                    if !mark.is_finite() || mark <= 0.0 {
                        return None;
                    }
                    let amt: Option<f64> = p
                        .funding_amount_per_unit
                        .as_deref()
                        .and_then(|v| v.parse::<f64>().ok())
                        .filter(|v| v.is_finite());
                    let rate_pct = match amt {
                        Some(a) => (a / mark) * 100.0,
                        None => p
                            .funding_rate
                            .as_deref()
                            .and_then(|v| v.parse::<f64>().ok())
                            .filter(|v| v.is_finite())
                            .unwrap_or(0.0),
                    };
                    if !rate_pct.is_finite() {
                        return None;
                    }
                    Some(HourlyPricePoint {
                        ts,
                        mark_price: mark,
                        hourly_funding_pct: rate_pct,
                    })
                })
                .collect();
            if !pts.is_empty() {
                map.insert(s.symbol, pts);
            }
        }
        Ok(map)
    }

    pub async fn fetch_orderbook(&self, symbol: &str) -> Result<OrderbookView> {
        if !is_valid_symbol(symbol) {
            return Err(anyhow!("Invalid market symbol"));
        }
        let url = format!("{}/v1/view/orderbook/{}", PHOENIX_API_BASE, symbol);
        let raw_resp = self.http.get(&url).send().await?;
        if !raw_resp.status().is_success() {
            return Err(anyhow!("Phoenix orderbook returned HTTP {}", raw_resp.status()));
        }
        let book: OrderbookView = raw_resp.json().await?;
        Ok(book)
    }

    pub async fn fetch_funding_history(&self, symbol: &str) -> Result<serde_json::Value> {
        if !is_valid_symbol(symbol) {
            return Err(anyhow!("Invalid market symbol"));
        }
        let url = format!("{}/v1/funding/{}/rates", PHOENIX_API_BASE, symbol);
        let raw_resp = self.http.get(&url).send().await?;
        if !raw_resp.status().is_success() {
            return Err(anyhow!("Phoenix funding history returned HTTP {}", raw_resp.status()));
        }
        let val: serde_json::Value = raw_resp.json().await?;
        Ok(val)
    }
}
