/**
 * markers.js — green sticker detection inside the AI-isolated pelvic ROI.
 *
 * Pipeline (all in full-resolution image pixels, plain JS, no OpenCV):
 *   1. crop ROI                          5. connected components (8-conn, union-find)
 *   2. RGB → HSV threshold               6. per-blob features (area, contour perimeter,
 *   3. AND with dilated person mask         sub-pixel weighted centroid, circularity, aspect)
 *   4. morphological open 3×3, close 5×5 7. AI-guided confidence score + best plausible triple
 *                                        8. rule-based labelling GT / ASIS / PSIS
 *
 * KEY RULE: the palpated green stickers are the ground truth. The pose model only
 * provides the ROI, the person mask, the facing direction and a plausibility prior
 * for scoring — it never moves or replaces a detected sticker centroid.
 *
 * Pure functions on ImageData-like objects ({width, height, data}) → testable in Node.
 */

import { anteriorSign } from './geometry.js';

/**
 * Default green range. Hue is in TRUE DEGREES (0–360). The protocol's
 * "H 35–90" is expressed on the OpenCV 0–180 hue scale, i.e. 70°–180° here
 * (yellow-green → green → cyan-green). Typical fluorescent green stickers ≈ 100–140°.
 */
export const DEFAULT_HSV = { hMin: 70, hMax: 180, sMin: 0.35, vMin: 0.35 };
export const ROLES = ['ASIS', 'PSIS', 'GT'];

/**
 * Expected marker positions relative to the MediaPipe hip landmark, in units of
 * L (hip–knee length). `ant` = anterior (+), `sup` = superior (+). Derived from
 * typical adult pelvic geometry (ASIS–PSIS ≈ 0.35–0.45 L; both lie above the
 * greater trochanter; ASIS anterior, PSIS posterior). Generous σ because the
 * pose model's hip point is itself approximate — it is only a prior.
 */
export const ANATOMY_PRIOR = {
  GT:   { ant: 0.00, sup: -0.03, sigma: 0.15 },
  ASIS: { ant: 0.16, sup: 0.20, sigma: 0.17 },
  PSIS: { ant: -0.22, sup: 0.24, sigma: 0.19 },
};

const W = { circ: 0.25, size: 0.20, color: 0.20, anat: 0.35 };
/** Shape acceptance limits for a sticker blob (see detectMarkers). */
export const SHAPE = { minCirc: 0.5, minAspect: 0.4, maxAspect: 2.5 };
/** If more than this share of the body (in the pelvic ROI) has the marker colour, the clothing matches the stickers. */
export const CLOTHING_SHARE = 0.04;
/**
 * Minimum colour strength (colorScore) of a sticker candidate. Measured on real clinic photos:
 * green glitter stickers 0.30–0.53, print spots / shadows / specks 0.12–0.22.
 */
export const MIN_COLOUR = 0.25;

/** Sticker colour presets (hue in degrees). Red is not offered because its hue wraps around 0°. */
export const COLOUR_PRESETS = {
  green: { hMin: 70, hMax: 180, sMin: 0.35, vMin: 0.35 },
  blue: { hMin: 190, hMax: 250, sMin: 0.35, vMin: 0.3 },
  pink: { hMin: 290, hMax: 345, sMin: 0.3, vMin: 0.4 },
};

export function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

/** r,g,b in 0..255 → h in degrees [0,360), s,v in [0,1]. */
export function rgbToHsv(r, g, b) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const v = max / 255;
  const d = max - min;
  const s = max === 0 ? 0 : d / max;
  let h = 0;
  if (d !== 0) {
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
    if (h < 0) h += 360;
  }
  return { h, s, v };
}

/* ------------------------------------------------------------------------ */
/* Binary morphology (separable square kernels via running window counts)    */
/* ------------------------------------------------------------------------ */

function morphPass(src, w, h, r, erode, horizontal) {
  const dst = new Uint8Array(w * h);
  const outer = horizontal ? h : w, inner = horizontal ? w : h;
  for (let o = 0; o < outer; o++) {
    // prefix sum along the line
    const pre = new Int32Array(inner + 1);
    for (let i = 0; i < inner; i++) {
      const idx = horizontal ? o * w + i : i * w + o;
      pre[i + 1] = pre[i] + src[idx];
    }
    for (let i = 0; i < inner; i++) {
      const a = Math.max(0, i - r), b = Math.min(inner - 1, i + r);
      const cnt = pre[b + 1] - pre[a];
      const idx = horizontal ? o * w + i : i * w + o;
      dst[idx] = erode ? (cnt === b - a + 1 ? 1 : 0) : (cnt > 0 ? 1 : 0);
    }
  }
  return dst;
}

/** Erode/dilate with a (2r+1)×(2r+1) square. Borders are not eroded. */
export function erode(bin, w, h, r) { return morphPass(morphPass(bin, w, h, r, true, true), w, h, r, true, false); }
export function dilate(bin, w, h, r) { return morphPass(morphPass(bin, w, h, r, false, true), w, h, r, false, false); }
export function morphOpen(bin, w, h, r) { return dilate(erode(bin, w, h, r), w, h, r); }
export function morphClose(bin, w, h, r) { return erode(dilate(bin, w, h, r), w, h, r); }

/* ------------------------------------------------------------------------ */
/* Connected components — two-pass labelling with union-find, 8-connectivity */
/* ------------------------------------------------------------------------ */

