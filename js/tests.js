/**
 * tests.js — unit tests for geometry, statistics and marker detection.
 * Runs in the browser (tests.html, or Settings → "Run unit tests") and in Node
 * (`node scripts/run-tests.mjs`). No test framework needed.
 */

import {
  computeAPT, calibratePoints, rotatePoint, round2,
  referenceLineOffset, femurInclination, computeAll, rollFromOrientation,
} from './geometry.js';
import { mean, sd, pearson, blandAltman, icc21, icc21CI, pearsonCI, fInv, tTwoSidedP, semMdc, agreement } from './stats.js';
import { buildValidation, conclude } from './validation.js';
import { parseCSV, recordsFromCSV, mergePlan, recordsFromBackupJSON, recordKey, BACKUP_FORMAT } from './backup.js';
import { toCSV } from './export.js';
import { buildPatients, nextPatientId } from './patients.js';
import { COLOUR_PRESETS, detectRobust, maskLooksValid, detectPair, labelPair } from './markers.js';
import { computeAlignment, computeAlign, higherSide } from './geometry.js';
import { detectMarkers, detectMarkersAdaptive, rgbToHsv, labelComponents, traceContour, chainFeatures, sampleColor } from './markers.js';

const approx = (a, b, tol) => Math.abs(a - b) <= tol;
const f = v => (Number.isFinite(v) ? v.toFixed(3) : String(v));
const ROLES_ = ['ASIS', 'PSIS', 'GT'];

