// Draws the site backdrop (an original neon beach city at sunset) and the Kyden K filled with it.
// Run from apps/web: node scripts/make-backdrop.mjs
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

/** Seeded random, so every run draws the same scene. */
function rng(seed) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

const n = (v) => Math.round(v * 10) / 10;

/** Palm: a curved, tapering trunk and drooping feathered fronds. (x, y) is the base. */
function palm(x, y, h, lean, fill, seed) {
  const r = rng(seed);
  const tx = x + lean;
  const ty = y - h;
  const cx = x + lean * 0.1;
  const cy = y - h * 0.55;
  const w = h * 0.016;
  let out = `<path d="M${n(x - w * 1.5)} ${n(y)}Q${n(cx - w)} ${n(cy)} ${n(tx - w * 0.5)} ${n(ty)}L${n(tx + w * 0.5)} ${n(ty)}Q${n(cx + w)} ${n(cy)} ${n(x + w * 1.5)} ${n(y)}Z"/>`;
  const fronds = 9;
  for (let i = 0; i < fronds; i++) {
    const a = Math.PI * (-0.12 + (1.24 * i) / (fronds - 1)) + (r() - 0.5) * 0.16;
    const len = h * (0.24 + r() * 0.08);
    const ex = tx + Math.cos(a) * len;
    const ey = ty - Math.sin(a) * len * 0.5 + len * 0.42;
    const mx = tx + Math.cos(a) * len * 0.55;
    const my = ty - Math.sin(a) * len * 0.75 - len * 0.08;
    const at = (t) => [(1 - t) ** 2 * tx + 2 * t * (1 - t) * mx + t * t * ex, (1 - t) ** 2 * ty + 2 * t * (1 - t) * my + t * t * ey];
    out += `<path d="M${n(tx)} ${n(ty)}Q${n(mx)} ${n(my)} ${n(ex)} ${n(ey)}" fill="none" stroke="${fill}" stroke-width="${n(h * 0.007)}"/>`;
    let leaves = '';
    for (let k = 2; k <= 30; k++) {
      const t = k / 30;
      const [px, py] = at(t);
      const [qx, qy] = at(t - 0.04);
      const dir = Math.atan2(py - qy, px - qx);
      const ll = len * 0.17 * Math.sin(Math.PI * (0.18 + t * 0.74));
      for (const side of [-1, 1]) {
        const d = dir + side * 0.6;
        leaves += `M${n(px)} ${n(py)}L${n(px + Math.cos(d) * ll)} ${n(py + Math.sin(d) * ll + ll * 0.42)}`;
      }
    }
    out += `<path d="${leaves}" fill="none" stroke="${fill}" stroke-width="${n(h * 0.0038)}" stroke-linecap="round"/>`;
  }
  return `<g fill="${fill}">${out}</g>`;
}

/** One row of buildings with stepped art deco tops, lit windows and neon trims. */
function skyline({ W, base, min, max, width, fill, windows, seed, dip }) {
  const r = rng(seed);
  const neon = ['#ff4f9a', '#2de2e6', '#ffb35c', '#c06bff'];
  let out = '';
  let lights = '';
  for (let x = -20; x < W + 20; ) {
    const w = width * (0.6 + r() * 0.8);
    // Lower towards the sun, so it stays in view.
    const away = Math.min(1, Math.abs((x + w / 2) / W - 0.5) / dip);
    const h = (min + r() * (max - min)) * (0.22 + 0.78 * away);
    const y = base - h;
    out += `<rect x="${n(x)}" y="${n(y)}" width="${n(w + 1)}" height="${n(h + 2)}" fill="${fill}"/>`;
    const steps = r() < 0.65 ? 1 + Math.floor(r() * 3) : 0;
    for (let s = 1; s <= steps; s++) {
      const sw = w * (1 - s * 0.24);
      out += `<rect x="${n(x + (w - sw) / 2)}" y="${n(y - s * h * 0.05)}" width="${n(sw)}" height="${n(h * 0.06)}" fill="${fill}"/>`;
    }
    if (r() < 0.35) {
      out += `<rect x="${n(x + w / 2 - 1)}" y="${n(y - h * 0.32)}" width="2" height="${n(h * 0.32)}" fill="${fill}"/>`;
    }
    if (windows) {
      for (let wy = y + 12; wy < base - 8; wy += 13) {
        for (let wx = x + 8; wx < x + w - 10; wx += 11) {
          if (r() < 0.27) {
            const c = r() < 0.7 ? '#ffd08a' : r() < 0.5 ? '#ff8fc0' : '#8ff3f5';
            lights += `<rect x="${n(wx)}" y="${n(wy)}" width="4.5" height="6" fill="${c}" opacity="${n(0.35 + r() * 0.6)}"/>`;
          }
        }
      }
      if (r() < 0.5) {
        const c = neon[Math.floor(r() * neon.length)];
        const d = r() < 0.5 ? `M${n(x + 3)} ${n(y + 4)}H${n(x + w - 3)}` : `M${n(x + w - 5)} ${n(y + 5)}V${n(y + h * 0.6)}`;
        lights += `<path d="${d}" stroke="${c}" stroke-width="8" opacity=".35" filter="url(#glow)"/>`;
        lights += `<path d="${d}" stroke="${c}" stroke-width="2.4"/>`;
      }
    }
    x += w;
  }
  return out + lights;
}