export function labelComponents(bin, w, h) {
  const labels = new Int32Array(w * h);
  const parent = [0];
  const find = (a) => { while (parent[a] !== a) { parent[a] = parent[parent[a]]; a = parent[a]; } return a; };
  const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[Math.max(a, b)] = Math.min(a, b); };
  let next = 1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!bin[i]) continue;
      // previously visited 8-neighbours: W, NW, N, NE
      const nb = [];
      if (x > 0 && labels[i - 1]) nb.push(labels[i - 1]);
      if (y > 0) {
        if (x > 0 && labels[i - w - 1]) nb.push(labels[i - w - 1]);
        if (labels[i - w]) nb.push(labels[i - w]);
        if (x < w - 1 && labels[i - w + 1]) nb.push(labels[i - w + 1]);
      }
      if (!nb.length) { labels[i] = next; parent.push(next); next++; }
      else {
        let m = nb[0];
        for (const l of nb) if (l < m) m = l;
        labels[i] = m;
        for (const l of nb) union(m, l);
      }
    }
  }
  // second pass: resolve to compact ids
  const remap = new Int32Array(next);
  let count = 0;
  for (let l = 1; l < next; l++) { const r = find(l); if (!remap[r]) remap[r] = ++count; remap[l] = remap[r]; }
  for (let i = 0; i < labels.length; i++) if (labels[i]) labels[i] = remap[labels[i]];
  return { labels, count };
}

/* ------------------------------------------------------------------------ */
/* Contour tracing (Moore neighbour) → perimeter & polygon area              */
/* ------------------------------------------------------------------------ */

const DX = [1, 1, 0, -1, -1, -1, 0, 1];
const DY = [0, 1, 1, 1, 0, -1, -1, -1];
const DIR_OF = [5, 6, 7, 4, -1, 0, 3, 2, 1]; // index (dy+1)*3+(dx+1) → direction

/**
 * Trace the outer boundary of component `L` starting at its first raster pixel.
 * Returns the chain code (directions 0..7, clockwise on screen from East).
 */
export function traceContour(labels, w, h, L, sx, sy) {
  const fg = (x, y) => x >= 0 && y >= 0 && x < w && y < h && labels[y * w + x] === L;
  let px = sx, py = sy, bdir = 4; // backtrack pixel is West of the start (raster order)
  const codes = [];
  let firstDir = -1;
  const maxIter = 4 * w * h + 16;
  for (let it = 0; it < maxIter; it++) {
    let found = -1;
    for (let k = 1; k <= 8; k++) {
      const d = (bdir + k) % 8;
      if (fg(px + DX[d], py + DY[d])) { found = d; break; }
    }
    if (found < 0) break; // isolated single pixel
    if (px === sx && py === sy && codes.length > 0 && found === firstDir) break; // closed
    if (codes.length === 0) firstDir = found;
    const qx = px + DX[found], qy = py + DY[found];
    const pd = (found + 7) % 8; // neighbour examined just before `found` (background)
    const bx = px + DX[pd], by = py + DY[pd];
    bdir = DIR_OF[(by - qy + 1) * 3 + (bx - qx + 1)];
    codes.push(found);
    px = qx; py = qy;
  }
  return codes;
}

/**
 * Shape features from a chain code. Perimeter uses the Vossepoel–Smeulders
 * estimator (0.980·even + 1.406·odd − 0.091·corners), which is nearly unbiased
 * for digitised curves; area is the shoelace area of the traced polygon so that
 * circularity = 4πA/P² is ≈1 for a disc even at small sizes.
 */
export function chainFeatures(codes, sx, sy) {
  if (codes.length < 3) return { perimeter: 0, polyArea: 0, circularity: 0 };
  let ne = 0, no = 0, nc = 0, x = sx, y = sy, area2 = 0;
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i];
    if (c % 2 === 0) ne++; else no++;
    if (i > 0 && c !== codes[i - 1]) nc++;
    const nx = x + DX[c], ny = y + DY[c];
    area2 += x * ny - nx * y;
    x = nx; y = ny;
  }
  if (codes[0] !== codes[codes.length - 1]) nc++;
  const perimeter = 0.980 * ne + 1.406 * no - 0.091 * nc;
  const polyArea = Math.abs(area2) / 2;
  const circularity = perimeter > 0 ? Math.min(1, (4 * Math.PI * polyArea) / (perimeter * perimeter)) : 0;
  return { perimeter, polyArea, circularity };
}

/* ------------------------------------------------------------------------ */
/* Scoring                                                                    */
/* ------------------------------------------------------------------------ */

/** Gaussian plausibility of a point for an anatomical role, given pose context. */
export function anatomicalScore(pt, role, ctx) {
  if (!ctx || !ctx.hip || !ctx.L) return null;
  const a = anteriorSign(ctx.side);
  const ant = ((pt.x - ctx.hip.x) * a) / ctx.L;
  const sup = (ctx.hip.y - pt.y) / ctx.L;
  const p = ANATOMY_PRIOR[role];
  const d2 = (ant - p.ant) ** 2 + (sup - p.sup) ** 2;
  return Math.exp(-d2 / (2 * p.sigma * p.sigma));
}

/** Estimated (pose-prior) position of a role — used ONLY when a sticker was not found. */
export function estimatedPosition(role, ctx) {
  const a = anteriorSign(ctx.side);
  const p = ANATOMY_PRIOR[role];
  return { x: ctx.hip.x + a * p.ant * ctx.L, y: ctx.hip.y - p.sup * ctx.L };
}

/** Combine feature scores into a 0..1 confidence for one role (or best role). */
export function confidenceFor(c, role, ctx) {
  const anat = role ? anatomicalScore(c, role, ctx)
    : (ctx && ctx.hip ? Math.max(...ROLES.map(r => anatomicalScore(c, r, ctx))) : null);
  const circS = clamp01((c.circularity - 0.5) / 0.4);
  if (anat === null) {
    const s = W.circ + W.size + W.color;
    return (W.circ * circS + W.size * c.sizeScore + W.color * c.colorScore) / s;
  }
  return W.circ * circS + W.size * c.sizeScore + W.color * c.colorScore + W.anat * anat;
}

