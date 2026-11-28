/**
 * Watermarks in video shots: which lettering counts as part of a site banner, and a tight blur
 * that makes it unreadable while leaving the art around it alone. Reader panels are not touched.
 */
import sharp from 'sharp';
import { config } from './config.ts';
import type { Rect } from './types.ts';

const area = (r: Rect) => Math.max(0, r.x1 - r.x0) * Math.max(0, r.y1 - r.y0);
const overlap = (a: Rect, b: Rect) =>
  area({ x0: Math.max(a.x0, b.x0), y0: Math.max(a.y0, b.y0), x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1) });

/**
 * Is lettering `a` part of the same banner or logo as the site line `mark`? Either the two boxes
 * overlap (a logo and its ".com"), or `a` is a stacked banner line: right above or below, about as
 * tall, mostly over the same columns, and centred or left-aligned with it ("YOU CAN READ THE
 * CHAPTER ON:" over "EN-THUNDERSCANS.COM", "TO FASTER UPDATE!" under "READ AT HIVETOON.COM").
 */
export function bannerGlue(a: Rect, mark: Rect): boolean {
  if (overlap(a, mark) >= 0.3 * Math.min(area(a), area(mark))) return true;
  const ha = a.y1 - a.y0;
  const hm = mark.y1 - mark.y0;
  const gap = Math.max(mark.y0 - a.y1, a.y0 - mark.y1);
  if (gap > 0.6 * Math.max(ha, hm) || Math.max(ha, hm) > 1.6 * Math.min(ha, hm)) return false;
  const wa = a.x1 - a.x0;
  const wm = mark.x1 - mark.x0;
  const cols = Math.min(a.x1, mark.x1) - Math.max(a.x0, mark.x0);
  if (cols < 0.6 * Math.min(wa, wm)) return false;
  const wide = Math.max(wa, wm);
  const centred = Math.abs((a.x0 + a.x1) / 2 - (mark.x0 + mark.x1) / 2) <= 0.15 * wide;
  const leftAligned = Math.abs(a.x0 - mark.x0) <= 0.1 * wide;
  return centred || leftAligned;
}

export interface BlurParams {
  sigma: number;
  minSigma: number;
  pad: number;
  feather: number;
}

/**
 * Expand small corner/ribbon site-URL watermarks to cover an immediately adjacent dark or chromatic
 * scanlator emblem/pill (e.g. a hexagon/circle logo icon glued to the left of the URL bar).
 * Only expands into pixels that form a contiguous high-contrast/dark/saturated badge attached to the
 * watermark's edge, leaving plain art or open white backgrounds untouched.
 */