function scene(W, H, portrait, { sunAt = 0.5, palmSet } = {}) {
  const r = rng(42);
  const horizon = H * 0.66;
  const sunX = W * sunAt;
  const sunR = Math.min(W, H) * (portrait ? 0.3 : 0.25);
  const sunY = horizon - sunR * 0.62;

  let stars = '';
  for (let i = 0; i < 130; i++) {
    const y = r() * H * 0.3;
    stars += `<circle cx="${n(r() * W)}" cy="${n(y)}" r="${n(0.6 + r() * 1.3)}" fill="#fff" opacity="${n((1 - y / (H * 0.3)) * 0.8)}"/>`;
  }
  let clouds = '';
  for (let i = 0; i < 26; i++) {
    const y = H * 0.16 + r() * (horizon - H * 0.28);
    const w = W * (0.12 + r() * 0.26);
    const c = y < H * 0.34 ? '#b04bd0' : r() < 0.5 ? '#ff6fae' : '#ffc07d';
    clouds += `<ellipse cx="${n(r() * W)}" cy="${n(y)}" rx="${n(w / 2)}" ry="${n(4 + r() * 13)}" fill="${c}" opacity="${n(0.2 + r() * 0.35)}"/>`;
  }
  // Sunlight on the water: broken streaks that spread out towards the viewer.
  let glints = '';
  for (let i = 0; i < 210; i++) {
    const t = r() ** 1.3;
    const y = horizon + 4 + t * (H - horizon);
    const spread = sunR * (0.75 + t * 0.9);
    const x = sunX + (r() + r() - 1) * spread;
    const w = (18 + r() * 95) * (0.5 + t);
    const c = r() < 0.5 ? '#ffd58f' : r() < 0.6 ? '#ff7fb2' : '#ffa45e';
    glints += `<rect x="${n(x - w / 2)}" y="${n(y)}" width="${n(w)}" height="${n(1.5 + t * 4)}" rx="2" fill="${c}" opacity="${n(0.25 + r() * 0.5)}"/>`;
  }
  // City neon on the rest of the water.
  for (let i = 0; i < 160; i++) {
    const t = r();
    const w = 25 + r() * 110;
    const c = ['#ff4f9a', '#2de2e6', '#c06bff'][Math.floor(r() * 3)];
    glints += `<rect x="${n(r() * W)}" y="${n(horizon + 4 + t * (H - horizon))}" width="${n(w)}" height="${n(1 + t * 2)}" rx="1" fill="${c}" opacity="${n(0.1 + r() * 0.2)}"/>`;
  }
  let birds = '';
  for (const [bx, by, s] of [
    [0.36, 0.25, 15],
    [0.39, 0.22, 11],
    [0.41, 0.27, 9],
    [0.62, 0.2, 12],
    [0.645, 0.23, 8],
  ]) {
    const x = W * bx;
    const y = H * by;
    const d = `M${n(x - s)} ${n(y - s * 0.3)}Q${n(x - s * 0.4)} ${n(y - s * 0.6)} ${n(x)} ${n(y)}Q${n(x + s * 0.4)} ${n(y - s * 0.6)} ${n(x + s)} ${n(y - s * 0.3)}`;
    birds += `<path d="${d}" fill="none" stroke="#2a0d45" stroke-width="2.4" stroke-linecap="round"/>`;
  }

  const dark = '#12061f';
  const palms = (
    palmSet ?? (portrait
      ? [
          [0.04, 0.5, 0.06, 3],
          [0.98, 0.62, -0.06, 8],
          [0.88, 0.3, 0.03, 12],
        ]
      : [
          [0.035, 0.86, 0.055, 3],
          [0.13, 0.6, 0.035, 5],
          [0.215, 0.4, -0.015, 21],
          [0.975, 0.92, -0.06, 8],
          [0.875, 0.63, -0.025, 12],
          [0.8, 0.38, 0.02, 31],
        ])
  )
    .map(([x, h, lean, seed]) => palm(W * x, H * 1.02, H * h, W * lean, dark, seed))
    .join('');

  const bw = portrait ? W * 0.075 : W * 0.033;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<defs>
  <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#1b0b45"/><stop offset=".26" stop-color="#5b1f8f"/><stop offset=".5" stop-color="#c9338f"/>
    <stop offset=".72" stop-color="#ff5c86"/><stop offset=".88" stop-color="#ff9560"/><stop offset="1" stop-color="#ffce7a"/>
  </linearGradient>
  <linearGradient id="sun" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#fff0a8"/><stop offset=".5" stop-color="#ffb84f"/><stop offset="1" stop-color="#ff4f86"/>
  </linearGradient>
  <radialGradient id="halo">
    <stop offset="0" stop-color="#ffd98a" stop-opacity=".85"/><stop offset=".45" stop-color="#ff7a8a" stop-opacity=".35"/>
    <stop offset="1" stop-color="#ff4f9a" stop-opacity="0"/>
  </radialGradient>
  <linearGradient id="sea" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#e0507f"/><stop offset=".25" stop-color="#8a2d8f"/>
    <stop offset=".6" stop-color="#3d1a70"/><stop offset="1" stop-color="#160a35"/>
  </linearGradient>
  <linearGradient id="haze" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0" stop-color="#ff8a6a" stop-opacity="0"/><stop offset="1" stop-color="#ff8a6a" stop-opacity=".45"/>
  </linearGradient>
  <filter id="glow" filterUnits="userSpaceOnUse" x="0" y="0" width="${W}" height="${H}"><feGaussianBlur stdDeviation="6"/></filter>
  <filter id="soft" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="9 3"/></filter>
</defs>
<rect width="${W}" height="${n(horizon)}" fill="url(#sky)"/>
${stars}
<circle cx="${sunX}" cy="${n(sunY)}" r="${n(sunR * 2.5)}" fill="url(#halo)"/>
<circle cx="${sunX}" cy="${n(sunY)}" r="${n(sunR)}" fill="url(#sun)"/>
<g filter="url(#soft)">${clouds}</g>
${birds}
${skyline({ W, base: horizon, min: H * 0.1, max: H * 0.28, width: bw * 0.8, fill: '#a13a93', windows: false, seed: 7, dip: 0.3 })}
<rect y="${n(horizon - H * 0.2)}" width="${W}" height="${n(H * 0.2)}" fill="url(#haze)"/>
${skyline({ W, base: horizon, min: H * 0.07, max: H * 0.25, width: bw, fill: '#4a1a6b', windows: true, seed: 19, dip: 0.36 })}
${skyline({ W, base: horizon, min: H * 0.03, max: H * 0.13, width: bw * 1.3, fill: '#27104a', windows: true, seed: 77, dip: 0.42 })}
<rect y="${n(horizon)}" width="${W}" height="${n(H - horizon)}" fill="url(#sea)"/>
${glints}
<path d="M0 ${n(H * 0.965)}Q${n(W * 0.22)} ${n(H * 0.91)} ${n(W * 0.5)} ${n(H * 0.965)}T${W} ${n(H * 0.95)}V${H}H0Z" fill="${dark}"/>
${palms}
</svg>`;
}

const outDir = new URL('../public/theme/', import.meta.url);
mkdirSync(outDir, { recursive: true });
/** Playwright only writes PNG and JPEG; the page's canvas re-encodes it as a transparent WebP. */
async function saveWebp(page, name) {
  const png = (await page.screenshot({ omitBackground: true })).toString('base64');
  const webp = await page.evaluate(async (b64) => {
    const img = new Image();
    img.src = `data:image/png;base64,${b64}`;
    await img.decode();
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    c.getContext('2d').drawImage(img, 0, 0);
    return c.toDataURL('image/webp', 0.88).split(',')[1];
  }, png);
  writeFileSync(new URL(name, outDir), Buffer.from(webp, 'base64'));
}

const browser = await chromium.launch({ channel: 'chrome' });
for (const [name, W, H, portrait] of [
  ['sunset-wide.jpg', 2560, 1440, false],
  ['sunset-tall.jpg', 1080, 2160, true],
]) {
  const page = await browser.newPage({ viewport: { width: W, height: H } });
  await page.setContent(`<style>body{margin:0}svg{display:block}</style>${scene(W, H, portrait)}`);
  await page.screenshot({ path: fileURLToPath(new URL(name, outDir)), type: 'jpeg', quality: 84 });
  await page.close();
}

// The Kyden K, traced from the logo (same units as kyden-logo.png): stem, arrow, leg and the three bars.
const K_PATH = [
  'M2 10Q2 7 5 7H23Q26 7 26 10V59L43 47Q47 44.5 50 48L59 58.5L56.5 56.7Q53 54 49.5 57L2 92Z',
  'M79 2H121L103.5 35L97.5 27L61.5 56L51 43.5L87 13Z',
  'M73.5 49.5Q76 48 78 50.5L118 110H90L60 68Q58 63.5 61 60Z',
  'M2 95.5L16 85Q18 84 18 87V108.5Q18 110 16.5 110H3.5Q2 110 2 108.5Z',
  'M21 81.5L35 71.2Q36.7 70.5 36.7 73V108.5Q36.7 110 35.2 110H22.5Q21 110 21 108.5Z',
  'M39.5 68L51 59.5Q56 57 56 62V108.5Q56 110 54.5 110H41Q39.5 110 39.5 108.5Z',
].join('');
const KW = 1230;
const KH = 1120;
const kScene = scene(KW, KH, false, {
  sunAt: 0.66,
  palmSet: [
    [0.07, 0.8, 0.05, 3],
    [0.34, 0.38, 0.03, 5],
  ],
}).replace('<svg ', '<svg x="0" y="0" ');
const kPage = await browser.newPage({ viewport: { width: KW + 120, height: KH + 120 } });
await kPage.setContent(`<style>body{margin:0}svg{display:block}</style>
<svg xmlns="http://www.w3.org/2000/svg" width="${KW + 120}" height="${KH + 120}" viewBox="-60 -60 ${KW + 120} ${KH + 120}">
  <defs>
    <clipPath id="k"><path transform="scale(10)" d="${K_PATH}"/></clipPath>
    <linearGradient id="edge" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="#8ff8fa"/><stop offset=".5" stop-color="#fff"/><stop offset="1" stop-color="#ffd0e6"/></linearGradient>
    <linearGradient id="edgeGlow" x1="0" y1="1" x2="1" y2="0"><stop offset="0" stop-color="#2de2e6"/><stop offset="1" stop-color="#ff4f9a"/></linearGradient>
    <filter id="neon" x="-20%" y="-20%" width="140%" height="140%"><feGaussianBlur stdDeviation="1.3"/></filter>
  </defs>
  <path transform="scale(10)" d="${K_PATH}" fill="#12061f" stroke="url(#edgeGlow)" stroke-width="3" filter="url(#neon)"/>
  <g clip-path="url(#k)">${kScene}</g>
  <path transform="scale(10)" d="${K_PATH}" fill="none" stroke="url(#edge)" stroke-width=".8" stroke-linejoin="round"/>
</svg>`);
await saveWebp(kPage, 'kyden-k.webp');
await browser.close();