/** Rule-based labelling of exactly three points (image y points down). */
export function labelTriple(pts, side) {
  const sorted = [...pts].sort((p, q) => q.y - p.y);
  const GT = sorted[0];
  const [p1, p2] = [sorted[1], sorted[2]];
  const a = anteriorSign(side);
  // ASIS = more anterior: smaller x for Left Lateral (a=−1), larger x for Right (a=+1)
  const ASIS = (p1.x - p2.x) * a > 0 ? p1 : p2;
  const PSIS = ASIS === p1 ? p2 : p1;
  return { ASIS, PSIS, GT };
}

/** Geometric sanity of a labelled triple. Returns list of problems (empty = OK). */
export function configurationProblems(lab, L) {
  const probs = [];
  const minDrop = L ? 0.03 * L : 2;
  if (!(lab.ASIS.y < lab.GT.y - minDrop)) probs.push('ASIS is not clearly above GT');
  if (!(lab.PSIS.y < lab.GT.y - minDrop)) probs.push('PSIS is not clearly above GT');
  if (L) {
    const d = Math.hypot(lab.ASIS.x - lab.PSIS.x, lab.ASIS.y - lab.PSIS.y);
    if (d < 0.12 * L || d > 0.9 * L) probs.push('ASIS–PSIS distance is anatomically implausible');
  }
  const ang = Math.abs(Math.atan2(lab.ASIS.y - lab.PSIS.y, Math.abs(lab.ASIS.x - lab.PSIS.x)) * 180 / Math.PI);
  if (ang > 50) probs.push('ASIS–PSIS line is steeper than 50°');
  return probs;
}

/* ------------------------------------------------------------------------ */
/* Main entry                                                                 */
/* ------------------------------------------------------------------------ */

/**
 * @param {object} o
 * @param {{width,height,data}} o.image   full-resolution RGBA
 * @param {{x,y,w,h}} [o.roi]             AI pelvic ROI (null → whole image)
 * @param {{width,height,data,sx,sy}} [o.personMask] binary mask; pixel (x,y) of the
 *        image maps to mask[(y*sy|0)*width + (x*sx|0)]
 * @param {object} [o.hsv]                {hMin,hMax,sMin,vMin}
 * @param {'L'|'R'} o.side
 * @param {{hip:{x,y}, L:number}} [o.pose] pose context (AI prior)
 * @param {number} [o.stickerPct]        expected sticker diameter as % of L
 * @param {{x,y}} [o.origin]             global position of image pixel (0,0) when `image`
 *        is only a crop of the photo (saves memory on 12 MP photos). All inputs (roi,
 *        pose, mask) and all outputs use GLOBAL full-resolution coordinates.
 */