export function expandBadgeEmblems(
  rgb: Uint8Array,
  width: number,
  height: number,
  rects: Rect[],
  stripWidth = width,
  avoid: Rect[] = [],
): Rect[] {
  if (!rects.length) return rects;
  // 1. Group overlapping or vertically stacked watermark lines into badge groups.
  const groups: Rect[] = [];
  for (const raw of rects) {
    const r = {
      x0: Math.max(0, Math.floor(raw.x0)),
      y0: Math.max(0, Math.floor(raw.y0)),
      x1: Math.min(width, Math.ceil(raw.x1)),
      y1: Math.min(height, Math.ceil(raw.y1)),
    };
    if (r.x1 <= r.x0 || r.y1 <= r.y0) continue;
    const match = groups.find((g) => {
      const vGap = Math.max(g.y0 - r.y1, r.y0 - g.y1);
      const hOv = Math.min(g.x1, r.x1) - Math.max(g.x0, r.x0);
      return vGap <= 1.2 * Math.max(g.y1 - g.y0, r.y1 - r.y0) && hOv >= 0.4 * Math.min(g.x1 - g.x0, r.x1 - r.x0);
    });
    if (match) {
      match.x0 = Math.min(match.x0, r.x0);
      match.y0 = Math.min(match.y0, r.y0);
      match.x1 = Math.max(match.x1, r.x1);
      match.y1 = Math.max(match.y1, r.y1);
    } else {
      groups.push({ ...r });
    }
  }

  const pixelAt = (x: number, y: number) => {
    const i = (y * width + x) * 3;
    const r = rgb[i];
    const g = rgb[i + 1];
    const b = rgb[i + 2];
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    return { r, g, b, chroma: mx - mn, luma };
  };
  const rgbDist = (a: { r: number; g: number; b: number }, b: { r: number; g: number; b: number }) =>
    Math.abs(a.r - b.r) + Math.abs(a.g - b.g) + Math.abs(a.b - b.b);

  const out: Rect[] = [...rects];
  for (const g of groups) {
    const gw = g.x1 - g.x0;
    const gh = g.y1 - g.y0;
    if (gh <= 4 || gh > 0.12 * stripWidth || gw > 0.65 * stripWidth) continue;

    // Require the seed watermark box itself to have dark pill/badge structure or clear contrast
    // against immediately surrounding art; faint translucent platform stamps (e.g. raw grey logos
    // over warm art) have no attached scanlator emblem and must never trigger outward scanning.
    const refAboveY = Math.max(0, g.y0 - Math.max(6, Math.round(0.45 * gh)));
    const refBelowY = Math.min(height - 1, g.y1 + Math.max(6, Math.round(0.45 * gh)));
    let seedDark = 0;
    let seedContrast = 0;
    let seedN = 0;
    for (let x = g.x0; x < g.x1; x += 3) {
      const above = pixelAt(x, refAboveY);
      const below = pixelAt(x, refBelowY);
      for (let y = g.y0; y < g.y1; y += 2) {
        const px = pixelAt(x, y);
        seedN++;
        if (px.luma <= 72) seedDark++;
        const dA = g.y0 >= 6 ? rgbDist(px, above) : 999;
        const dB = height - g.y1 >= 6 ? rgbDist(px, below) : 999;
        if (Math.min(dA, dB) >= 55) seedContrast++;
      }
    }
    if (!seedN || (seedDark / seedN < 0.22 && seedContrast / seedN < 0.22)) continue;

    // Scan outward from a badge's horizontal side to trace a compact attached emblem/pill.
    const scanSide = (dir: -1 | 1, maxReach: number): Rect | null => {
      if (maxReach < 8) return null;
      const bandY0 = Math.max(0, g.y0 - Math.round(0.45 * gh));
      const bandY1 = Math.min(height, g.y1 + Math.round(0.45 * gh));
      const bandH = bandY1 - bandY0;
      if (bandH <= 4) return null;
      const hasAbove = bandY0 >= 6;
      const hasBelow = height - bandY1 >= 6;
      const aboveY = Math.max(0, bandY0 - Math.max(6, Math.round(0.35 * gh)));
      const belowY = Math.min(height - 1, bandY1 + Math.max(6, Math.round(0.35 * gh)));
      const hitsFaceAt = (x: number) =>
        avoid.some((f) => x >= f.x0 - 4 && x <= f.x1 + 4 && f.y1 > bandY0 && f.y0 < bandY1);
      const startX = dir === -1 ? g.x0 - 1 : g.x1;
      let missed = 0;
      let hitCols = 0;
      let farX = startX;
      let minY = bandY1;
      let maxY = bandY0;
      for (let step = 0; step < maxReach; step++) {
        const x = startX + dir * step;
        if (x < 0 || x >= width || hitsFaceAt(x)) break;
        const outerA = pixelAt(x, aboveY);
        const outerB = pixelAt(x, belowY);
        let darkHits = 0;
        let chromaHits = 0;
        let colMinY = bandY1;
        let colMaxY = bandY0;
        for (let y = bandY0; y < bandY1; y++) {
          const px = pixelAt(x, y);
          const isChroma = px.chroma >= 52 && px.luma <= 225;
          const isDark = px.luma <= 68;
          if (!isChroma && !isDark) continue;
          // Require contrast against local surrounding art above/below so warm background art,
          // skin, or hair running vertically across the band never gets mistaken for an emblem.
          const dA = hasAbove ? rgbDist(px, outerA) : 999;
          const dB = hasBelow ? rgbDist(px, outerB) : 999;
          const minOuterDist = Math.min(dA, dB);
          const maxOuterDist = Math.max(hasAbove ? dA : 0, hasBelow ? dB : 0);
          if (isChroma && !isDark) {
            if (minOuterDist < 42 || maxOuterDist < 65) continue;
            chromaHits++;
          } else {
            if (hasAbove && hasBelow && outerA.luma <= 72 && outerB.luma <= 72 && minOuterDist < 36) continue;
            if (!hasBelow && hasAbove && outerA.luma <= 72 && dA < 36) continue;
            if (!hasAbove && hasBelow && outerB.luma <= 72 && dB < 36) continue;
            darkHits++;
          }
          if (y < colMinY) colMinY = y;
          if (y > colMaxY) colMaxY = y;
        }
        const totalFrac = (darkHits + chromaHits) / bandH;
        const chromaFrac = chromaHits / bandH;
        let outerDark = false;
        if (chromaFrac < 0.15 && totalFrac > 0.92) {
          outerDark = outerA.luma <= 72 && outerB.luma <= 72;
        }
        if (totalFrac >= 0.24 && !outerDark) {
          missed = 0;
          hitCols++;
          farX = x;
          if (colMinY < minY) minY = colMinY;
          if (colMaxY > maxY) maxY = colMaxY;
        } else {
          missed++;
          if (hitCols === 0 && missed > 12) break;
          if (hitCols > 0 && missed > 4) break;
        }
      }
      if (hitCols < Math.max(8, Math.round(0.28 * gh))) return null;
      let ex0 = dir === -1 ? farX : g.x1;
      let ex1 = dir === -1 ? g.x0 : farX + 1;
      // Snap edge-hugging corner badges cleanly to the strip edge so no emblem sliver survives.
      if (dir === -1 && ex0 <= 14) ex0 = 0;
      if (dir === 1 && width - ex1 <= 14) ex1 = width;
      const padY = Math.min(4, Math.max(2, Math.round(0.1 * gh)));
      return {
        x0: Math.max(0, ex0 - 2),
        y0: Math.max(0, minY - padY),
        x1: Math.min(width, ex1 + 2),
        y1: Math.min(height, maxY + padY + 1),
      };
    };

    // Compact left emblem (Thunder, Flame, Vortex, Drake, Mist, Valir, Siren).
    if (g.x0 > 2) {
      const leftReach = Math.min(g.x0, Math.round(Math.max(1.85 * gh, 0.11 * stripWidth)));
      const emb = scanSide(-1, leftReach);
      if (emb) out.push(emb);
    }
    // Compact right cap/emblem.
    if (width - g.x1 > 2) {
      const rightReach = Math.min(width - g.x1, Math.round(Math.max(1.1 * gh, 0.055 * stripWidth)));
      const emb = scanSide(1, rightReach);
      if (emb) out.push(emb);
    }
  }
  return out;
}