export function runTests() {
  const results = [];
  const t = (name, fn) => {
    try {
      const r = fn();
      const pass = r === true || (r && r.pass);
      results.push({ name, pass: !!pass, detail: r && r.detail !== undefined ? r.detail : '' });
    } catch (e) {
      results.push({ name, pass: false, detail: 'Exception: ' + e.message });
    }
  };
  const check = (cond, detail) => ({ pass: cond, detail });

  /* ---------------- Geometry ---------------- */
  t('Horizontal ASIS–PSIS → 0.00°', () => {
    const v = computeAPT({ x: 100, y: 500 }, { x: 300, y: 500 });
    return check(round2(v) === 0, `got ${v.toFixed(4)}`);
  });
  t('ASIS 10 px lower over 100 px → +5.71°', () => {
    const v = computeAPT({ x: 100, y: 510 }, { x: 200, y: 500 });
    return check(round2(v) === 5.71, `got ${v.toFixed(4)}`);
  });
  t('ASIS higher than PSIS → negative (posterior tilt)', () => {
    const v = computeAPT({ x: 100, y: 490 }, { x: 200, y: 500 });
    return check(v < 0 && round2(v) === -5.71, `got ${v.toFixed(4)}`);
  });
  t('Left vs Right Lateral give the same sign for the same anatomical tilt', () => {
    // Left Lateral: anterior = image left; Right Lateral: mirrored, anterior = image right
    const L = computeAPT({ x: 100, y: 520 }, { x: 300, y: 500 });
    const R = computeAPT({ x: 900, y: 520 }, { x: 700, y: 500 });
    return check(L > 0 && R > 0 && approx(L, R, 1e-12), `L=${L.toFixed(4)} R=${R.toFixed(4)}`);
  });
  t('Calibration removes a known 3.00° tripod tilt', () => {
    const W = 2000, H = 3000, true_ = 12;
    // true anatomy: ASIS lower than PSIS by 12° (Left Lateral)
    const psis = { x: 1100, y: 1400 };
    const asis = { x: 1100 - 200 * Math.cos(true_ / 57.29577951308232), y: 1400 + 200 * Math.sin(true_ / 57.29577951308232) };
    const gt = { x: 1050, y: 1600 };
    const tilt = 3; // camera rolled → whole scene rotated 3° clockwise in the image
    const c = { x: W / 2, y: H / 2 };
    const seen = { ASIS: rotatePoint(asis, c, tilt), PSIS: rotatePoint(psis, c, tilt), GT: rotatePoint(gt, c, tilt) };
    const raw = computeAPT(seen.ASIS, seen.PSIS);
    const cal = calibratePoints(seen, tilt, W, H);
    const fixed = computeAPT(cal.ASIS, cal.PSIS);
    return check(approx(fixed, true_, 1e-9) && !approx(raw, true_, 1), `raw=${raw.toFixed(3)} calibrated=${fixed.toFixed(6)}`);
  });
  t('Reference line → calibration offset (horizontal and plumb)', () => {
    const h = referenceLineOffset({ x: 0, y: 0 }, { x: 100, y: Math.tan(2 / 57.29577951308232) * 100 }, 'horizontal');
    // a plumb line that appears rotated 2° clockwise: direction (−sin2°, cos2°)
    const s = Math.sin(2 / 57.29577951308232), co = Math.cos(2 / 57.29577951308232);
    const p = referenceLineOffset({ x: 500, y: 100 }, { x: 500 - 800 * s, y: 100 + 800 * co }, 'plumb');
    const p2 = referenceLineOffset({ x: 500 - 800 * s, y: 100 + 800 * co }, { x: 500, y: 100 }, 'plumb'); // endpoint order irrelevant
    return check(approx(h, 2, 1e-9) && approx(p, 2, 1e-9) && approx(p2, 2, 1e-9), `h=${h} p=${p} p2=${p2}`);
  });
  t('Device roll (upright phone rotated 1.5° CCW) → +1.50° offset', () => {
    // Upright phone (R = Rx(90°)) then rotated r about the screen normal: R = Rx(90°)·Rz(r).
    // Its W3C Z-X'-Y'' Euler angles are β = 90° − r, γ = −90°  (world-up in device = (sin r, cos r, 0)).
    const v = rollFromOrientation(90, 0);
    const r = rollFromOrientation(90 - 1.5, -90);
    const rn = rollFromOrientation(90 - 1.5, 90); // rotated clockwise instead
    return check(approx(v, 0, 1e-9) && approx(r, 1.5, 1e-9) && approx(rn, -1.5, 1e-9), `upright=${v.toFixed(3)} ccw=${r.toFixed(3)} cw=${rn.toFixed(3)}`);
  });
  t('APECS case 1: ASIS(477,1130) PSIS(677,1024) → 27.9° ± 0.5 (APECS 27°)', () => {
    const v = computeAPT({ x: 477, y: 1130 }, { x: 677, y: 1024 });
    return check(approx(v, 27.9, 0.5), `got ${v.toFixed(2)}`);
  });
  t('APECS case 2: ASIS(517,1093) PSIS(705,1031) → 18.2° ± 0.5 (APECS 18°)', () => {
    const v = computeAPT({ x: 517, y: 1093 }, { x: 705, y: 1031 });
    return check(approx(v, 18.2, 0.5), `got ${v.toFixed(2)}`);
  });
  t('APECS case 3: ASIS(573,1190) PSIS(798,1128) → 15.4° ± 0.5', () => {
    const v = computeAPT({ x: 573, y: 1190 }, { x: 798, y: 1128 });
    return check(approx(v, 15.4, 0.5), `got ${v.toFixed(2)}`);
  });
  t('Femur inclination: knee straight below GT → 0°, anterior knee → positive', () => {
    const a = femurInclination({ x: 500, y: 500 }, { x: 500, y: 900 }, 'L');
    const b = femurInclination({ x: 500, y: 500 }, { x: 450, y: 900 }, 'L'); // left lateral: anterior = left
    const c = femurInclination({ x: 500, y: 500 }, { x: 550, y: 900 }, 'R');
    return check(approx(a, 0, 1e-9) && b > 0 && approx(b, c, 1e-9), `a=${a} b=${b.toFixed(3)} c=${c.toFixed(3)}`);
  });
  t('computeAll integer APT and interpretation', () => {
    const r = computeAll({ markers: { ASIS: { x: 477, y: 1130 }, PSIS: { x: 677, y: 1024 }, GT: { x: 600, y: 1300 } }, calDeg: 0, width: 1000, height: 2000, side: 'L' });
    return check(r.aptInteger === 28 && /Anterior/.test(r.interpretation), `int=${r.aptInteger}`);
  });

  /* ---------------- Statistics ---------------- */
  t('mean / SD', () => check(mean([2, 4, 4, 4, 5, 5, 7, 9]) === 5 && approx(sd([2, 4, 4, 4, 5, 5, 7, 9]), 2.13809, 1e-4), ''));
  t('Pearson r on known data → 0.7746', () => {
    const r = pearson([1, 2, 3, 4, 5], [2, 4, 5, 4, 5]);
    return check(approx(r, 0.774597, 1e-5), `got ${r.toFixed(6)}`);
  });
  t('Bland–Altman bias −0.25, LoA −1.23 … +0.73', () => {
    const b = blandAltman([1, 2, 3, 4], [1.5, 2.5, 2.5, 4.5]);
    return check(approx(b.bias, -0.25, 1e-12) && approx(b.sdDiff, 0.5, 1e-12) && approx(b.loaLow, -1.23, 1e-9) && approx(b.loaHigh, 0.73, 1e-9),
      `bias=${b.bias} sd=${b.sdDiff} LoA=[${b.loaLow.toFixed(3)}, ${b.loaHigh.toFixed(3)}]`);
  });
  t('ICC(2,1) Shrout & Fleiss (1979) dataset → 0.29', () => {
    const d = [[9, 2, 5, 8], [6, 1, 3, 2], [8, 4, 6, 8], [7, 1, 2, 6], [10, 5, 6, 9], [6, 2, 4, 7]];
    const v = icc21(d);
    return check(approx(v, 0.29, 0.005), `got ${v.toFixed(4)}`);
  });
  t('ICC(2,1) perfect agreement → 1, constant offset → < 1', () => {
    const a = [10, 12, 15, 20, 8];
    const p = icc21(a.map(v => [v, v]));
    const o = icc21(a.map(v => [v, v + 3]));
    return check(approx(p, 1, 1e-12) && o < 1 && o > 0.5, `perfect=${p} offset=${o.toFixed(4)}`);
  });

  t('F quantile & t p-value match scipy (5.1262, 0.009492)', () => {
    const f = fInv(0.975, 5, 7.3), p = tTwoSidedP(3.2, 10);
    return check(approx(f, 5.12615787514553, 1e-6) && approx(p, 0.009491695795303836, 1e-9), `F=${f.toFixed(6)} p=${p.toFixed(8)}`);
  });
  t('ICC(2,1) 95% CI — Shrout & Fleiss data → 0.290 [0.019, 0.761] (= R irr / pingouin)', () => {
    const r = icc21CI([[9, 2, 5, 8], [6, 1, 3, 2], [8, 4, 6, 8], [7, 1, 2, 6], [10, 5, 6, 9], [6, 2, 4, 7]]);
    return check(approx(r.icc, 0.2897637795275592, 1e-9) && approx(r.lo, 0.018786513374712027, 1e-5) && approx(r.hi, 0.7610843696489529, 1e-5),
      `ICC ${r.icc.toFixed(4)} [${r.lo.toFixed(4)}, ${r.hi.toFixed(4)}]`);
  });
  const A = [10.2, 12.5, 15.1, 20.3, 8.4, 13.3, 11.0, 17.8], B = [11.0, 12.0, 16.4, 19.1, 9.0, 14.5, 10.2, 18.9];
  t('ICC(2,1) 95% CI — two methods → 0.969 [0.868, 0.994] (= pingouin)', () => {
    const r = icc21CI(A.map((v, i) => [v, B[i]]));
    return check(approx(r.icc, 0.9694424049948498, 1e-9) && approx(r.lo, 0.8680455273102488, 1e-5) && approx(r.hi, 0.9936930686609325, 1e-5),
      `ICC ${r.icc.toFixed(4)} [${r.lo.toFixed(4)}, ${r.hi.toFixed(4)}]`);
  });
  t('Pearson r 95% CI & p → 0.9688 [0.832, 0.995], p = 0.0000745 (= scipy)', () => {
    const r = pearsonCI(A, B);
    return check(approx(r.r, 0.968753807673342, 1e-9) && approx(r.lo, 0.8321510029747767, 1e-6) && approx(r.hi, 0.9945160758873665, 1e-6) && approx(r.p, 7.448996154657022e-05, 1e-8),
      `r ${r.r.toFixed(4)} [${r.lo.toFixed(4)}, ${r.hi.toFixed(4)}] p=${r.p.toExponential(3)}`);
  });
  t('SEM = SD·√(1−ICC), MDC95 = 1.96·√2·SEM', () => {
    const s = semMdc([1, 2, 3, 4], [1, 2, 3, 4], 0.91);
    const sdp = sd([1, 2, 3, 4, 1, 2, 3, 4]);
    return check(approx(s.sem, sdp * 0.3, 1e-12) && approx(s.mdc95, 1.96 * Math.SQRT2 * sdp * 0.3, 1e-12), `SEM ${s.sem.toFixed(4)} MDC ${s.mdc95.toFixed(4)}`);
  });
  t('agreement() combines bias, LoA, ICC, r, SEM, MDC', () => {
    const g = agreement(A, B);
    return check(g.n === 8 && g.iccLabel === 'excellent' && Number.isFinite(g.mdc95) && approx(g.bias, mean(A) - mean(B), 1e-12), `ICC ${g.icc.toFixed(3)} ${g.iccLabel}, bias ${g.bias.toFixed(3)}, MDC ${g.mdc95.toFixed(3)}`);
  });

  t('Validation report: pairs Trial 1 with APECS, Trial 1 vs Trial 2 for retest, detection rate', () => {
    const rec = (id, trial, apt, apecs, status, ts) => ({ Patient_ID: id, Session: 'Pre', Trial: trial, Calibrated_APT_Deg: apt, Full: { apt },
      APECS_APT_Deg: apecs, Inclinometer_APT_Deg: '', Detection_Status: status, Timestamp: ts, ASIS_Conf: 0.9, PSIS_Conf: 0.8, GT_Conf: 0.9 });
    const R = [];
    A.forEach((v, i) => {
      R.push(rec('P' + i, 1, v, B[i], i === 0 ? 'Manually Adjusted (ASIS)' : 'Auto-Detected', '2026-01-0' + (i + 1)));
      R.push(rec('P' + i, 2, v + (i % 2 ? 0.4 : -0.3), '', 'Auto-Detected', '2026-01-1' + (i + 1)));
    });
    R.push(rec('P0', 1, 99, '', 'Auto-Detected', '2025-12-01')); // older duplicate Trial 1 → ignored
    const v = buildValidation(R, { loaLimit: 3, target: 30 });
    const ap = v.pairs[0];
    return check(ap.stats.n === 8 && Math.abs(ap.stats.icc - 0.9694424049948498) < 1e-9 && v.reliability.stats.n === 8 &&
      v.reliability.stats.icc > 0.99 && v.detection.n === 17 && v.detection.adjusted === 1 && /early estimate/.test(ap.stage.text) && ap.verdict.light === 'amber',
      `APECS n=${ap.stats.n} ICC=${f(ap.stats.icc)}; retest n=${v.reliability.stats.n} ICC=${f(v.reliability.stats.icc)}; auto ${v.detection.auto}/${v.detection.n}; ${ap.verdict.text}`);
  });

  t('Validity with ONE patient: difference, % within limit shown; ICC waits for n ≥ 3', () => {
    const v = buildValidation([{ Patient_ID: 'P001', Session: 'Pre', Trial: 1, Calibrated_APT_Deg: 13.71, Full: { apt: 13.71 }, APECS_APT_Deg: 14, Timestamp: '2026-01-01', Detection_Status: 'Auto-Detected' }], { loaLimit: 3, target: 30 });
    const s = v.pairs[0].stats;
    return check(s.n === 1 && Math.abs(s.bias + 0.29) < 1e-9 && s.withinN === 1 && s.withinPct === 100 && s.icc === undefined,
      `n=${s.n} bias=${s.bias.toFixed(2)} within=${s.withinN}/${s.n}`);
  });
  t('Traffic light: grey < 3, amber (good but n < 10), green (n ≥ 10, CI ≥ 0.75, LoA ok), red (poor ICC or wide LoA)', () => {
    const base = { icc: 0.95, iccLo: 0.85, iccHi: 0.98, loaLow: -1.5, loaHigh: 1.8 };
    const g = conclude({ n: 2 }, 3).light, a1 = conclude({ ...base, n: 8 }, 3).light, gr = conclude({ ...base, n: 30 }, 3).light;
    const a2 = conclude({ ...base, n: 30, iccLo: 0.7 }, 3).light, r1 = conclude({ ...base, n: 30, icc: 0.6, iccLo: 0.3 }, 3).light;
    const r2 = conclude({ ...base, n: 30, loaHigh: 4.2 }, 3).light, strict = conclude({ ...base, n: 30 }, 3, 0.9).light;
    return check(g === 'grey' && a1 === 'amber' && gr === 'green' && a2 === 'amber' && r1 === 'red' && r2 === 'red' && strict === 'amber',
      [g, a1, gr, a2, r1, r2, strict].join(', '));
  });
  t('Patient registry: numbering by first visit, name, APECS diff, retest diff, Pre→Post change', () => {
    const r = (id, name, sess, trial, apt, apecs, ts) => ({ Patient_ID: id, Patient_Name: name, Session: sess, Trial: trial, Calibrated_APT_Deg: apt, Full: { apt }, APECS_APT_Deg: apecs, Timestamp: ts, Side: 'Left Lateral' });
    const P = buildPatients([
      r('P002', 'Sara', 'Pre', 1, 14, 13, '2026-01-02'),
      r('P001', 'Ayesha', 'Pre', 1, 18.5, 18, '2026-01-01'),
      r('P001', '', 'Pre', 2, 17.9, '', '2026-01-01T01'),
      r('p001 ', 'Ayesha K', 'Post', 1, 12.0, 12, '2026-02-01'),
    ], { loaLimit: 3, mdc95: 2 });
    const a = P[0];
    return check(P.length === 2 && a.serial === 1 && a.id === 'P001' && a.name === 'Ayesha K' && Math.abs(a.sessions.Pre.diffApecs - 0.5) < 1e-9 &&
      Math.abs(a.sessions.Pre.diffRetest + 0.6) < 1e-9 && a.sessions.Pre.retestWithin === true && Math.abs(a.change + 6.5) < 1e-9 && a.realChange === true &&
      P[1].serial === 2 && nextPatientId([{ Patient_ID: 'P009' }, { Patient_ID: 'x' }]) === 'P010',
      `#${a.serial} ${a.name}: APECS diff ${a.sessions.Pre.diffApecs}, retest ${a.sessions.Pre.diffRetest.toFixed(2)}, change ${a.change}`);
  });

  t('CSV parser: quotes, commas, escaped quotes, CRLF, BOM', () => {
    const rows = parseCSV('﻿a,b,c\r\n1,"x, y","he said ""hi"" ok"\r\n2,,z\r\n');
    return check(rows.length === 2 && rows[0].b === 'x, y' && rows[0].c === 'he said "hi" ok' && rows[1].b === '' && rows[1].c === 'z', JSON.stringify(rows));
  });
  t('Restore from an app CSV export: round trip keeps values, trial and names', () => {
    const rec = { Patient_ID: 'P007', Patient_Name: 'Sara, K', Session: 'Pre', Side: 'Left Lateral', ASIS_X: 500.25, ASIS_Y: 900.5, PSIS_X: 700, PSIS_Y: 860, GT_X: 600, GT_Y: 1100,
      Calibration_Deg: 1.5, Calibrated_APT_Deg: 12.34, Detection_Status: 'Manually Adjusted (ASIS,GT)', Timestamp: '2026-11-29T10:00:00+05:00', APECS_APT_Deg: 12, Trial: 2 };
    const csv = toCSV([rec], { names: true });
    const back = recordsFromCSV(csv)[0];
    return check(back.Patient_ID === 'P007' && back.Patient_Name === 'Sara, K' && back.Calibrated_APT_Deg === 12.34 && back.Full.apt === 12.34 && back.Trial === 2 &&
      back.APECS_APT_Deg === 12 && back.Detection_Status === 'Manually Adjusted (ASIS,GT)' && back.Full.markers.ASIS.x === 500.25 && recordKey(back) === recordKey(rec),
      `${back.Patient_ID} ${back.Patient_Name} APT ${back.Calibrated_APT_Deg} trial ${back.Trial}`);
  });
  t('Restore skips duplicates; rejects foreign files', () => {
    const a = { Patient_ID: 'P1', Session: 'Pre', Trial: 1, Timestamp: 't1' }, b = { Patient_ID: 'p1 ', Session: 'Pre', Trial: 1, Timestamp: 't1' }, c = { Patient_ID: 'P1', Session: 'Pre', Trial: 2, Timestamp: 't1' };
    const plan = mergePlan([a], [b, c, c]);
    let bad1 = false, bad2 = false;
    try { recordsFromCSV('x,y\n1,2'); } catch { bad1 = true; }
    try { recordsFromBackupJSON('{"format":"other","records":[]}'); } catch { bad2 = true; }
    const ok = recordsFromBackupJSON(JSON.stringify({ format: BACKUP_FORMAT, records: [{ id: 5, Patient_ID: 'P9' }] }));
    return check(plan.add.length === 1 && plan.skipped.length === 2 && bad1 && bad2 && ok.length === 1 && ok[0].id === undefined,
      `add ${plan.add.length}, skipped ${plan.skipped.length}`);
  });

  /* ---------------- Computer vision ---------------- */
  t('RGB→HSV pure green = 120°, 1, 1', () => {
    const c = rgbToHsv(0, 255, 0);
    return check(c.h === 120 && c.s === 1 && c.v === 1, JSON.stringify(c));
  });
  t('Contour circularity: disc ≈ 1, thin bar < 0.6', () => {
    const w = 80, h = 80;
    const disc = new Uint8Array(w * h), bar = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if ((x + 0.5 - 40) ** 2 + (y + 0.5 - 40) ** 2 <= 15 * 15) disc[y * w + x] = 1;
      if (x >= 10 && x < 70 && y >= 38 && y < 42) bar[y * w + x] = 1;
    }
    const f = (bin) => {
      const { labels } = labelComponents(bin, w, h);
      let sx = -1, sy = -1;
      for (let i = 0; i < labels.length; i++) if (labels[i]) { sx = i % w; sy = (i / w) | 0; break; }
      return chainFeatures(traceContour(labels, w, h, 1, sx, sy), sx, sy).circularity;
    };
    const cd = f(disc), cb = f(bar);
    return check(cd > 0.9 && cb < 0.6, `disc=${cd.toFixed(3)} bar=${cb.toFixed(3)}`);
  });

  const scene = (side, opts = {}) => synthScene(side, opts);
  t('Detector: finds & labels 3 stickers (Left Lateral), sub-pixel centroids', () => {
    const s = scene('L');
    const r = detectMarkers({ image: s.image, roi: s.roi, personMask: s.mask, side: 'L', pose: s.pose, stickerPct: 5 });
    const errs = ['ASIS', 'PSIS', 'GT'].map(k => Math.hypot(r.markers[k].x - s.truth[k].x, r.markers[k].y - s.truth[k].y));
    const ok = errs.every(e => e < 0.15) && ['ASIS', 'PSIS', 'GT'].every(k => r.markers[k].source === 'auto');
    return check(ok, `errors px: ${errs.map(e => e.toFixed(3)).join(', ')}; conf: ${['ASIS', 'PSIS', 'GT'].map(k => r.markers[k].conf.toFixed(2)).join(', ')}`);
  });
  t('Detector: background green & non-circular blobs are rejected', () => {
    const s = scene('L');
    const r = detectMarkers({ image: s.image, roi: s.roi, personMask: s.mask, side: 'L', pose: s.pose, stickerPct: 5 });
    const ids = new Set(['ASIS', 'PSIS', 'GT'].map(k => r.markers[k].candId));
    const plantPicked = r.candidates.some(c => ids.has(c.id) && Math.hypot(c.x - 130, c.y - 420) < 20);
    return check(!plantPicked && r.stats.maskedOut > 0 && r.stats.rejected.circularity + r.stats.rejected.aspect + r.stats.rejected.size >= 1,
      `maskedOut=${r.stats.maskedOut} rejected=${JSON.stringify(r.stats.rejected)}`);
  });
  t('Detector: Right Lateral (mirrored) labels ASIS on the image right', () => {
    const s = scene('R');
    const r = detectMarkers({ image: s.image, roi: s.roi, personMask: s.mask, side: 'R', pose: s.pose, stickerPct: 5 });
    const ok = ['ASIS', 'PSIS', 'GT'].every(k => Math.hypot(r.markers[k].x - s.truth[k].x, r.markers[k].y - s.truth[k].y) < 0.2);
    const aptL = computeAPT(scene('L').truth.ASIS, scene('L').truth.PSIS);
    const aptR = computeAPT(r.markers.ASIS, r.markers.PSIS);
    return check(ok && approx(aptL, aptR, 0.05), `APT L=${aptL.toFixed(2)} R=${aptR.toFixed(2)}`);
  });
  t('Detector: missing sticker → estimated & flagged', () => {
    const s = scene('L', { omit: 'PSIS' });
    const r = detectMarkers({ image: s.image, roi: s.roi, personMask: s.mask, side: 'L', pose: s.pose, stickerPct: 5 });
    return check(r.markers.PSIS.source === 'estimated' && r.markers.ASIS.source === 'auto' && r.markers.GT.source === 'auto' && r.warnings.length > 0,
      `sources: ${['ASIS', 'PSIS', 'GT'].map(k => k + '=' + r.markers[k].source).join(' ')}`);
  });
  t('Detector on an ROI crop (origin offset) = detector on the full image', () => {
    const s = scene('L');
    const full = detectMarkers({ image: s.image, roi: s.roi, personMask: s.mask, side: 'L', pose: s.pose, stickerPct: 5 });
    const { x, y, w, h } = s.roi;
    const crop = new Uint8ClampedArray(w * h * 4);
    for (let r = 0; r < h; r++) crop.set(s.image.data.subarray(((y + r) * s.image.width + x) * 4, ((y + r) * s.image.width + x + w) * 4), r * w * 4);
    const part = detectMarkers({ image: { width: w, height: h, data: crop }, origin: { x, y }, roi: s.roi, personMask: s.mask, side: 'L', pose: s.pose, stickerPct: 5 });
    const d = Math.max(...['ASIS', 'PSIS', 'GT'].map(k => Math.hypot(full.markers[k].x - part.markers[k].x, full.markers[k].y - part.markers[k].y)));
    return check(d < 1e-9, `max diff ${d}`);
  });
  t('Dark green stickers (measured from a real indoor photo: H≈140°, S≈0.7, V≈0.25) → found by low-light pass', () => {
    const s = synthScene('L', { color: [19, 64, 41], print: true });
    const std = detectMarkers({ image: s.image, roi: s.roi, personMask: s.mask, side: 'L', pose: s.pose, stickerPct: 5 });
    const r = detectMarkersAdaptive({ image: s.image, roi: s.roi, personMask: s.mask, side: 'L', pose: s.pose, stickerPct: 5 });
    const errs = ['ASIS', 'PSIS', 'GT'].map(k => Math.hypot(r.markers[k].x - s.truth[k].x, r.markers[k].y - s.truth[k].y));
    return check(std.accepted < 3 && r.pass === 'low-light' && r.accepted === 3 && errs.every(e => e < 0.3),
      `standard found ${std.accepted}, adaptive found ${r.accepted} (${r.pass}); errors ${errs.map(e => e.toFixed(2)).join(', ')}`);
  });
  t('Low-light pass ignores yellow-green clothing print (hue ≈ 65°)', () => {
    const s = synthScene('L', { omit: 'ALL', print: true });
    const r = detectMarkersAdaptive({ image: s.image, roi: s.roi, personMask: s.mask, side: 'L', pose: s.pose, stickerPct: 5 });
    return check(r.accepted === 0, `accepted ${r.accepted}`);
  });
  t('Foreshortened PSIS sticker (oval 2.2:1, seen obliquely on the curved back) is detected', () => {
    const s = synthScene('L', { ovalPsis: 2.2 });
    const r = detectMarkers({ image: s.image, roi: s.roi, personMask: s.mask, side: 'L', pose: s.pose, stickerPct: 5 });
    const e = Math.hypot(r.markers.PSIS.x - s.truth.PSIS.x, r.markers.PSIS.y - s.truth.PSIS.y);
    return check(r.markers.PSIS.source === 'auto' && !r.markers.PSIS.rescued && e < 0.3, `PSIS ${r.markers.PSIS.source}, error ${e.toFixed(2)} px, conf ${Math.round(r.markers.PSIS.conf * 100)}%`);
  });
  t('Second chance: a very elongated sticker (3.5:1) is used instead of an estimated position, and flagged', () => {
    const s = synthScene('L', { ovalPsis: 3.5 });
    const r = detectMarkers({ image: s.image, roi: s.roi, personMask: s.mask, side: 'L', pose: s.pose, stickerPct: 5 });
    const e = Math.hypot(r.markers.PSIS.x - s.truth.PSIS.x, r.markers.PSIS.y - s.truth.PSIS.y);
    return check(r.markers.PSIS.source === 'auto' && r.markers.PSIS.rescued === true && e < 0.5 && r.warnings.some(w => /second choice/.test(w)),
      `PSIS ${r.markers.PSIS.source}, rescued ${r.markers.PSIS.rescued}, error ${e.toFixed(2)} px`);
  });
  t('Implausible triple (3 green spots of a print in a vertical line) is rejected → estimated, not "auto"', () => {
    const s = synthScene('L', { omit: 'ALL', spots: [[430, 300], [436, 380], [442, 470]] });
    const r = detectMarkers({ image: s.image, roi: s.roi, personMask: s.mask, side: 'L', pose: s.pose, stickerPct: 5 });
    return check(ROLES_.every(k => r.markers[k].source === 'estimated') && r.rejectedTriple && r.accepted === 0,
      `sources ${ROLES_.map(k => r.markers[k].source).join(',')}; reasons: ${(r.rejectedTriple || []).join('; ')}`);
  });
  t('Green clothing is recognised and stops the low-light pass; real stickers still found', () => {
    const s = synthScene('L', { greenCloth: true });
    const r = detectMarkersAdaptive({ image: s.image, roi: s.roi, personMask: s.mask, side: 'L', pose: s.pose, stickerPct: 5 });
    return check(r.clothingMatches === true && r.pass === 'standard' && r.warnings.some(w => /clothing has the marker colour/.test(w)),
      `share ${(100 * r.stats.markerColourShare).toFixed(1)}%, pass ${r.pass}, accepted ${r.accepted}`);
  });
  t('Sticker colour presets: pink stickers detected with the pink preset', () => {
    const s = synthScene('L', { color: [235, 60, 170] });
    const r = detectMarkersAdaptive({ image: s.image, roi: s.roi, personMask: s.mask, side: 'L', pose: s.pose, stickerPct: 5, hsv: COLOUR_PRESETS.pink });
    const errs = ROLES_.map(k => Math.hypot(r.markers[k].x - s.truth[k].x, r.markers[k].y - s.truth[k].y));
    return check(r.accepted === 3 && errs.every(e => e < 0.3), `accepted ${r.accepted}; errors ${errs.map(e => e.toFixed(2)).join(', ')}`);
  });
  t('Small photo: a 3×3 px washed-out sticker (measured from a WhatsApp photo) is found only by the small-photo pass', () => {
    const s = synthScene('L', { omit: 'ASIS' });
    // paint a tiny, pale, dark-green ASIS sticker (H≈130°, S≈0.35, V≈0.2) like the real 524×1040 photo
    const W = s.image.width, d = s.image.data;
    for (let y = 399; y < 402; y++) for (let x = 329; x < 332; x++) { const k = (y * W + x) * 4; d[k] = 34; d[k + 1] = 52; d[k + 2] = 40; }
    const o = { image: s.image, roi: s.roi, personMask: s.mask, side: 'L', pose: s.pose, stickerPct: 5 };
    const normal = detectMarkersAdaptive(o);
    const small = detectMarkersAdaptive({ ...o, lowRes: true });
    const e = Math.hypot(small.markers.ASIS.x - 330.5, small.markers.ASIS.y - 400.5);
    return check(normal.markers.ASIS.source === 'estimated' && small.pass === 'small-photo' && small.markers.ASIS.source === 'auto' && e < 1.5 && small.markers.ASIS.conf < 0.6,
      `normal: ASIS ${normal.markers.ASIS.source}; small-photo: ASIS ${small.markers.ASIS.source} (error ${e.toFixed(2)} px, conf ${Math.round(small.markers.ASIS.conf * 100)}%)`);
  });
  t('Weak/pale green print spots (colour strength < 0.25) are not taken as stickers', () => {
    const s = synthScene('L', { omit: 'PSIS', spots: [] });
    const W = s.image.width, d = s.image.data;
    const paint = (cx, cy, r, rgb) => { for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) { const k = (y * W + x) * 4; d[k] = rgb[0]; d[k + 1] = rgb[1]; d[k + 2] = rgb[2]; } };
    paint(505, 372, 7, [93, 102, 65]); // dull olive-green where PSIS would be (hue ≈ 75°, S 0.36, V 0.40) → weak colour
    const r = detectMarkers({ image: s.image, roi: s.roi, personMask: s.mask, side: 'L', pose: s.pose, stickerPct: 5 });
    return check(r.markers.PSIS.source === 'estimated' && r.markers.ASIS.source === 'auto' && r.markers.GT.source === 'auto' && r.stats.rejected.colour >= 1,
      `PSIS ${r.markers.PSIS.source}; rejected ${JSON.stringify(r.stats.rejected)}`);
  });
  t('Poor body outline that hides a sticker → search again without it (all 3 found)', () => {
    const s = synthScene('L');
    // outline shifted to the right: the ASIS sticker (front) falls outside it
    const bad = { ...s.mask, data: s.mask.data.map((v, i) => ((i % s.mask.width) * 2 < 360 ? 0 : v)) };
    const withBad = detectMarkersAdaptive({ image: s.image, roi: s.roi, personMask: bad, side: 'L', pose: s.pose, stickerPct: 5 });
    const robust = detectRobust({ image: s.image, roi: s.roi, personMask: bad, side: 'L', pose: s.pose, stickerPct: 5 });
    const e = Math.hypot(robust.markers.ASIS.x - s.truth.ASIS.x, robust.markers.ASIS.y - s.truth.ASIS.y);
    return check(withBad.accepted < 3 && robust.accepted === 3 && robust.maskFallback === true && e < 0.3,
      `with poor outline ${withBad.accepted}/3, robust ${robust.accepted}/3 (ASIS error ${e.toFixed(2)} px)`);
  });
  t('Outline check: body points inside → valid; shifted outline → invalid', () => {
    const s = synthScene('L');
    const lm = []; lm[11] = { x: 400, y: 200, visibility: 1 }; lm[12] = { x: 420, y: 200, visibility: 1 }; lm[23] = { x: 430, y: 460, visibility: 1 }; lm[24] = { x: 450, y: 460, visibility: 1 };
    const pm = { ...s.mask, coverage: 0.4 };
    const shifted = { ...pm, data: pm.data.map((v, i) => ((i % pm.width) * 2 < 700 ? 0 : v)) };
    return check(maskLooksValid(pm, lm) === true && maskLooksValid(shifted, lm) === false, 'ok');
  });
  t('Colour sampling suggests a range containing the sticker hue', () => {
    const s = scene('L');
    const c = sampleColor(s.image, s.truth.GT.x, s.truth.GT.y, 5);
    return check(c && c.suggested.hMin < c.mean.h && c.suggested.hMax > c.mean.h, c ? JSON.stringify(c.suggested) : 'null');
  });


  /* ---------------- Frontal alignment (ASIS / PSIS) ---------------- */
  t('Alignment: level stickers → 0°', () => check(approx(computeAlignment({ x: 300, y: 400 }, { x: 500, y: 400 }), 0, 1e-9), 'ok'));
  t('Alignment: right 10 px higher over 100 px → +5.71°, Right higher', () => {
    const d = computeAlignment({ x: 300, y: 390 }, { x: 400, y: 400 });
    return check(approx(d, 5.7106, 1e-3) && higherSide(d) === 'Right', f(d));
  });
  t('Alignment: left higher → negative, Left higher (front or back photo)', () => {
    const d = computeAlignment({ x: 500, y: 410 }, { x: 300, y: 400 });
    return check(d < 0 && higherSide(d) === 'Left', f(d));
  });
  t('Alignment: level correction removes a 3° camera tilt', () => {
    // a truly level pair photographed with the camera rolled: Calibration_Deg = 3 → result 0
    const c = { x: 400, y: 400 }, a = 3 / (180 / Math.PI);
    const R = { x: c.x - 100 * Math.cos(a), y: c.y - 100 * Math.sin(a) }, L = { x: c.x + 100 * Math.cos(a), y: c.y + 100 * Math.sin(a) };
    const r = computeAlign({ markers: { R, L }, calDeg: 3, width: 800, height: 800 });
    return check(approx(r.deg, 0, 1e-6), f(r.deg));
  });
  t('Pair labelling: front photo → patient right on image left; back photo → image right', () => {
    const a = { x: 300, y: 0 }, b = { x: 500, y: 0 };
    const fr = labelPair(a, b, 'front'), bk = labelPair(a, b, 'back');
    return check(fr.R === a && fr.L === b && bk.R === b && bk.L === a, 'ok');
  });
  const pairScene = (view, { yR = 400, yL = 404, omit = null, spot = null } = {}) => {
    const W = 800, H = 800, data = new Uint8ClampedArray(W * H * 4);
    for (let i = 0; i < W * H; i++) { data[i * 4] = 200; data[i * 4 + 1] = 205; data[i * 4 + 2] = 210; data[i * 4 + 3] = 255; }
    const disc = (cx, cy, r, rgb) => { for (let y = Math.floor(cy - r - 1); y <= cy + r + 1; y++) for (let x = Math.floor(cx - r - 1); x <= cx + r + 1; x++) if ((x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 <= r * r) { const k = (y * W + x) * 4; data[k] = rgb[0]; data[k + 1] = rgb[1]; data[k + 2] = rgb[2]; } };
    for (let y = 150; y < 790; y++) for (let x = 250; x < 550; x++) { const k = (y * W + x) * 4; data[k] = 230; data[k + 1] = 190; data[k + 2] = 195; }
    const sep = view === 'front' ? 170 : 80;
    const xR = view === 'front' ? 400 - sep / 2 : 400 + sep / 2, xL = view === 'front' ? 400 + sep / 2 : 400 - sep / 2;
    if (omit !== 'R') disc(xR + 0.3, yR + 0.4, 8, [40, 200, 70]);
    if (omit !== 'L') disc(xL + 0.3, yL + 0.4, 8, [40, 200, 70]);
    disc(120, 420, 9, [30, 160, 40]); // plant outside the body
    if (spot) disc(spot[0], spot[1], 8, [40, 200, 70]);
    const mw = 400, mh = 400, md = new Uint8Array(mw * mh);
    for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) if (x * 2 >= 246 && x * 2 < 554 && y * 2 >= 146) md[y * mw + x] = 1;
    const rHip = view === 'front' ? { x: 320, y: 460 } : { x: 480, y: 460 }, lHip = view === 'front' ? { x: 480, y: 460 } : { x: 320, y: 460 };
    return {
      o: { image: { width: W, height: H, data }, roi: { x: 150, y: 250, w: 500, h: 350 }, personMask: { width: mw, height: mh, data: md, sx: 0.5, sy: 0.5 },
        view, stickerPct: 5, pair: { mid: { x: 400, y: 460 }, rHip, lHip, hipW: 160, L: 300 } },
      truth: { R: { x: xR + 0.3, y: yR + 0.4 }, L: { x: xL + 0.3, y: yL + 0.4 } },
    };
  };
  for (const view of ['front', 'back']) {
    t(`Pair detection (${view}): both stickers found, ignores green plant, sub-pixel centres`, () => {
      const { o, truth } = pairScene(view);
      const d = detectPair(o);
      const err = Math.max(...['R', 'L'].map(k => Math.hypot(d.markers[k].x - truth[k].x, d.markers[k].y - truth[k].y)));
      return check(d.accepted === 2 && err < 0.6, `accepted ${d.accepted}, max err ${err.toFixed(2)} px`);
    });
  }
  t('Pair detection: missing left sticker → estimated, never invented from a distractor', () => {
    const { o } = pairScene('front', { omit: 'L' });
    const d = detectPair(o);
    return check(d.markers.R.source === 'auto' && d.markers.L.source === 'estimated', `R ${d.markers.R.source}, L ${d.markers.L.source}`);
  });
  t('Pair detection: spot far below the pelvis is not paired', () => {
    const { o } = pairScene('front', { omit: 'L', spot: [480, 700] });
    const d = detectPair(o);
    return check(d.markers.L.source === 'estimated', `L ${d.markers.L.source}`);
  });
  t('Pair detection → alignment angle within 0.1° of truth', () => {
    const { o, truth } = pairScene('back', { yR: 396, yL: 408 });
    const d = detectPair(o);
    const got = computeAlignment(d.markers.R, d.markers.L), want = computeAlignment(truth.R, truth.L);
    return check(approx(got, want, 0.1), `got ${f(got)}, want ${f(want)}`);
  });

  return results;
}