export function detectMarkers(o) {
  const t0 = now();
  const img = o.image;
  const hsv = { ...DEFAULT_HSV, ...(o.hsv || {}) };
  const ctx = o.pose && o.pose.hip && o.pose.L ? { hip: o.pose.hip, L: o.pose.L, side: o.side } : null;
  const ox = (o.origin && o.origin.x) || 0, oy = (o.origin && o.origin.y) || 0;
  const g = o.roi || { x: ox, y: oy, w: img.width, h: img.height };
  const local = clampRect({ x: g.x - ox, y: g.y - oy, w: g.w, h: g.h }, img.width, img.height);
  const roi = { x: local.x + ox, y: local.y + oy, w: local.w, h: local.h }; // global
  const { x: lx, y: ly, w, h } = local;
  const rx = roi.x, ry = roi.y;
  const data = img.data, IW = img.width;
  const pm = o.personMask;

  // 1–3: HSV threshold ∧ person mask
  const bin = new Uint8Array(w * h);
  let hsvPixels = 0, maskedOut = 0, bodyPixels = 0, greenOnBody = 0;
  for (let y = 0; y < h; y++) {
    const gy = ry + y;
    const mrow = pm ? Math.min(pm.height - 1, (gy * pm.sy) | 0) * pm.width : 0;
    for (let x = 0; x < w; x++) {
      const gx = rx + x;
      const k = ((ly + y) * IW + lx + x) * 4;
      const onBody = !pm || !!pm.data[mrow + Math.min(pm.width - 1, (gx * pm.sx) | 0)];
      if (onBody) bodyPixels++;
      const c = rgbToHsv(data[k], data[k + 1], data[k + 2]);
      if (c.h < hsv.hMin || c.h > hsv.hMax || c.s < hsv.sMin || c.v < hsv.vMin) continue;
      // optional: green channel must exceed red and blue by a margin (rejects dark noise in low-light pass)
      if (hsv.minExcess && data[k + 1] - Math.max(data[k], data[k + 2]) < hsv.minExcess) continue;
      hsvPixels++;
      if (!onBody) { maskedOut++; continue; }
      greenOnBody++;
      bin[y * w + x] = 1;
    }
  }

  // 4: open 3×3 then close 5×5
  // tiny mode (small photos): skip the 3×3 opening, which would erase 2–4 px stickers
  const clean = o.tiny ? morphClose(bin, w, h, 1) : morphClose(morphOpen(bin, w, h, 1), w, h, 2);

  // 5: components
  const { labels, count } = labelComponents(clean, w, h);

  // 6: features
  const st = Array.from({ length: count + 1 }, () => ({
    area: 0, sw: 0, swx: 0, swy: 0, minx: 1e9, maxx: -1, miny: 1e9, maxy: -1, sx: -1, sy: -1, sS: 0, sV: 0, sH: 0,
  }));
  const hc = (hsv.hMin + hsv.hMax) / 2, hw = Math.max(1, (hsv.hMax - hsv.hMin) / 2);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const L = labels[y * w + x];
      if (!L) continue;
      const s = st[L];
      if (s.sx < 0) { s.sx = x; s.sy = y; }
      s.area++;
      const k = ((ly + y) * IW + lx + x) * 4;
      const r = data[k], g = data[k + 1], b = data[k + 2];
      const c = rgbToHsv(r, g, b);
      // intensity weight = "greenness" → sub-pixel centroid pulled toward sticker core
      const wgt = Math.max(0, g - Math.max(r, b)) / 255 + 0.02;
      s.sw += wgt; s.swx += wgt * (x + 0.5); s.swy += wgt * (y + 0.5);
      s.sS += clamp01((c.s - hsv.sMin) / Math.max(1e-6, 1 - hsv.sMin));
      s.sV += clamp01((c.v - hsv.vMin) / Math.max(1e-6, 1 - hsv.vMin));
      s.sH += clamp01(1 - Math.abs(c.h - hc) / hw);
      if (x < s.minx) s.minx = x; if (x > s.maxx) s.maxx = x;
      if (y < s.miny) s.miny = y; if (y > s.maxy) s.maxy = y;
    }
  }

  const expectedArea = ctx ? Math.PI * (((o.stickerPct || 5) / 100) * ctx.L / 2) ** 2 : null;
  const minAbsArea = o.tiny ? 3 : 12;
  const candidates = [];
  let rejected = { circularity: 0, aspect: 0, size: 0, colour: 0 };
  for (let L = 1; L <= count; L++) {
    const s = st[L];
    if (s.area < minAbsArea) { rejected.size++; continue; }
    const bw = s.maxx - s.minx + 1, bh = s.maxy - s.miny + 1;
    const aspect = bw / bh;
    const codes = traceContour(labels, w, h, L, s.sx, s.sy);
    const f = chainFeatures(codes, s.sx, s.sy);
    const c = {
      id: L,
      x: rx + s.swx / s.sw, y: ry + s.swy / s.sw,
      area: s.area, perimeter: f.perimeter, circularity: f.circularity, aspect,
      bbox: { x: rx + s.minx, y: ry + s.miny, w: bw, h: bh },
      colorScore: 0.4 * (s.sS / s.area) + 0.3 * (s.sV / s.area) + 0.3 * (s.sH / s.area),
    };
    if (expectedArea) {
      const ratio = s.area / expectedArea;
      c.sizeRatio = ratio;
      c.sizeScore = Math.exp(-(Math.log(ratio) ** 2) / (2 * 0.8 * 0.8));
      c.sizeOK = ratio > 0.06 && ratio < 10;
    } else {
      const maxArea = 0.02 * w * h;
      c.sizeScore = 1; c.sizeOK = s.area <= maxArea;
    }
    // Stickers on the curved back (PSIS) or front (ASIS) are seen obliquely in a lateral photo and
    // look like ovals: allow width:height 0.4–2.5 and circularity ≥ 0.5 (a 2.5:1 ellipse ≈ 0.75).
    // blobs of a few pixels have no meaningful contour shape → only size is checked for them
    const tinyBlob = o.tiny && s.area < 25;
    if (tinyBlob) c.circularity = Math.max(c.circularity, 0.75);
    c.reject = !c.sizeOK ? 'size' : (!o.tiny && c.colorScore < MIN_COLOUR) ? 'colour' : tinyBlob ? null : c.circularity < SHAPE.minCirc ? 'circularity' : (aspect < SHAPE.minAspect || aspect > SHAPE.maxAspect) ? 'aspect' : null;
    if (c.reject) { rejected[c.reject]++; }
    c.score = confidenceFor(c, null, o.pairMode ? null : ctx);
    candidates.push(c);
  }

  const valid = candidates.filter(c => !c.reject).sort((a, b) => b.score - a.score);
  if (o.pairMode) {
    const share = bodyPixels ? greenOnBody / bodyPixels : 0;
    return {
      candidates, valid, roi,
      stats: { hsvPixels, maskedOut, components: count, valid: valid.length, rejected, expectedArea, markerColourShare: share },
      clothingMatches: share > CLOTHING_SHARE, ms: now() - t0,
    };
  }
  const top = valid.slice(0, 8);
  // Second chance: if fewer than 3 blobs pass the shape/size filters, consider the rejected green
  // blobs (best score first) before falling back to an estimated position. They are flagged.
  if (top.length < 3) {
    const plausible = c => !ctx || Math.max(...ROLES.map(r => anatomicalScore(c, r, ctx))) >= 0.3;
    const rescue = candidates.filter(c => c.reject && c.reject !== 'colour' && c.area >= 2 * minAbsArea &&
      c.aspect >= 0.25 && c.aspect <= 4 && c.circularity >= 0.35 && (!c.sizeRatio || (c.sizeRatio > 0.03 && c.sizeRatio < 15)) &&
      plausible(c)).sort((a, b) => b.score - a.score);
    for (const c of rescue) { if (top.length >= 3) break; c.rescued = true; top.push(c); }
  }

  // 7–8: best plausible triple
  const warnings = [];
  let best = null;
  if (top.length >= 3) {
    for (let i = 0; i < top.length; i++)
      for (let j = i + 1; j < top.length; j++)
        for (let k = j + 1; k < top.length; k++) {
          const lab = labelTriple([top[i], top[j], top[k]], o.side);
          const probs = configurationProblems(lab, ctx && ctx.L);
          const conf = {};
          let sum = 0;
          for (const r of ROLES) { conf[r] = confidenceFor(lab[r], r, ctx); sum += conf[r]; }
          const score = (sum / 3) * (probs.length ? 0.5 : 1);
          if (!best || score > best.score) best = { lab, conf, probs, score };
        }
  }

  // Share of the body (inside the pelvic ROI) that has the marker colour. Stickers cover < 1 %;
  // a high share means the CLOTHING has the marker colour → colour detection is unreliable.
  const markerColourShare = bodyPixels ? greenOnBody / bodyPixels : 0;
  const clothingMatches = markerColourShare > CLOTHING_SHARE;
  if (clothingMatches) {
    warnings.push(`The clothing has the marker colour (${Math.round(100 * markerColourShare)}% of the pelvic area) — automatic sticker detection is unreliable. Drag each marker onto its sticker, or use stickers of a contrasting colour (Settings → sticker colour).`);
  }

  const markers = {};
  let rejectedTriple = null;
  if (best && best.probs.length) {
    // An implausible triple (e.g. three spots of a printed fabric in a vertical line) is NOT accepted.
    rejectedTriple = best;
    best = null;
    warnings.push('Automatic detection rejected — the green spots found are not anatomically plausible (' + rejectedTriple.probs.join('; ') +
      '). Markers were placed at estimated positions: drag each one onto its sticker.');
  }
  if (best) {
    for (const r of ROLES) {
      const c = best.lab[r];
      markers[r] = { x: c.x, y: c.y, conf: best.conf[r], source: 'auto', candId: c.id };
    }
  } else if (rejectedTriple) {
    for (const r of ROLES) {
      const p = ctx ? estimatedPosition(r, ctx) : fallbackPosition(r, roi, o.side);
      markers[r] = { x: p.x, y: p.y, conf: 0, source: 'estimated' };
    }
  } else {
    // Fewer than 3 stickers: assign found ones to the most plausible roles,
    // estimate the rest from the pose prior (clearly flagged as estimated).
    const assign = assignPartial(top, ctx, o.side);
    for (const r of ROLES) {
      if (assign[r]) {
        const c = assign[r];
        markers[r] = { x: c.x, y: c.y, conf: confidenceFor(c, r, ctx), source: 'auto', candId: c.id };
      } else {
        const p = ctx ? estimatedPosition(r, ctx) : fallbackPosition(r, roi, o.side);
        markers[r] = { x: p.x, y: p.y, conf: 0, source: 'estimated' };
      }
    }
    const missing = ROLES.filter(r => markers[r].source === 'estimated');
    if (missing.length) warnings.push(`Only ${3 - missing.length} marker(s) found — ${missing.join(', ')} placed at an estimated position. Please confirm or drag to the sticker.`);
  }
  // With marker-coloured clothing, a weak detection is more likely fabric than sticker → do not trust it.
  if (clothingMatches) {
    for (const r of ROLES) {
      if (markers[r].source === 'auto' && markers[r].conf < 0.6) {
        const p = ctx ? estimatedPosition(r, ctx) : fallbackPosition(r, roi, o.side);
        markers[r] = { x: p.x, y: p.y, conf: 0, source: 'estimated' };
      }
    }
  }
  for (const r of ROLES) {
    const cand = markers[r].candId ? candidates.find(c => c.id === markers[r].candId) : null;
    if (cand && cand.rescued) {
      markers[r].conf *= 0.75;
      markers[r].rescued = true;
      warnings.push(`${r}: the green blob has an unusual shape/size (${cand.reject}) and was accepted as a second choice — please verify it is the sticker.`);
      continue;
    }
    if (markers[r].source === 'auto' && markers[r].conf < 0.6) warnings.push(`Low confidence for ${r} (${Math.round(markers[r].conf * 100)}%) — please verify.`);
  }

  return {
    markers,
    roi,
    candidates,
    accepted: ROLES.filter(r => markers[r].source === 'auto').length,
    stats: { hsvPixels, maskedOut, components: count, valid: valid.length, rejected, expectedArea, markerColourShare },
    clothingMatches,
    rejectedTriple: rejectedTriple ? rejectedTriple.probs : null,
    warnings,
    ms: now() - t0,
  };
}

