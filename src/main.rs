mod carry;
mod matchups;
mod phoenix;
mod tx;

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path, Query, State,
    },
    http::{HeaderValue, Method, StatusCode},
    response::{IntoResponse, Json},
    routing::{get, post},
    Router,
};
use phoenix_rise::api::PhoenixWSClient;
use serde::Deserialize;
use tower_http::cors::{Any, CorsLayer};
use tower_http::services::ServeDir;
use tracing::{error, info};

use crate::matchups::{build_curated_matchups, build_curated_squads};
use crate::phoenix::{is_valid_symbol, AppState};
use crate::tx::{
    build_deposit_usdc_tx, build_jupiter_swap_tx, build_matchup_close_tx, build_matchup_open_tx,
    build_onboard_tx, build_perp_order_tx, build_single_leg_close_tx, build_squad_close_tx,
    build_squad_open_tx, build_withdraw_usdc_tx, confirm_tx_signature, fetch_jupiter_quote,
    fetch_trader_state, fund_surfpool_wallet, send_signed_tx, submit_onboard_tx, surfpool_enabled,
    BuildPerpShortRequest, CarryQuoteRequest, CarryQuoteResponse, ConfirmTxRequest, DepositRequest,
    MatchupCloseRequest, MatchupOpenRequest, OnboardRequest, SendSignedTxRequest,
    SingleLegCloseRequest, SquadCloseRequest, SquadOpenRequest, SubmitOnboardRequest,
    SurfpoolFundRequest,
};

/// Loads local `.env` key=value pairs into process env before tokio spawns threads.
/// Existing environment variables always take precedence; values are never logged.
fn load_local_dotenv() {
    let Ok(contents) = std::fs::read_to_string(".env") else {
        return;
    };
    for raw_line in contents.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = line.split_once('=') {
            let key = k.trim();
            let val = v.trim().trim_matches('"').trim_matches('\'');
            if !key.is_empty() && std::env::var_os(key).is_none() {
                std::env::set_var(key, val);
            }
        }
    }
}

fn build_cors_layer() -> CorsLayer {
    if let Ok(raw) = std::env::var("ALLOWED_ORIGINS") {
        let origins: Vec<HeaderValue> = raw
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .filter_map(|s| HeaderValue::from_str(s).ok())
            .collect();
        if !origins.is_empty() {
            return CorsLayer::new()
                .allow_origin(origins)
                .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
                .allow_headers(Any);
        }
    }
    CorsLayer::new()
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers(Any)
}

fn main() -> anyhow::Result<()> {
    load_local_dotenv();
    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    rt.block_on(async_main())
}

async fn async_main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            std::env::var("RUST_LOG").unwrap_or_else(|_| "neon=info,tower_http=info".to_string()),
        )
        .init();

    let state = AppState::new();

    // Warm up market cache on startup & start live upstream allMids WS fan-out
    let warm_state = state.clone();
    tokio::spawn(async move {
        if let Err(e) = warm_state.refresh_markets().await {
            error!("Initial market cache warm-up failed: {}", e);
        } else {
            info!("Phoenix 115+ market cache warmed up");
        }
    });
    state.spawn_price_stream();

    let app = Router::new()
        .route("/api/health", get(health))
        .route("/api/markets", get(get_markets))
        .route("/api/matchups", get(get_matchups))
        .route("/api/matchup/history/{left}/{right}", get(get_matchup_history))
        .route("/api/squad/history", get(get_squad_history))
        .route("/api/orderbook/{symbol}", get(get_orderbook))
        .route("/api/funding/{symbol}", get(get_funding))
        .route("/api/trader/{authority}", get(get_trader))
        .route("/api/quote/spot", post(post_spot_quote))
        .route("/api/tx/jupiter-swap", post(post_jupiter_swap))
        .route("/api/tx/onboard", post(post_onboard))
        .route("/api/tx/onboard-submit", post(post_onboard_submit))
        .route("/api/tx/deposit", post(post_deposit))
        .route("/api/tx/withdraw", post(post_withdraw))
        .route("/api/tx/perp-order", post(post_perp_order))
        .route("/api/tx/matchup/open", post(post_matchup_open))
        .route("/api/tx/matchup/close", post(post_matchup_close))
        .route("/api/tx/squad/open", post(post_squad_open))
        .route("/api/tx/squad/close", post(post_squad_close))
        .route("/api/tx/position/close", post(post_position_close))
        .route("/api/tx/send", post(post_send_signed_tx))
        .route("/api/tx/confirm", post(post_confirm_tx))
        .route("/api/surfpool/fund", post(post_surfpool_fund))
        .route("/ws/prices", get(ws_prices))
        .route("/ws/orderbook/{symbol}", get(ws_orderbook))
        .fallback_service(ServeDir::new("static").append_index_html_on_directories(true))
        .layer(build_cors_layer())
        .with_state(state);

    let port = std::env::var("PORT").unwrap_or_else(|_| "3030".to_string());
    let addr = format!("0.0.0.0:{}", port);
    info!("NEON Head-to-Head Matchup Arena listening on http://{}", addr);

    let listener = tokio::net::TcpListener::bind(&addr).await?;
    axum::serve(listener, app).await?;
    Ok(())
}

