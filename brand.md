# Brand — NEON

_Status: active_

## Product Identity
- **Name:** NEON
- **Category:** Consumer Head-to-Head Asset Matchups (Relative-Value Pair Trading powered by Phoenix Cross-Margin on Solana)
- **Voice:** Sharp, kinetic, transparent, human. Broadcast-sports clarity meets real financial precision. Never quant jargon (`lots`, `post-only`, `subaccount PDA`), never casino-slop hype.

## Aesthetic Direction
**Chromatic Editorial Arena** — inspired by Swiss risograph posters, Teenage Engineering industrial hardware, and F1/combat-sports broadcast graphics. Explicitly avoids sterile fintech minimalism (Kalshi/Robinhood) and dark-mode matrix-green hacker terminals.

## Color Tokens

| Role | Token | Hex | Usage |
| :--- | :--- | :--- | :--- |
| Canvas | `--bg` | `#F4F1EA` | Warm architectural bone primary background |
| Surface | `--surface` | `#FCFBF7` | Tactile ticket cards, inputs, panels |
| Surface Muted | `--surface-muted` | `#EAE5D9` | Recessed wells, pills, neutral bars |
| Ink (Primary) | `--ink` | `#141311` | Primary text, crisp `1.5px` borders, hard tactile shadows, obsidian spotlight panels |
| Ink Secondary | `--ink-muted` | `#57534B` | Supporting copy, metadata (WCAG AA on `#F4F1EA` and `#FCFBF7`) |
| Corner A (Left) | `--corner-a` | `#FF451A` | Electric Vermilion — Left fighter accent, tug-of-war fill, primary corner CTA |
| Corner B (Right) | `--corner-b` | `#2541FF` | Cobalt Ultramarine — Right fighter accent, tug-of-war fill, rival corner CTA |
| Signal Volt | `--volt` | `#E8FF3B` | Acid Citron — Strictly paired with `--ink` (`#141311`) dark surfaces for live badges and highlights |
| Positive | `--pos` | `#0D8A4E` | Botanical Emerald — Winning spread / positive P&L on light surfaces |
| Positive (on Ink) | `--pos-bright` | `#34E08C` | Positive P&L on Obsidian (`#141311`) surfaces |
| Negative | `--neg` | `#D42235` | Editorial Crimson — Losing spread / negative P&L on light surfaces |
| Negative (on Ink) | `--neg-bright` | `#FF6B7A` | Negative P&L on Obsidian surfaces |
| Focus Ring | `--ring` | `#2541FF` | Visible `2.5px` keyboard focus ring (`#E8FF3B` on dark surfaces) |

## Typography
- **Display & UI:** `Space Grotesk` (500, 600, 700) — tight tracking (`-0.03em`) on headings, crisp geometric punch.
- **Editorial Accent:** `Instrument Serif` (italic) — used for *"vs."* connectors and editorial callouts.
- **Numbers & Addresses:** `JetBrains Mono` with `font-variant-numeric: tabular-nums` — zero digit jitter on live prices, spreads, P&L, and Solana addresses.

## Elevation & Motion
- **Borders:** Crisp `1.5px solid #141311` on key cards and controls; `1px solid rgba(20, 19, 17, 0.14)` for internal hairlines.
- **Shadows:** Tactile hard-offset ink shadows (`3px 3px 0 #141311`, shifting on hover/press by `1–2px` in `100ms ease-out`).
- **Motion:** Strict duration tiers (`100ms` micro, `150ms` short, `220ms` dialog), animating only `transform`, `opacity`, and `background-color`, wrapped in `@media (prefers-reduced-motion: no-preference)`.