/**
 * Low-light colour range used automatically when the standard range finds < 3 stickers.
 * Dark/dim green stickers indoors often have V ≈ 0.2–0.3 (below the default 0.35).
 * Brightness is relaxed, but the hue is restricted to true green (≥ 90°) and the green
 * channel must clearly dominate, so yellow-green clothing prints and dark noise stay out.
 */
export function lowLightHsv(base) {
  if (base.hMin >= 185 || base.hMax < 90) return null; // presets other than green: no green-channel low-light pass
  return {
    hMin: Math.max(base.hMin, 90), hMax: base.hMax,
    sMin: Math.min(base.sMin, 0.3), vMin: Math.min(base.vMin, 0.1),
    minExcess: 8,
  };
}

/**
 * Standard pass, then an automatic low-light pass if not all three stickers were found.
 * The result with more detected stickers wins (ties keep the standard pass).
 */
export function detectMarkersAdaptive(o) {
  const base = { ...DEFAULT_HSV, ...(o.hsv || {}) };
  const r1 = detectMarkers({ ...o, hsv: base });
  r1.pass = 'standard'; r1.hsvUsed = base;
  if (r1.accepted === 3 || r1.clothingMatches) return r1;
  const relaxed = lowLightHsv(base);
  if (!relaxed) return smallPhotoPass(o, base, r1);
  const r2 = detectMarkers({ ...o, hsv: relaxed });
  r2.pass = 'low-light'; r2.hsvUsed = relaxed;
  if (r2.accepted > r1.accepted && !r2.clothingMatches) {
    r2.warnings.unshift(`Dark/dim green stickers detected with the automatic low-light colour pass (V ≥ ${relaxed.vMin}, hue ${relaxed.hMin}–${relaxed.hMax}°). Please verify the marker positions.`);
    r2.firstPass = { accepted: r1.accepted, stats: r1.stats };
    r2.ms += r1.ms;
    return smallPhotoPass(o, base, r2);
  }
  r1.secondPass = { accepted: r2.accepted, stats: r2.stats };
  return smallPhotoPass(o, base, r1);
}

/**
 * Small-photo pass (only for low-resolution photos, o.lowRes, when stickers are still missing):
 * accepts blobs from 3 px and slightly paler green, but only true green hues (≥ 90°) with green
 * clearly dominating, and only when every accepted marker sits where its landmark is expected.
 */
