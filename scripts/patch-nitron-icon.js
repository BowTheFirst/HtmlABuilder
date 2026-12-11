#!/usr/bin/env node
'use strict';

// Patch Nitron's launcher icon generator so adaptive foreground assets are
// emitted at the Android-required 108dp canvas size for every density bucket,
// with Lanczos3 resampling and density-tuned sharpening for crisp edges.
//
// Full-bleed icons (opaque corners, such as AI-generated icons or icons with a
// custom solid/gradient backdrop) fill the full 108dp adaptive bleed so
// Android launchers never show an unwanted white border. Transparent cutout
// icons remain inset to 72dp inside the 108dp transparent canvas.

const fs = require('fs');
const path = require('path');

const sourcePath = process.argv[2];
if (!sourcePath) {
  console.error('Usage: node patch-nitron-icon.js <Nitron aapt2-resource-builder.ts>');
  process.exit(2);
}
if (!fs.existsSync(sourcePath)) {
  throw new Error(`Nitron resource builder not found: ${sourcePath}`);
}

let source = fs.readFileSync(sourcePath, 'utf8');
const marker = 'FORGE_ADAPTIVE_108DP_ICON_PATCH';
if (source.includes(marker)) {
  console.log('Nitron 108dp adaptive-icon patch already present.');
  process.exit(0);
}

const transparent = "{ r: 255, g: 255, b: 255, alpha: 0 }";
const customAnchor = `        // Foreground icon (Adaptive) - usually with padding. Sharp handles containment.
        await sharp(iconSrc)
          .resize(size, size, { fit: 'contain', background: ${transparent} })
          .toFile(join(destDir, 'ic_launcher_foreground.png'));`;
const customReplacement = `        // ${marker}: legacy icons are 48dp, adaptive layers must be 108dp.
        // Android launchers mask the 108dp canvas down to 72dp, and only the
        // center 66dp diameter circle is guaranteed unclipped across every OEM
        // mask (Circle, Squircle, Rounded). Forge exports icon.png as the exact
        // 1:1 square inscribed in that 66dp safe circle (66 / sqrt(2) ~= 46.67dp),
        // so everything inside Forge's filled square stays 100% visible on the APK.
        const forgeAdaptiveSize = Math.round(size * 108 / 48);
        const forgeSafeZoneRaw = Math.floor(forgeAdaptiveSize * (66 / Math.SQRT2) / 108);
        const forgeAdaptiveArtSize = forgeSafeZoneRaw - (forgeSafeZoneRaw % 2);
        const forgeAdaptivePad = Math.floor((forgeAdaptiveSize - forgeAdaptiveArtSize) / 2);
        const forgeAdaptiveEdge = forgeAdaptiveSize - forgeAdaptiveArtSize - forgeAdaptivePad;
        let forgeFullBleed = false;
        let forgeEdgeBg = { r: 255, g: 255, b: 255, alpha: 0 };
        try {
          const probe = await sharp(iconSrc).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
          const { data: px, info } = probe;
          const midX = Math.floor(info.width / 2);
          const midY = Math.floor(info.height / 2);
          const perimeterPts = [
            0,
            (info.width - 1) * 4,
            ((info.height - 1) * info.width) * 4,
            ((info.height * info.width) - 1) * 4,
            midX * 4,
            (((info.height - 1) * info.width) + midX) * 4,
            (midY * info.width) * 4,
            ((midY * info.width) + (info.width - 1)) * 4,
          ];
          forgeFullBleed = perimeterPts.every(idx => px[idx + 3] >= 248);
          if (forgeFullBleed) {
            let rSum = 0, gSum = 0, bSum = 0;
            for (const idx of perimeterPts) {
              rSum += px[idx];
              gSum += px[idx + 1];
              bSum += px[idx + 2];
            }
            forgeEdgeBg = {
              r: Math.round(rSum / perimeterPts.length),
              g: Math.round(gSum / perimeterPts.length),
              b: Math.round(bSum / perimeterPts.length),
              alpha: 1,
            };
          }
        } catch (_) {
          forgeFullBleed = false;
        }
        const forgeSharpen = size <= 72 ? { sigma: 0.65, m1: 0.4, m2: 1.4 } : { sigma: 0.35, m1: 0.3, m2: 1.2 };
        if (forgeFullBleed) {
          // Full-bleed / zoomed-to-edge icons fill the entire 72dp visible launcher mask
          // cleanly with zero 1px edge-copy smearing; the invisible 18dp outer parallax
          // bleed uses the sampled edge color.
          const forgeMaskRaw = Math.round(forgeAdaptiveSize * 72 / 108);
          const forgeMaskArtSize = forgeMaskRaw - (forgeMaskRaw % 2);
          const forgeMaskPad = Math.floor((forgeAdaptiveSize - forgeMaskArtSize) / 2);
          const forgeMaskEdge = forgeAdaptiveSize - forgeMaskArtSize - forgeMaskPad;
          const forgeFullBuf = await sharp(iconSrc)
            .resize(forgeMaskArtSize, forgeMaskArtSize, { fit: 'cover', position: 'centre', kernel: sharp.kernel.lanczos3 })
            .sharpen(forgeSharpen)
            .png()
            .toBuffer();
          await sharp(forgeFullBuf)
            .extend({ top: forgeMaskPad, bottom: forgeMaskEdge, left: forgeMaskPad, right: forgeMaskEdge, background: forgeEdgeBg })
            .png({ compressionLevel: 9, adaptiveFiltering: true })
            .toFile(join(destDir, 'ic_launcher_foreground.png'));
        } else {
          const forgeFittedBuf = await sharp(iconSrc)
            .resize(forgeAdaptiveArtSize, forgeAdaptiveArtSize, { fit: 'cover', position: 'centre', kernel: sharp.kernel.lanczos3 })
            .sharpen(forgeSharpen)
            .png()
            .toBuffer();
          await sharp(forgeFittedBuf)
            .extend({ top: forgeAdaptivePad, bottom: forgeAdaptiveEdge, left: forgeAdaptivePad, right: forgeAdaptiveEdge, background: ${transparent} })
            .png({ compressionLevel: 9, adaptiveFiltering: true })
            .toFile(join(destDir, 'ic_launcher_foreground.png'));
        }`;