/**
 * Synthetic lateral "photo": skin-tone body region, three green stickers, plus
 * distractors (a green plant outside the person mask, a green stripe on clothing,
 * a tiny green speck). Ground-truth centres are non-integer to test sub-pixel accuracy.
 */
export function synthScene(side, { omit = null, color = null, print = false, ovalPsis = 0, spots = null, greenCloth = false } = {}) {
  const W = 800, H = 800;
  const data = new Uint8ClampedArray(W * H * 4);
  const mir = (x) => (side === 'R' ? W - x : x);
  for (let i = 0; i < W * H; i++) { data[i * 4] = 200; data[i * 4 + 1] = 205; data[i * 4 + 2] = 210; data[i * 4 + 3] = 255; }
  const rect = (x0, y0, x1, y1, rgb) => {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { const k = (y * W + x) * 4; data[k] = rgb[0]; data[k + 1] = rgb[1]; data[k + 2] = rgb[2]; }
  };
  const disc = (cx, cy, r, rgb) => {
    for (let y = Math.floor(cy - r - 1); y <= cy + r + 1; y++) for (let x = Math.floor(cx - r - 1); x <= cx + r + 1; x++) {
      if ((x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 <= r * r) { const k = (y * W + x) * 4; data[k] = rgb[0]; data[k + 1] = rgb[1]; data[k + 2] = rgb[2]; }
    }
  };
  // body (person) region
  const bx0 = side === 'R' ? W - 680 : 240, bx1 = side === 'R' ? W - 240 : 680;
  rect(bx0, 150, bx1, 790, [196, 150, 120]);
  // optional green printed clothing over the pelvis (many small green patches)
  if (greenCloth) for (let i = 0; i < 160; i++) rect(mir(250 + ((i * 37) % 420)) - 3, 220 + ((i * 61) % 420), mir(250 + ((i * 37) % 420)) + 9, 226 + ((i * 61) % 420), [70, 150, 60]);
  // optional extra round green spots (fabric print) at given positions
  if (spots) for (const [sx_, sy_] of spots) disc(mir(sx_), sy_, 8, [40, 200, 70]);
  // optional floral-style clothing print: yellow-green blobs (hue ≈ 65°, like the kurta in a real test photo)
  if (print) for (let i = 0; i < 40; i++) disc(mir(260 + ((i * 97) % 400)), 230 + ((i * 53) % 400), 7, [150, 165, 70]);
  const green = color || [40, 200, 70];
  const truth = {
    ASIS: { x: mir(330.3), y: 400.6 },
    PSIS: { x: mir(520.7), y: 370.2 },
    GT: { x: mir(430.4), y: 480.8 },
  };
  // optional: PSIS seen obliquely → vertical ellipse with axis ratio `ovalPsis`
  const ellipse = (cx, cy, rx, ry, rgb) => {
    for (let y = Math.floor(cy - ry - 1); y <= cy + ry + 1; y++) for (let x = Math.floor(cx - rx - 1); x <= cx + rx + 1; x++) {
      if (((x + 0.5 - cx) / rx) ** 2 + ((y + 0.5 - cy) / ry) ** 2 <= 1) { const k = (y * W + x) * 4; data[k] = rgb[0]; data[k + 1] = rgb[1]; data[k + 2] = rgb[2]; }
    }
  };
  for (const k of ['ASIS', 'PSIS', 'GT']) {
    if (k === omit || omit === 'ALL') continue;
    if (k === 'PSIS' && ovalPsis) ellipse(truth[k].x, truth[k].y, 8 / Math.sqrt(ovalPsis), 8 * Math.sqrt(ovalPsis), green);
    else disc(truth[k].x, truth[k].y, 8, green);
  }
  disc(mir(130), 420, 9, [30, 160, 40]);             // background plant (outside person)
  rect(mir(600) - (side === 'R' ? 60 : 0), 455, mir(600) + (side === 'R' ? 0 : 60), 460, green); // stripe on clothing
  disc(mir(470), 330, 1.2, green);                    // tiny speck (removed by opening)
  // person mask at half resolution
  const mw = W / 2, mh = H / 2, md = new Uint8Array(mw * mh);
  for (let y = 0; y < mh; y++) for (let x = 0; x < mw; x++) if (x * 2 >= bx0 - 4 && x * 2 < bx1 + 4 && y * 2 >= 146) md[y * mw + x] = 1;
  const hip = { x: mir(440), y: 470 };
  return {
    image: { width: W, height: H, data },
    mask: { width: mw, height: mh, data: md, sx: 0.5, sy: 0.5 },
    roi: { x: 0, y: 200, w: W, h: 450 },
    pose: { hip, L: 300 },
    truth,
  };
}
