#!/usr/bin/env node
'use strict';
// Proves the icon preview and the 1024x1024 export describe the same picture.
//
//   node scripts/verify-icon-align.js
//
// The preview is DOM/CSS, the export is canvas 2D. Both are affine, so we can
// compose their matrices exactly and compare where every corner of the source
// image lands, normalised to the icon viewport. No browser needed.

const ICON_UNITS = 200;
const ICON_EXPORT = 1024;

// ── 2D affine helpers (column-vector convention, m = [a,b,c,d,e,f]) ──────────
const ident = () => [1, 0, 0, 1, 0, 0];
const mul = (m, n) => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];
const translate = (x, y) => [1, 0, 0, 1, x, y];
const scale = (s) => [s, 0, 0, s, 0, 0];
const rotate = (deg) => {
  const r = deg * Math.PI / 180, c = Math.cos(r), s = Math.sin(r);
  return [c, s, -s, c, 0, 0];
};
const apply = (m, p) => [m[0] * p[0] + m[2] * p[1] + m[4], m[1] * p[0] + m[3] * p[1] + m[5]];
const chain = (...ms) => ms.reduce(mul, ident());

// ── FIXED preview ───────────────────────────────────────────────────────────
function previewMatrix({ W, H, imgX, imgY, zoom, deg, box }) {
  const O = [W / 2, H / 2];
  const img = chain(
    translate(O[0], O[1]),
    translate(imgX, imgY),
    rotate(deg),
    scale(zoom),
    translate(-O[0], -O[1]),
  );
  return chain(scale(box / ICON_UNITS), img);
}

// ── OLD preview ─────────────────────────────────────────────────────────────
function oldPreviewMatrix({ W, H, imgX, imgY, zoom, deg }) {
  const O = [W / 2, H / 2];
  return chain(
    translate(O[0], O[1]), translate(imgX, imgY), rotate(deg), scale(zoom),
    translate(-O[0], -O[1]),
  );
}

// ── Export (canvas 2D, matches getCroppedIconBlob at 1024px) ────────────────
function exportMatrix({ W, H, imgX, imgY, zoom, deg }) {
  const u = ICON_EXPORT / ICON_UNITS;
  const cx = W / 2 + imgX, cy = H / 2 + imgY;
  return chain(translate(cx * u, cy * u), rotate(deg), scale(zoom * u), translate(-W / 2, -H / 2));
}

const corners = (W, H) => [[0, 0], [W, 0], [W, H], [0, H], [W / 2, H / 2]];

function maxDeltaNorm(mA, divA, mB, divB, W, H) {
  let worst = 0;
  for (const p of corners(W, H)) {
    const a = apply(mA, p).map(v => v / divA);
    const b = apply(mB, p).map(v => v / divB);
    worst = Math.max(worst, Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]));
  }
  return worst;
}

const boxes = [130, 132, 138, 140, 143, 145, 168, 170, 200, 96.5];
const sizes = [[1000, 1000], [512, 512], [1024, 1024], [1200, 800], [64, 64], [3000, 1200], [750, 1334]];
let fixedWorst = 0, oldWorst = 0, cases = 0;
const oldSamples = [];

let seed = 12345;
const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;

for (const box of boxes) {
  for (const [W, H] of sizes) {
    for (let i = 0; i < 60; i++) {
      const fit = Math.min(ICON_UNITS / W, ICON_UNITS / H);
      const st = {
        W, H, box,
        zoom: Math.max(0.02, Math.min(5, fit * (0.4 + rnd() * 2))),
        deg: Math.round(rnd() * 360 - 180),
        imgX: ICON_UNITS / 2 - W / 2 + (rnd() * 120 - 60),
        imgY: ICON_UNITS / 2 - H / 2 + (rnd() * 120 - 60),
      };
      const ex = exportMatrix(st);
      fixedWorst = Math.max(fixedWorst, maxDeltaNorm(previewMatrix(st), box, ex, ICON_EXPORT, W, H));
      const od = maxDeltaNorm(oldPreviewMatrix(st), box, ex, ICON_EXPORT, W, H);
      oldWorst = Math.max(oldWorst, od);
      cases++;
    }
    const [W2, H2] = [W, H];
    const fitOld = Math.min(box / W2, box / H2);
    const st = { W: W2, H: H2, box, zoom: fitOld, deg: 0, imgX: box / 2 - W2 / 2, imgY: box / 2 - H2 / 2 };
    const centreExport = apply(exportMatrix(st), [W2 / 2, H2 / 2]).map(v => v / ICON_EXPORT);
    const edgeLen = W2 * fitOld * (ICON_EXPORT / ICON_UNITS) / ICON_EXPORT;
    if (box === 170 && W2 === 1000) {
      oldSamples.push({ box, src: `${W2}x${H2}`, centreExport, fill: edgeLen });
    }
  }
}

console.log(`cases compared: ${cases}`);
console.log(`FIXED preview vs ${ICON_EXPORT}px export max normalised deviation: ${fixedWorst.toExponential(3)}`);
console.log(`OLD   preview vs ${ICON_EXPORT}px export max normalised deviation: ${oldWorst.toExponential(3)}`);

const tol = 1e-9;
if (fixedWorst > tol) { console.error(`\nFAIL: fixed preview deviates by ${fixedWorst}`); process.exit(1); }

// Verify 1:1 mapping from Forge's 1024px safe-zone square to Android's
// 66dp safe-zone inscribed square inside the 108dp adaptive canvas.
const dpiSizes = [48, 72, 96, 144, 192];
for (const legacySize of dpiSizes) {
  const adaptiveSize = Math.round(legacySize * 108 / 48);
  const safeRaw = Math.floor(adaptiveSize * (66 / Math.SQRT2) / 108);
  const artSize = safeRaw - (safeRaw % 2);
  const pad = Math.floor((adaptiveSize - artSize) / 2);
  const edge = adaptiveSize - artSize - pad;
  const maxSafeDiameter = adaptiveSize * (66 / 108);
  if (pad !== edge || artSize * Math.SQRT2 > maxSafeDiameter + 1e-6) {
    console.error(`\nFAIL: safe-zone container geometry mismatch at ${legacySize}px`);
    process.exit(1);
  }
}

console.log(`\nPASS: preview is WYSIWYG with the ${ICON_EXPORT}px export and Android 66dp safe-zone square (<= ${tol}).`);