const defaultAnchor = `        await sharp(defaultIconData)
          .resize(size, size, { fit: 'contain', background: ${transparent} })
          .toFile(join(destDir, 'ic_launcher_foreground.png'));`;
const defaultReplacement = `        // ${marker}: keep the fallback adaptive foreground inside the 66dp safe zone too.
        const forgeAdaptiveSize = Math.round(size * 108 / 48);
        const forgeSafeZoneRaw = Math.floor(forgeAdaptiveSize * (66 / Math.SQRT2) / 108);
        const forgeAdaptiveArtSize = forgeSafeZoneRaw - (forgeSafeZoneRaw % 2);
        const forgeAdaptivePad = Math.floor((forgeAdaptiveSize - forgeAdaptiveArtSize) / 2);
        const forgeAdaptiveEdge = forgeAdaptiveSize - forgeAdaptiveArtSize - forgeAdaptivePad;
        await sharp(defaultIconData)
          .resize(forgeAdaptiveArtSize, forgeAdaptiveArtSize, { fit: 'cover', position: 'centre', kernel: sharp.kernel.lanczos3 })
          .extend({ top: forgeAdaptivePad, bottom: forgeAdaptiveEdge, left: forgeAdaptivePad, right: forgeAdaptiveEdge, background: ${transparent} })
          .png({ compressionLevel: 9, adaptiveFiltering: true })
          .toFile(join(destDir, 'ic_launcher_foreground.png'));`;

if (!source.includes(customAnchor)) {
  throw new Error(
    'Could not locate Nitron custom adaptive-foreground block in aapt2-resource-builder.ts; ' +
    'refusing to patch an unknown Nitron revision.'
  );
}
if (!source.includes(defaultAnchor)) {
  throw new Error(
    'Could not locate Nitron default adaptive-foreground block in aapt2-resource-builder.ts; ' +
    'refusing to patch an unknown Nitron revision.'
  );
}

source = source.replace(customAnchor, customReplacement);
source = source.replace(defaultAnchor, defaultReplacement);
fs.writeFileSync(sourcePath, source, 'utf8');
console.log(`Patched Nitron adaptive foregrounds to 108dp (Lanczos3 + 66dp safe-zone square): ${path.basename(sourcePath)}`);

const expected = [
  { dpi: 'mdpi', legacy: 48, adaptive: 108, artwork: 46 },
  { dpi: 'hdpi', legacy: 72, adaptive: 162, artwork: 70 },
  { dpi: 'xhdpi', legacy: 96, adaptive: 216, artwork: 92 },
  { dpi: 'xxhdpi', legacy: 144, adaptive: 324, artwork: 140 },
  { dpi: 'xxxhdpi', legacy: 192, adaptive: 432, artwork: 186 },
];
for (const item of expected) {
  const pad = (item.adaptive - item.artwork) / 2;
  if (!Number.isInteger(pad) || item.artwork + pad * 2 !== item.adaptive) {
    throw new Error(`Invalid adaptive icon geometry for ${item.dpi}`);
  }
  console.log(`  ${item.dpi}: legacy ${item.legacy}px; adaptive ${item.adaptive}px canvas / ${item.artwork}px safe-zone artwork`);
}