export function smallPhotoPass(o, base, best) {
  if (!o.lowRes || best.accepted === 3 || best.clothingMatches || base.hMin >= 185 || base.hMax < 90) return best;
  // hue capped at 160°: green glitter sticker cores measured 130–160° on clinic photos, while
  // turquoise / teal fabric edges (162–190°) otherwise become tiny false stickers
  const hsv = { hMin: Math.max(base.hMin, 90), hMax: Math.min(base.hMax, 160), sMin: Math.min(base.sMin, 0.2), vMin: Math.min(base.vMin, 0.12), minExcess: 6 };
  const r3 = detectMarkers({ ...o, hsv, tiny: true });
  r3.pass = 'small-photo'; r3.hsvUsed = hsv;
  const ctx = o.pose && o.pose.hip && o.pose.L ? { hip: o.pose.hip, L: o.pose.L, side: o.side } : null;
  const plausible = ROLES.every(r => r3.markers[r].source !== 'auto' || !ctx || anatomicalScore(r3.markers[r], r, ctx) >= 0.25);
  if (r3.accepted > best.accepted && !r3.clothingMatches && plausible) {
    r3.warnings.unshift(`Small/low-resolution photo: tiny stickers were detected with the small-photo pass (from 3 px, S ≥ ${hsv.sMin}, V ≥ ${hsv.vMin}). Please verify every marker position.`);
    for (const r of ROLES) if (r3.markers[r].source === 'auto') r3.markers[r].conf = Math.min(r3.markers[r].conf, 0.59);
    r3.previousPass = { pass: best.pass, accepted: best.accepted };
    r3.ms += best.ms;
    return r3;
  }
  best.smallPhotoPass = { accepted: r3.accepted };
  return best;
}

/**
 * Robust detection: the body outline (segmentation mask) only narrows the search. If the
 * outline is poor (e.g. a browser/GPU returns a shifted or partial mask) it can hide a
 * sticker on the body's edge. When not all three stickers are found with the outline,
 * search again without it and keep the result that finds more stickers (never an
 * implausible one).
 */
export function detectRobust(o) {
  const a = detectMarkersAdaptive(o);
  if (a.accepted === 3 || !o.personMask) return a;
  const b = detectMarkersAdaptive({ ...o, personMask: null });
  if (b.accepted > a.accepted && !b.rejectedTriple && !b.clothingMatches) {
    b.maskFallback = true;
    b.ms += a.ms;
    return b;
  }
  return a;
}

/**
 * Is the body outline trustworthy? The hip and both shoulders found by the body model must
 * lie inside it, and it must cover a sensible share of the photo.
 */
export function maskLooksValid(pm, landmarks, idx = [11, 12, 23, 24]) {
  if (!pm || !landmarks) return false;
  if (!(pm.coverage > 0.01 && pm.coverage < 0.75)) return false;
  let inside = 0, n = 0;
  for (const i of idx) {
    const p = landmarks[i];
    if (!p || p.visibility < 0.3) continue;
    n++;
    const mx = Math.min(pm.width - 1, Math.max(0, Math.round(p.x * pm.sx)));
    const my = Math.min(pm.height - 1, Math.max(0, Math.round(p.y * pm.sy)));
    if (pm.data[my * pm.width + mx]) inside++;
  }
  return n > 0 && inside / n >= 0.75;
}

function assignPartial(cands, ctx, side) {
  const out = {};
  if (!cands.length) return out;
  if (!ctx) {
    // no pose: lowest → GT, others by anterior rule
    const s = [...cands].sort((a, b) => b.y - a.y);
    if (s.length === 1) { out.GT = s[0]; return out; }
    out.GT = s[0];
    const a = anteriorSign(side);
    const other = s[1];
    out[(other.x - s[0].x) * a > 0 ? 'ASIS' : 'PSIS'] = other;
    return out;
  }
  // brute force all injective role assignments, maximise total role confidence
  let best = null;
  const perms = (arr, k) => k === 0 ? [[]] : arr.flatMap((v, i) => perms([...arr.slice(0, i), ...arr.slice(i + 1)], k - 1).map(p => [v, ...p]));
  for (const roles of perms(ROLES, Math.min(cands.length, 3))) {
    let s = 0;
    roles.forEach((r, i) => { s += confidenceFor(cands[i], r, ctx); });
    if (!best || s > best.s) best = { s, roles };
  }
  best.roles.forEach((r, i) => { out[r] = cands[i]; });
  return out;
}

function fallbackPosition(role, roi, side) {
  const a = anteriorSign(side);
  const cx = roi.x + roi.w / 2, cy = roi.y + roi.h / 2, s = Math.min(roi.w, roi.h) * 0.2;
  if (role === 'GT') return { x: cx, y: cy + s };
  if (role === 'ASIS') return { x: cx + a * s, y: cy - s * 0.5 };
  return { x: cx - a * s, y: cy - s * 0.5 };
}

export function clampRect(r, W_, H_) {
  const x = Math.max(0, Math.floor(r.x)), y = Math.max(0, Math.floor(r.y));
  const x2 = Math.min(W_, Math.ceil(r.x + r.w)), y2 = Math.min(H_, Math.ceil(r.y + r.h));
  return { x, y, w: Math.max(1, x2 - x), h: Math.max(1, y2 - y) };
}

/**
 * "Tap a sticker to sample its colour": collect HSV of green-dominant pixels in a
 * disc around (x,y) and propose a tuned range (mean ± 2.5·SD, sensible limits).
 */
