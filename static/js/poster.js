// NEON 2x Retina 1200x675 Canvas PNG Poster generator and share URL builder.
import { state, $, escapeHtml, safeShowModal } from "./state.js";

/* ================= SHAREABLE POSTER + 2X PNG CANVAS EXPORT ================= */
export function openSharePoster(ctx) {
  state.shareContext = ctx;
  const color = ctx.positive === false ? "#ff6b7a" : "#e8ff3b";
  $("poster-card").innerHTML = `
    <div class="poster-inner">
      <div class="poster-top">
        <span class="volt-tag">NEON ARENA TICKET</span>
        <span class="mono" style="font-size:11px;opacity:0.75">PHOENIX CROSS-MARGIN</span>
      </div>
      <div class="poster-headline">${escapeHtml(ctx.headline)}</div>
      <div class="poster-pnl mono" style="color:${color}">${escapeHtml(ctx.metric)}</div>
      <div style="font-size:13px;opacity:0.8">${escapeHtml(ctx.subline)}</div>
    </div>
  `;
  safeShowModal($("share-dialog"));
}

export function drawRoundedRect(c, x, y, w, h, r) {
  c.beginPath();
  c.moveTo(x + r, y);
  c.arcTo(x + w, y, x + w, y + h, r);
  c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r);
  c.arcTo(x, y, x + w, y, r);
  c.closePath();
}

export function renderPosterCanvas(ctx) {
  const W = 1200;
  const H = 675;
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const c = canvas.getContext("2d");

  // Obsidian broadcast stage backdrop
  c.fillStyle = "#141311";
  c.fillRect(0, 0, W, H);

  // Subtle editorial dot grid
  c.fillStyle = "rgba(244, 241, 234, 0.05)";
  for (let gx = 28; gx < W; gx += 32) {
    for (let gy = 28; gy < H; gy += 32) {
      c.fillRect(gx, gy, 2, 2);
    }
  }

  // Vermilion + Cobalt corner spotlights
  const gA = c.createRadialGradient(140, 120, 20, 140, 120, 480);
  gA.addColorStop(0, "rgba(212, 47, 8, 0.36)");
  gA.addColorStop(1, "rgba(212, 47, 8, 0)");
  c.fillStyle = gA;
  c.fillRect(0, 0, W, H);

  const gB = c.createRadialGradient(1060, 560, 20, 1060, 560, 500);
  gB.addColorStop(0, "rgba(37, 65, 255, 0.38)");
  gB.addColorStop(1, "rgba(37, 65, 255, 0)");
  c.fillStyle = gB;
  c.fillRect(0, 0, W, H);

  // Outer editorial frame
  c.strokeStyle = "rgba(244, 241, 234, 0.2)";
  c.lineWidth = 3;
  drawRoundedRect(c, 32, 32, W - 64, H - 64, 24);
  c.stroke();

  // Top badge: Acid Citron pill
  drawRoundedRect(c, 74, 74, 266, 44, 8);
  c.fillStyle = "#e8ff3b";
  c.fill();
  c.fillStyle = "#141311";
  c.font = '700 18px "JetBrains Mono", ui-monospace, monospace';
  c.fillText("NEON ARENA TICKET", 96, 102);

  // Top-right Phoenix label
  c.fillStyle = "rgba(244, 241, 234, 0.72)";
  c.font = '600 18px "JetBrains Mono", ui-monospace, monospace';
  c.textAlign = "right";
  c.fillText("PHOENIX PERPS · SOLANA", W - 74, 102);
  c.textAlign = "left";

  // Headline
  c.fillStyle = "#f4f1ea";
  c.font = '700 66px "Space Grotesk", -apple-system, sans-serif';
  const headline = String(ctx.headline || `${ctx.left} vs. ${ctx.right}`);
  c.fillText(headline.slice(0, 32), 74, 236);

  // Hero Metric (P&L or Spread)
  c.fillStyle = ctx.positive === false ? "#ff6b7a" : "#e8ff3b";
  c.font = '700 78px "JetBrains Mono", ui-monospace, monospace';
  c.fillText(String(ctx.metric || ""), 74, 344);

  // Subline
  c.fillStyle = "rgba(244, 241, 234, 0.82)";
  c.font = '500 26px "Space Grotesk", -apple-system, sans-serif';
  c.fillText(String(ctx.subline || ""), 74, 412);

  // Tug-of-war accent bar
  const barX = 74;
  const barY = 472;
  const barW = W - 148;
  const splitW = ctx.positive === false ? barW * 0.36 : barW * 0.64;
  drawRoundedRect(c, barX, barY, splitW - 4, 18, 9);
  c.fillStyle = "#ff451a";
  c.fill();
  drawRoundedRect(c, barX + splitW + 4, barY, barW - splitW - 4, 18, 9);
  c.fillStyle = "#2541ff";
  c.fill();

  // Footer strip
  c.fillStyle = "rgba(244, 241, 234, 0.55)";
  c.font = '600 19px "JetBrains Mono", ui-monospace, monospace';
  c.fillText(`LONG ${ctx.left}  /  SHORT ${ctx.right}`, 74, H - 78);
  c.textAlign = "right";
  c.fillStyle = "#e8ff3b";
  c.fillText(`NEON · ?a=${ctx.left}&b=${ctx.right}`, W - 74, H - 78);
  c.textAlign = "left";

  return canvas;
}

export function posterCanvasToBlob(ctx) {
  return new Promise((resolve, reject) => {
    const canvas = renderPosterCanvas(ctx);
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("Canvas export failed"));
    }, "image/png");
  });
}

export function buildShareUrl(left, right) {
  const url = new URL(window.location.href);
  url.searchParams.set("a", left);
  url.searchParams.set("b", right);
  url.hash = "forge-section";
  return url.toString();
}