/**
 * Blurs each rect of a packed RGB image in place, tightly: the rect padded by `pad` × its height
 * (capped to 4 px), with a soft edge `feather` × its height wide (capped to 6 px), at a strength
 * of `sigma` × its height (capped to 10 px so large emblems never create a wide halo over art).
 */
export async function blurMarks(rgb: Buffer, width: number, height: number, rects: Rect[], p: BlurParams = config.blur): Promise<void> {
  for (const r of rects) {
    const lh = r.y1 - r.y0;
    if (lh <= 0 || r.x1 <= r.x0) continue;
    const sigma = Math.min(10, Math.max(p.minSigma, p.sigma * lh));
    const pad = Math.min(4, Math.round(p.pad * lh));
    const fe = Math.min(6, Math.max(2, Math.round(p.feather * lh)));
    const inner = { x0: r.x0 - pad, y0: r.y0 - pad, x1: r.x1 + pad, y1: r.y1 + pad };
    const clip = (q: Rect) => ({ x0: Math.max(0, q.x0), y0: Math.max(0, q.y0), x1: Math.min(width, q.x1), y1: Math.min(height, q.y1) });
    const outer = clip({ x0: inner.x0 - fe, y0: inner.y0 - fe, x1: inner.x1 + fe, y1: inner.y1 + fe });
    if (outer.x1 <= outer.x0 || outer.y1 <= outer.y0) continue;
    const m = Math.ceil(3 * sigma);
    const ctx = clip({ x0: outer.x0 - m, y0: outer.y0 - m, x1: outer.x1 + m, y1: outer.y1 + m });
    const cw = ctx.x1 - ctx.x0;
    const ch = ctx.y1 - ctx.y0;
    const patch = Buffer.allocUnsafe(cw * ch * 3);
    for (let y = 0; y < ch; y++) {
      const src = ((ctx.y0 + y) * width + ctx.x0) * 3;
      rgb.copy(patch, y * cw * 3, src, src + cw * 3);
    }
    const blurred = await sharp(patch, { raw: { width: cw, height: ch, channels: 3 } }).blur(sigma).raw().toBuffer();
    for (let y = outer.y0; y < outer.y1; y++) {
      const dy = Math.max(inner.y0 - y, 0, y - (inner.y1 - 1));
      for (let x = outer.x0; x < outer.x1; x++) {
        const dx = Math.max(inner.x0 - x, 0, x - (inner.x1 - 1));
        const d = Math.hypot(dx, dy);
        if (d >= fe) continue;
        const t = d / fe;
        const a = d <= 0 ? 1 : 1 - t * t * (3 - 2 * t); // smoothstep: soft, narrow edge
        const i = (y * width + x) * 3;
        const j = ((y - ctx.y0) * cw + (x - ctx.x0)) * 3;
        for (let k = 0; k < 3; k++) rgb[i + k] = Math.round(a * blurred[j + k] + (1 - a) * rgb[i + k]);
      }
    }
  }
}