export function sampleColor(image, x, y, radius = 6) {
  const hs = [], ss = [], vs = [];
  const r2 = radius * radius;
  for (let dy = -radius; dy <= radius; dy++)
    for (let dx = -radius; dx <= radius; dx++) {
      if (dx * dx + dy * dy > r2) continue;
      const px = Math.round(x + dx), py = Math.round(y + dy);
      if (px < 0 || py < 0 || px >= image.width || py >= image.height) continue;
      const k = (py * image.width + px) * 4;
      const c = rgbToHsv(image.data[k], image.data[k + 1], image.data[k + 2]);
      if (c.s < 0.08) continue; // ignore grey glare / highlights
      hs.push(c.h); ss.push(c.s); vs.push(c.v);
    }
  if (hs.length < 5) return null;
  const m = a => a.reduce((s, v) => s + v, 0) / a.length;
  const sdv = a => { const mm = m(a); return Math.sqrt(a.reduce((s, v) => s + (v - mm) ** 2, 0) / Math.max(1, a.length - 1)); };
  const mh = m(hs), sh = sdv(hs), ms = m(ss), s_s = sdv(ss), mv = m(vs), sv = sdv(vs);
  return {
    mean: { h: mh, s: ms, v: mv }, n: hs.length,
    suggested: {
      hMin: Math.max(0, Math.round(mh - Math.max(12, 2.5 * sh))),
      hMax: Math.min(360, Math.round(mh + Math.max(12, 2.5 * sh))),
      sMin: Math.max(0.12, Math.round((ms - Math.max(0.15, 2.5 * s_s)) * 100) / 100),
      vMin: Math.max(0.12, Math.round((mv - Math.max(0.2, 2.5 * sv)) * 100) / 100),
    },
  };
}

function now() { return (typeof performance !== 'undefined' ? performance : Date).now(); }


/* ------------------------------------------------------------------------ */
/* Front / back photos: two stickers (right + left ASIS, or right + left PSIS) */
/* ------------------------------------------------------------------------ */

/** Roles in a front or back photo: the patient's Right and Left landmark. */
export const PAIR_ROLES = ['R', 'L'];

/**
 * Plausible geometry, relative to the AI hip landmarks:
 *   sep = sticker distance / hip-landmark distance;  sup = height above the hip line / L.
 * ASIS lie about as far apart as the hip landmarks; PSIS are closer together (sacrum).
 */
export const PAIR_PRIOR = {
  front: { sepMin: 0.55, sepMax: 2.6, supMin: -0.35, supMax: 0.7, maxTilt: 15 },
  back: { sepMin: 0.2, sepMax: 1.6, supMin: -0.35, supMax: 0.7, maxTilt: 15 },
};

/** Front photo: patient's right is on the image left. Back photo: patient's right is on the image right. */
export function labelPair(a, b, view) {
  const [left, right] = a.x <= b.x ? [a, b] : [b, a];
  return view === 'front' ? { R: left, L: right } : { R: right, L: left };
}

/** Geometric problems of a candidate pair (empty list = plausible). */
export function pairProblems(R, L, ctx, view) {
  const probs = [];
  const pr = PAIR_PRIOR[view] || PAIR_PRIOR.front;
  const dx = Math.abs(R.x - L.x), dy = R.y - L.y;
  if (dx < 1) { probs.push('stickers are on top of each other'); return probs; }
  const tilt = Math.abs(Math.atan2(dy, dx)) * 180 / Math.PI;
  if (tilt > pr.maxTilt) probs.push(`line between the stickers is tilted ${tilt.toFixed(0)}° (> ${pr.maxTilt}°)`);
  if (ctx && ctx.hipW > 0) {
    const sep = Math.hypot(dx, dy) / ctx.hipW;
    if (sep < pr.sepMin || sep > pr.sepMax) probs.push('distance between the stickers does not fit the pelvis width');
    const sup = (ctx.mid.y - (R.y + L.y) / 2) / ctx.L;
    if (sup < pr.supMin || sup > pr.supMax) probs.push('stickers are not at pelvis height');
    const off = Math.abs((R.x + L.x) / 2 - ctx.mid.x) / ctx.hipW;
    if (off > 0.6) probs.push('stickers are not centred on the body');
  }
  return probs;
}

/** Estimated position (pose prior) of a missing sticker. */
export function pairEstimate(role, ctx, view, roi) {
  if (ctx && ctx.rHip && ctx.lHip) {
    const hip = role === 'R' ? ctx.rHip : ctx.lHip;
    const up = 0.15 * ctx.L;
    if (view === 'front') {
      const out = Math.sign(hip.x - ctx.mid.x) * 0.1 * ctx.hipW;
      return { x: hip.x + out, y: hip.y - up };
    }
    return { x: ctx.mid.x + (hip.x - ctx.mid.x) * 0.55, y: hip.y - up };
  }
  const cx = roi.x + roi.w / 2, cy = roi.y + roi.h * 0.45, d = roi.w * (view === 'front' ? 0.22 : 0.12);
  const rightOnImageLeft = view === 'front';
  return { x: cx + ((role === 'R') === rightOnImageLeft ? -d : d), y: cy };
}

function pairScore(R, L, ctx) {
  let s = (R.score + L.score) / 2;
  const sz = Math.min(R.area, L.area) / Math.max(R.area, L.area);
  s *= 0.75 + 0.25 * Math.sqrt(sz);
  if (ctx && ctx.hipW > 0) {
    const off = Math.abs((R.x + L.x) / 2 - ctx.mid.x) / ctx.hipW;
    s *= Math.exp(-(off * off) / (2 * 0.3 * 0.3));
  }
  return s;
}