async fn health() -> impl IntoResponse {
    Json(serde_json::json!({
        "ok": true,
        "app": "neon",
        "mode": "versus-matchups",
        "sdk": "phoenix-rise 0.14.0",
        "surfpool_enabled": surfpool_enabled(),
    }))
}

async fn get_markets(State(state): State<AppState>) -> impl IntoResponse {
    match state.get_markets_cached().await {
        Ok((markets, collateral)) => Json(serde_json::json!({
            "count": markets.len(),
            "markets": markets,
            "collateral": collateral,
        }))
        .into_response(),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn get_matchups(State(state): State<AppState>) -> impl IntoResponse {
    match state.get_markets_cached().await {
        Ok((markets, _)) => {
            let curated = build_curated_matchups(&markets);
            let squads = build_curated_squads(&markets);
            // Return ALL live Phoenix markets (102 Cross-Margin + 13 Isolated commodities/specials = 115)
            let assets: Vec<_> = markets
                .into_iter()
                .filter(|m| m.mark_price.is_finite() && m.mark_price > 0.0)
                .collect();
            let cross_count = assets.iter().filter(|m| !m.isolated_only).count();
            Json(serde_json::json!({
                "curated": curated,
                "squads": squads,
                "assets": assets,
                "asset_count": assets.len(),
                "cross_margin_count": cross_count,
                "surfpool_enabled": surfpool_enabled(),
            }))
            .into_response()
        }
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
struct HistoryQuery {
    timeframe: Option<String>,
    limit: Option<usize>,
}

async fn get_matchup_history(
    State(state): State<AppState>,
    Path((left, right)): Path<(String, String)>,
    Query(q): Query<HistoryQuery>,
) -> impl IntoResponse {
    if !is_valid_symbol(&left) || !is_valid_symbol(&right) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Invalid market symbol" })),
        )
            .into_response();
    }
    let tf = q.timeframe.as_deref().unwrap_or("1h");
    let lim = q.limit.unwrap_or(24).clamp(2, 168);
    match state.fetch_matchup_history(&left, &right, tf, lim).await {
        Ok(data) => Json(data).into_response(),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
struct SquadHistoryQuery {
    long: String,
    short: String,
    timeframe: Option<String>,
    limit: Option<usize>,
}

async fn get_squad_history(
    State(state): State<AppState>,
    Query(q): Query<SquadHistoryQuery>,
) -> impl IntoResponse {
    let left_syms: Vec<String> = q
        .long
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    let right_syms: Vec<String> = q
        .short
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .collect();
    if left_syms.is_empty()
        || right_syms.is_empty()
        || !left_syms.iter().all(|s| is_valid_symbol(s))
        || !right_syms.iter().all(|s| is_valid_symbol(s))
    {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Invalid squad market symbols" })),
        )
            .into_response();
    }
    let tf = q.timeframe.as_deref().unwrap_or("1h");
    let lim = q.limit.unwrap_or(24).clamp(2, 168);
    match state
        .fetch_squad_history(&left_syms, &right_syms, tf, lim)
        .await
    {
        Ok(data) => Json(data).into_response(),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn get_orderbook(
    State(state): State<AppState>,
    Path(symbol): Path<String>,
) -> impl IntoResponse {
    if !is_valid_symbol(&symbol) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Invalid market symbol" })),
        )
            .into_response();
    }
    match state.fetch_orderbook(&symbol).await {
        Ok(book) => Json(book).into_response(),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn get_funding(
    State(state): State<AppState>,
    Path(symbol): Path<String>,
) -> impl IntoResponse {
    if !is_valid_symbol(&symbol) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Invalid market symbol" })),
        )
            .into_response();
    }
    match state.fetch_funding_history(&symbol).await {
        Ok(data) => Json(data).into_response(),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
struct TraderQuery {
    cluster: Option<String>,
    custom_rpc: Option<String>,
}

async fn get_trader(
    State(state): State<AppState>,
    Path(authority): Path<String>,
    Query(q): Query<TraderQuery>,
) -> impl IntoResponse {
    let cluster = q.cluster.as_deref().unwrap_or("mainnet");
    let metadata = match state.get_metadata_cached().await {
        Ok(m) => m,
        Err(e) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response()
        }
    };
    match fetch_trader_state(&state.http, &metadata, &authority, cluster, q.custom_rpc.as_deref())
        .await
    {
        Ok(data) => Json(data).into_response(),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn post_spot_quote(
    State(state): State<AppState>,
    Json(req): Json<CarryQuoteRequest>,
) -> impl IntoResponse {
    let Some(mint) = req.spot_mint.as_deref() else {
        return Json(CarryQuoteResponse {
            symbol: req.symbol,
            spot_mint: None,
            spot_quote: None,
            estimated_spot_units: None,
            price_impact_pct: None,
        })
        .into_response();
    };

    match fetch_jupiter_quote(&state.http, mint, req.usdc_notional).await {
        Ok(quote) => {
            let price_impact_pct = quote
                .get("priceImpactPct")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            Json(CarryQuoteResponse {
                symbol: req.symbol,
                spot_mint: Some(mint.to_string()),
                spot_quote: Some(quote),
                estimated_spot_units: None,
                price_impact_pct,
            })
            .into_response()
        }
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
struct JupSwapReq {
    quote_response: serde_json::Value,
    user_pubkey: String,
}

async fn post_jupiter_swap(
    State(state): State<AppState>,
    Json(req): Json<JupSwapReq>,
) -> impl IntoResponse {
    match build_jupiter_swap_tx(&state.http, req.quote_response, &req.user_pubkey).await {
        Ok(tx_base64) => Json(serde_json::json!({ "swap_transaction": tx_base64 })).into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn post_onboard(
    State(state): State<AppState>,
    Json(req): Json<OnboardRequest>,
) -> impl IntoResponse {
    let metadata = match state.get_metadata_cached().await {
        Ok(m) => m,
        Err(e) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response()
        }
    };
    match build_onboard_tx(&metadata, &req).await {
        Ok(resp) => Json(resp).into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn post_onboard_submit(
    State(state): State<AppState>,
    Json(req): Json<SubmitOnboardRequest>,
) -> impl IntoResponse {
    match submit_onboard_tx(&state.http, &req).await {
        Ok(resp) => Json(resp).into_response(),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn post_deposit(
    State(state): State<AppState>,
    Json(req): Json<DepositRequest>,
) -> impl IntoResponse {
    let metadata = match state.get_metadata_cached().await {
        Ok(m) => m,
        Err(e) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response()
        }
    };
    match build_deposit_usdc_tx(&state.http, &metadata, &req).await {
        Ok(resp) => Json(resp).into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn post_withdraw(
    State(state): State<AppState>,
    Json(req): Json<DepositRequest>,
) -> impl IntoResponse {
    let metadata = match state.get_metadata_cached().await {
        Ok(m) => m,
        Err(e) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response()
        }
    };
    match build_withdraw_usdc_tx(&state.http, &metadata, &req).await {
        Ok(resp) => Json(resp).into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn post_perp_order(
    State(state): State<AppState>,
    Json(req): Json<BuildPerpShortRequest>,
) -> impl IntoResponse {
    let metadata = match state.get_metadata_cached().await {
        Ok(m) => m,
        Err(e) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response()
        }
    };
    match build_perp_order_tx(&metadata, &req).await {
        Ok(resp) => Json(resp).into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn post_matchup_open(
    State(state): State<AppState>,
    Json(req): Json<MatchupOpenRequest>,
) -> impl IntoResponse {
    let metadata = match state.get_metadata_cached().await {
        Ok(m) => m,
        Err(e) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response()
        }
    };
    match build_matchup_open_tx(&metadata, &req).await {
        Ok(resp) => Json(resp).into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn post_matchup_close(
    State(state): State<AppState>,
    Json(req): Json<MatchupCloseRequest>,
) -> impl IntoResponse {
    let metadata = match state.get_metadata_cached().await {
        Ok(m) => m,
        Err(e) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response()
        }
    };
    match build_matchup_close_tx(&metadata, &req).await {
        Ok(resp) => Json(resp).into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn post_squad_open(
    State(state): State<AppState>,
    Json(req): Json<SquadOpenRequest>,
) -> impl IntoResponse {
    let metadata = match state.get_metadata_cached().await {
        Ok(m) => m,
        Err(e) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response()
        }
    };
    match build_squad_open_tx(&metadata, &req).await {
        Ok(resp) => Json(resp).into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn post_squad_close(
    State(state): State<AppState>,
    Json(req): Json<SquadCloseRequest>,
) -> impl IntoResponse {
    let metadata = match state.get_metadata_cached().await {
        Ok(m) => m,
        Err(e) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response()
        }
    };
    match build_squad_close_tx(&metadata, &req).await {
        Ok(resp) => Json(resp).into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn post_position_close(
    State(state): State<AppState>,
    Json(req): Json<SingleLegCloseRequest>,
) -> impl IntoResponse {
    let metadata = match state.get_metadata_cached().await {
        Ok(m) => m,
        Err(e) => {
            return (
                StatusCode::BAD_GATEWAY,
                Json(serde_json::json!({ "error": e.to_string() })),
            )
                .into_response()
        }
    };
    match build_single_leg_close_tx(&metadata, &req).await {
        Ok(resp) => Json(resp).into_response(),
        Err(e) => (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn post_send_signed_tx(
    State(state): State<AppState>,
    Json(req): Json<SendSignedTxRequest>,
) -> impl IntoResponse {
    match send_signed_tx(&state.http, &req).await {
        Ok(resp) => Json(resp).into_response(),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn post_confirm_tx(
    State(state): State<AppState>,
    Json(req): Json<ConfirmTxRequest>,
) -> impl IntoResponse {
    match confirm_tx_signature(&state.http, &req).await {
        Ok(resp) => Json(resp).into_response(),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn post_surfpool_fund(
    State(state): State<AppState>,
    Json(req): Json<SurfpoolFundRequest>,
) -> impl IntoResponse {
    if !surfpool_enabled() {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "error": "Surfpool dev faucet is disabled in production" })),
        )
            .into_response();
    }
    match fund_surfpool_wallet(&state.http, &req).await {
        Ok(resp) => Json(resp).into_response(),
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            Json(serde_json::json!({ "error": e.to_string() })),
        )
            .into_response(),
    }
}

async fn ws_prices(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_ws_prices(socket, state))
}

async fn handle_ws_prices(mut socket: WebSocket, state: AppState) {
    let snap = state.current_mids_snapshot().await;
    if !snap.is_empty() {
        let init_msg = serde_json::json!({
            "type": "snapshot",
            "mids": snap,
        })
        .to_string();
        if socket.send(Message::Text(init_msg.into())).await.is_err() {
            return;
        }
    }

    let mut rx = state.price_tx.subscribe();
    loop {
        tokio::select! {
            recv_res = rx.recv() => {
                match recv_res {
                    Ok(payload) => {
                        if socket.send(Message::Text(payload.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let fresh = state.current_mids_snapshot().await;
                        let snap_msg = serde_json::json!({
                            "type": "snapshot",
                            "mids": fresh,
                        })
                        .to_string();
                        if socket.send(Message::Text(snap_msg.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
            client_msg = socket.recv() => {
                match client_msg {
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }
}

async fn ws_orderbook(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    Path(symbol): Path<String>,
) -> impl IntoResponse {
    if !is_valid_symbol(&symbol) {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "error": "Invalid market symbol" })),
        )
            .into_response();
    }
    let known = state
        .get_metadata_cached()
        .await
        .map(|m| m.get_market(&symbol).is_some())
        .unwrap_or(false);
    if !known {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "error": "Unknown Phoenix market symbol" })),
        )
            .into_response();
    }
    ws.on_upgrade(move |socket| handle_ws_orderbook(socket, symbol))
        .into_response()
}

async fn handle_ws_orderbook(mut socket: WebSocket, symbol: String) {
    let Ok(client) = PhoenixWSClient::new_from_env() else {
        let _ = socket
            .send(Message::Text(
                serde_json::json!({ "error": "Failed to connect PhoenixWSClient" })
                    .to_string()
                    .into(),
            ))
            .await;
        return;
    };

    let Ok((mut rx, _handle)) = client.subscribe_to_l2_book_with_options(symbol.clone(), false) else {
        let _ = socket
            .send(Message::Text(
                serde_json::json!({ "error": "Failed to subscribe l2Book" })
                    .to_string()
                    .into(),
            ))
            .await;
        return;
    };

    let mut book = phoenix_rise::types::l2book::L2Book::new(symbol);
    loop {
        tokio::select! {
            maybe_msg = rx.recv() => {
                let Some(msg) = maybe_msg else { break; };
                book.apply_l2_book_message(&msg);
                let payload = serde_json::json!({
                    "symbol": book.symbol(),
                    "mid": book.mid_price(),
                    "spread_pct": book.spread_percent(),
                    "bids": book.bids().iter().take(15).map(|l| [l.price, l.quantity]).collect::<Vec<_>>(),
                    "asks": book.asks().iter().take(15).map(|l| [l.price, l.quantity]).collect::<Vec<_>>(),
                });
                if socket
                    .send(Message::Text(payload.to_string().into()))
                    .await
                    .is_err()
                {
                    break;
                }
            }
            client_msg = socket.recv() => {
                match client_msg {
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }
}