/** One colour pass for a pair. */
function detectPairOnce(o, hsv, tiny) {
  const ctx = o.pair && o.pair.mid ? o.pair : null;
  const base = detectMarkers({ ...o, hsv, tiny, pairMode: true, side: 'L', pose: ctx ? { hip: ctx.mid, L: ctx.L } : null });
  const view = o.view === 'back' ? 'back' : 'front';
  let pool = base.valid.slice(0, 10);
  if (pool.length < 2) {
    const minAbs = tiny ? 3 : 12;
    const rescue = base.candidates.filter(c => c.reject && c.reject !== 'colour' && c.area >= 2 * minAbs && c.aspect >= 0.25 && c.aspect <= 4 && c.circularity >= 0.35)
      .sort((a, b) => b.score - a.score);
    for (const c of rescue) { if (pool.length >= 4) break; c.rescued = true; pool.push(c); }
  }
  let best = null, rejectedPair = null;
  for (let i = 0; i < pool.length; i++) {
    for (let j = i + 1; j < pool.length; j++) {
      const lab = labelPair(pool[i], pool[j], view);
      const probs = pairProblems(lab.R, lab.L, ctx, view);
      const sc = pairScore(lab.R, lab.L, ctx);
      if (probs.length) { if (!rejectedPair || sc > rejectedPair.sc) rejectedPair = { lab, probs, sc }; continue; }
      if (!best || sc > best.sc) best = { lab, sc };
    }
  }
  const markers = {}, warnings = [];
  if (best) {
    for (const k of PAIR_ROLES) {
      const c = best.lab[k];
      markers[k] = { x: c.x, y: c.y, conf: Math.min(1, c.score) * (c.rescued ? 0.75 : 1), source: 'auto', candId: c.id };
    }
  } else {
    // at most one sticker can be trusted: keep the best single blob on the side it is closest to
    const single = pool.length ? pool[0] : null;
    let used = null;
    if (single && ctx) {
      const eR = pairEstimate('R', ctx, view, base.roi), eL = pairEstimate('L', ctx, view, base.roi);
      const dR = Math.hypot(single.x - eR.x, single.y - eR.y), dL = Math.hypot(single.x - eL.x, single.y - eL.y);
      if (Math.min(dR, dL) < 0.6 * ctx.hipW) used = dR <= dL ? 'R' : 'L';
    }
    for (const k of PAIR_ROLES) {
      if (k === used) markers[k] = { x: single.x, y: single.y, conf: Math.min(1, single.score) * 0.8, source: 'auto', candId: single.id };
      else { const e = pairEstimate(k, ctx, view, base.roi); markers[k] = { x: e.x, y: e.y, conf: 0, source: 'estimated' }; }
    }
    if (rejectedPair) warnings.push('Two green spots were found but they do not fit the pelvis (' + rejectedPair.probs.join('; ') + '). Drag each marker onto its sticker.');
  }
  const accepted = PAIR_ROLES.filter(k => markers[k].source === 'auto').length;
  return { ...base, markers, accepted, warnings, view };
}

/**
 * Detect the two stickers of a front (ASIS) or back (PSIS) photo.
 * o: as detectMarkers, plus o.view ('front' | 'back') and o.pair = { mid, rHip, lHip, hipW, L } from the pose.
 * Standard colour pass → low-light pass → small-photo pass; with and without the body outline.
 */
export function detectPair(o) {
  const base = { ...DEFAULT_HSV, ...(o.hsv || {}) };
  const passes = [['standard', base, false]];
  const ll = lowLightHsv(base);
  if (ll) passes.push(['low-light', ll, false]);
  if (o.lowRes) passes.push(['small-photo', { hMin: Math.max(base.hMin, 90), hMax: Math.min(base.hMax, 160), sMin: Math.min(base.sMin, 0.2), vMin: Math.min(base.vMin, 0.12), minExcess: 6 }, true]);
  let best = null, ms = 0;
  for (const mask of o.personMask ? [o.personMask, null] : [null]) {
    for (const [name, hsv, tiny] of passes) {
      const r = detectPairOnce({ ...o, personMask: mask }, hsv, tiny);
      ms += r.ms;
      r.pass = name; r.hsvUsed = hsv; r.maskFallback = !!o.personMask && !mask;
      if (r.clothingMatches && name !== 'standard') continue;
      if (!best || r.accepted > best.accepted) best = r;
      if (best.accepted === 2) break;
    }
    if (best && best.accepted === 2) break;
  }
  best.ms = ms;
  if (best.pass === 'low-light') best.warnings.unshift('Dark/dim green stickers detected with the automatic low-light colour pass. Please verify the marker positions.');
  if (best.pass === 'small-photo') {
    best.warnings.unshift('Small/low-resolution photo: tiny stickers were detected with the small-photo pass. Please verify every marker position.');
    for (const k of PAIR_ROLES) if (best.markers[k].source === 'auto') best.markers[k].conf = Math.min(best.markers[k].conf, 0.59);
  }
  if (best.clothingMatches) {
    best.warnings.push(`The clothing has the marker colour (${Math.round(100 * best.stats.markerColourShare)}% of the pelvic area) — check both markers carefully.`);
    for (const k of PAIR_ROLES) {
      if (best.markers[k].source === 'auto' && best.markers[k].conf < 0.6) {
        const e = pairEstimate(k, o.pair && o.pair.mid ? o.pair : null, best.view, best.roi);
        best.markers[k] = { x: e.x, y: e.y, conf: 0, source: 'estimated' };
      }
    }
    best.accepted = PAIR_ROLES.filter(k => best.markers[k].source === 'auto').length;
  }
  const missing = PAIR_ROLES.filter(k => best.markers[k].source === 'estimated');
  if (missing.length) best.warnings.push(`Only ${2 - missing.length} sticker(s) found — ${missing.map(k => (k === 'R' ? 'Right' : 'Left')).join(' and ')} placed at an estimated position. Drag it onto the sticker.`);
  for (const k of PAIR_ROLES) {
    const m = best.markers[k];
    if (m.source === 'auto' && m.conf < 0.6) warnings_push(best, `Low confidence for the ${k === 'R' ? 'right' : 'left'} sticker (${Math.round(m.conf * 100)}%) — please verify.`);
  }
  return best;
}
function warnings_push(r, w) { r.warnings.push(w); }
