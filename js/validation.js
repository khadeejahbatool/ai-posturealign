/**
 * validation.js — builds the validity / reliability report from saved records.
 * Pure functions (no DOM) → unit-testable.
 *
 *  • Concurrent validity : app APT vs APECS (same photograph)
 *                          (Trial 1 record of each Patient_ID + Session)
 *  • Test–retest         : app APT Trial 1 vs Trial 2 of the same Patient_ID + Session
 *  • AI detection        : share of analyses needing no manual correction, mean confidences
 *
 * Statistics per comparison: n, mean ± SD, Bland–Altman bias & 95 % LoA, ICC(2,1)
 * absolute agreement with 95 % CI, Pearson r with 95 % CI and p, SEM, MDC95.
 */

import { agreement, mean } from './stats.js';

export const num = v => (v === '' || v === null || v === undefined || !Number.isFinite(+v) ? NaN : +v);
export const trialOf = r => (+r.Trial === 2 ? 2 : 1);
/** App APT at full precision (falls back to the rounded CSV value). */
export const appAPT = r => (r.Full && Number.isFinite(r.Full.apt) ? r.Full.apt : num(r.Calibrated_APT_Deg));
/** What a record measures: 'APT' (side photo, default for older records), 'ASIS' (front) or 'PSIS' (back). */
export const measureOf = r => (r.Measure === 'ASIS' || r.Measure === 'PSIS' ? r.Measure : 'APT');
/** Examiner 1 (default) or 2. */
export const examinerOf = r => (+r.Examiner_No === 2 ? 2 : 1);
/** Signed frontal alignment (+ = right side higher). */
export const appAlign = r => (r.Full && Number.isFinite(r.Full.align) ? r.Full.align : num(r.Alignment_Deg));
/** The value compared with APECS: APT, or the size of the alignment angle (APECS shows it without a side). */
export const appValue = r => (measureOf(r) === 'APT' ? appAPT(r) : Math.abs(appAlign(r)));
/** Value used for repeat comparisons (signed). */
export const appSigned = r => (measureOf(r) === 'APT' ? appAPT(r) : appAlign(r));
export const apecsField = r => (measureOf(r) === 'APT' ? 'APECS_APT_Deg' : 'APECS_Align_Deg');
export const apecsOf = r => num(r[apecsField(r)]);
export const MEASURE_NAMES = { APT: 'Pelvic tilt (APT)', ASIS: 'ASIS alignment', PSIS: 'PSIS alignment' };
/**
 * Agreement measures that exist from the FIRST patient (n ≥ 1):
 * mean difference (bias), mean / max absolute difference, number and % of patients
 * whose difference is within the acceptable limit. (ICC, r, LoA, SEM need n ≥ 3.)
 */
export function basicAgreement(A, B, loaLimit) {
  const d = A.map((v, i) => v - B[i]);
  const n = d.length;
  const within = d.filter(x => Math.abs(x) <= loaLimit).length;
  return {
    n, diffs: d,
    bias: n ? mean(d) : NaN,
    meanAbsDiff: n ? mean(d.map(Math.abs)) : NaN,
    maxAbsDiff: n ? Math.max(...d.map(Math.abs)) : NaN,
    withinN: within, withinPct: n ? (100 * within) / n : NaN,
    meanA: n ? mean(A) : NaN, meanB: n ? mean(B) : NaN,
  };
}

const key = r => `${String(r.Patient_ID).trim().toLowerCase()}|${r.Session}|${measureOf(r)}`;

/** Latest record per Patient_ID + Session + measure for one trial and one examiner. */
function latestPerKey(records, trial, examiner = 1) {
  const m = new Map();
  for (const r of records) {
    if (trialOf(r) !== trial || examinerOf(r) !== examiner) continue;
    const k = key(r);
    if (!m.has(k) || (m.get(k).Timestamp || '') < (r.Timestamp || '')) m.set(k, r);
  }
  return m;
}

const f2 = v => (Number.isFinite(v) ? v.toFixed(2) : '—');
const pTxt = p => (!Number.isFinite(p) ? '' : p < 0.001 ? 'p < 0.001' : `p = ${p.toFixed(3)}`);

function stage(n, target) {
  if (n < 3) return { code: 'none', text: `collecting data (n = ${n}; ICC is calculated from 3 patients)` };
  if (n < 10) return { code: 'early', text: `early estimate (n = ${n}; planned ${target})` };
  if (n < target) return { code: 'preliminary', text: `preliminary (n = ${n} of ${target} planned)` };
  return { code: 'final', text: n > target ? `n = ${n} (planned ${target} reached — extra patients included)` : `n = ${n} (planned ${target} reached)` };
}

/** Minimum number of patients before the indicator may turn green. */
export const MIN_N_FOR_GREEN = 10;

/**
 * Traffic-light verdict for an agreement comparison.
 *   green  VALID ✓      n ≥ 10, lower 95 % CI of ICC ≥ ICC minimum, and 95 % LoA within ±limit
 *   amber  ON TRACK     ICC ≥ minimum and LoA within ±limit, but n < 10 or CI still too wide
 *   red    NOT VALID    ICC below minimum or LoA outside ±limit
 *   grey   COLLECTING   fewer than 3 pairs
 */
export function conclude(s, loaLimit, iccMin = 0.75) {
  const n = s.n || 0;
  if (n < 3) {
    return { code: 'collecting', light: 'grey', title: 'Collecting data', within: null,
      text: `${n} patient(s) with APECS so far. The validity indicator starts at 3 patients and can turn green from ${MIN_N_FOR_GREEN}.` };
  }
  const within = Math.max(Math.abs(s.loaLow), Math.abs(s.loaHigh)) <= loaLimit;
  const iccOk = s.icc >= iccMin, ciOk = s.iccLo >= iccMin;
  if (iccOk && ciOk && within && n >= MIN_N_FOR_GREEN) {
    return { code: 'valid', light: 'green', title: 'VALID ✓', within,
      text: `ICC ${f2(s.icc)} (95% CI ${f2(s.iccLo)}–${f2(s.iccHi)}) ≥ ${f2(iccMin)} and limits of agreement within ±${f2(loaLimit)}°. Your data support the validity of the app.` };
  }
  if (iccOk && within) {
    const why = n < MIN_N_FOR_GREEN ? `only ${n} patients (green from ${MIN_N_FOR_GREEN})` : `lower 95% CI of ICC ${f2(s.iccLo)} is still below ${f2(iccMin)} — more patients will narrow it`;
    return { code: 'ontrack', light: 'amber', title: 'On track', within,
      text: `ICC ${f2(s.icc)} ≥ ${f2(iccMin)} and limits of agreement within ±${f2(loaLimit)}°, but ${why}. Keep collecting.` };
  }
  const reasons = [];
  if (!iccOk) reasons.push(`ICC ${f2(s.icc)} is below ${f2(iccMin)}`);
  if (!within) reasons.push(`limits of agreement (${f2(s.loaLow)}° to ${f2(s.loaHigh)}°) exceed ±${f2(loaLimit)}°`);
  return { code: 'notok', light: 'red', title: n < MIN_N_FOR_GREEN ? 'Below target (early data)' : 'Not valid yet', within,
    text: `${reasons.join('; ')}. Check sticker placement, camera set-up and that APECS points are put on the sticker centres.` };
}

function statsSentence(s, loaLimit) {
  return `ICC(2,1) = ${f2(s.icc)} (95% CI ${f2(s.iccLo)}–${f2(s.iccHi)}), ${s.iccLabel}; ` +
    `bias = ${f2(s.bias)}°, 95% limits of agreement ${f2(s.loaLow)}° to ${f2(s.loaHigh)}° ` +
    `(${Math.max(Math.abs(s.loaLow), Math.abs(s.loaHigh)) <= loaLimit ? 'within' : 'outside'} the acceptable ±${f2(loaLimit)}°); ` +
    `Pearson r = ${f2(s.r)}${Number.isFinite(s.rLo) ? ` (95% CI ${f2(s.rLo)}–${f2(s.rHi)}, ${pTxt(s.rP)})` : ''}; ` +
    `SEM = ${f2(s.sem)}°, MDC95 = ${f2(s.mdc95)}°.`;
}

/**
 * @param {object[]} records  saved records
 * @param {{loaLimit?: number, target?: number}} opts
 */
export function buildValidation(records, { loaLimit = 3, target = 30, iccMin = 0.75 } = {}) {
  const t1 = latestPerKey(records, 1, 1), t2 = latestPerKey(records, 2, 1), e2 = latestPerKey(records, 1, 2);
  const trial1All = [...t1.values()];
  const trial1 = trial1All.filter(r => measureOf(r) === 'APT');

  const defs = [
    { id: 'apecs', m: 'APT', label: 'AI app vs APECS', nA: 'AI app', nB: 'APECS', a: appAPT, b: r => num(r.APECS_APT_Deg) },
    { id: 'apecs-asis', m: 'ASIS', label: 'ASIS alignment: app vs APECS', nA: 'AI app', nB: 'APECS', a: appValue, b: apecsOf },
    { id: 'apecs-psis', m: 'PSIS', label: 'PSIS alignment: app vs APECS', nA: 'AI app', nB: 'APECS', a: appValue, b: apecsOf },
  ];
  const pairs = defs.map(d => {
    const rows = trial1All.filter(r => measureOf(r) === d.m && Number.isFinite(d.a(r)) && Number.isFinite(d.b(r)));
    const A = rows.map(d.a), B = rows.map(d.b);
    const st = stage(rows.length, target);
    const basic = basicAgreement(A, B, loaLimit);
    const stats = rows.length >= 3 ? { ...agreement(A, B), ...basic } : basic;
    const verdict = conclude(stats, loaLimit, iccMin);
    return { ...d, A, B, ids: rows.map(r => r.Patient_ID), stats, stage: st, verdict,
      sentence: rows.length >= 3 ? `${d.label} — ${st.text}: ${statsSentence(stats, loaLimit)}` : `${d.label} — ${st.text}.` };
  });

  // test–retest
  const relRows = [];
  for (const [k, r1] of t1) if (measureOf(r1) === 'APT' && t2.has(k)) relRows.push([r1, t2.get(k)]);
  const RA = relRows.map(([a]) => appAPT(a)), RB = relRows.map(([, b]) => appAPT(b));
  const rst = stage(relRows.length, target);
  const rbasic = basicAgreement(RA, RB, loaLimit);
  const rstats = relRows.length >= 3 ? { ...agreement(RA, RB), ...rbasic } : rbasic;
  const reliability = {
    id: 'retest', label: 'Test–retest (Trial 1 vs Trial 2)', nA: 'Trial 1', nB: 'Trial 2', A: RA, B: RB,
    ids: relRows.map(([a]) => a.Patient_ID), stats: rstats, stage: rst,
    verdict: conclude(rstats, loaLimit, iccMin),
    sentence: relRows.length >= 3
      ? `Test–retest reliability — ${rst.text}: ${statsSentence(rstats, loaLimit)} A pre–post change larger than ${f2(rstats.mdc95)}° (MDC95) exceeds measurement error.`
      : `Test–retest reliability — ${rst.text}. Save a Trial 2 photo (repeat after re-positioning) for the same Patient ID and session.`,
  };

  // further reliability: ASIS / PSIS test–retest, and inter-rater (Examiner 1 vs Examiner 2, Trial 1)
  const relFor = (id, label, nA, nB, m, other) => {
    const rows = [];
    for (const [k, r1] of t1) if (measureOf(r1) === m && other.has(k)) rows.push([r1, other.get(k)]);
    const A = rows.map(([a]) => appSigned(a)), B = rows.map(([, b]) => appSigned(b));
    const st = stage(rows.length, target);
    const b0 = basicAgreement(A, B, loaLimit);
    const stats = rows.length >= 3 ? { ...agreement(A, B), ...b0 } : b0;
    return { id, label, nA, nB, A, B, ids: rows.map(([a]) => a.Patient_ID), stats, stage: st, verdict: conclude(stats, loaLimit, iccMin),
      sentence: rows.length >= 3 ? `${label} — ${st.text}: ${statsSentence(stats, loaLimit)}` : `${label} — ${st.text}.` };
  };
  const moreRel = [
    relFor('retest-asis', 'ASIS alignment: Trial 1 vs Trial 2', 'Trial 1', 'Trial 2', 'ASIS', t2),
    relFor('retest-psis', 'PSIS alignment: Trial 1 vs Trial 2', 'Trial 1', 'Trial 2', 'PSIS', t2),
    relFor('inter-apt', 'Inter-rater APT (Examiner 1 vs 2)', 'Examiner 1', 'Examiner 2', 'APT', e2),
    relFor('inter-asis', 'Inter-rater ASIS alignment (Examiner 1 vs 2)', 'Examiner 1', 'Examiner 2', 'ASIS', e2),
    relFor('inter-psis', 'Inter-rater PSIS alignment (Examiner 1 vs 2)', 'Examiner 1', 'Examiner 2', 'PSIS', e2),
  ];

  // AI detection performance (all analyses, both trials)
  const nAll = records.length;
  const cnt = p => records.filter(r => String(r.Detection_Status || '').startsWith(p)).length;
  const auto = cnt('Auto-Detected'), adjusted = cnt('Manually Adjusted'), manual = cnt('Manual (');
  const conf = k => mean(records.map(r => num(r[k + '_Conf'])).filter(Number.isFinite));
  const detection = {
    n: nAll, auto, adjusted, manual,
    autoPct: nAll ? (100 * auto) / nAll : NaN,
    anyAutoPct: nAll ? (100 * (auto + adjusted)) / nAll : NaN,
    lowLight: records.filter(r => r.ColourPass === 'low-light').length,
    conf: { ASIS: conf('ASIS'), PSIS: conf('PSIS'), GT: conf('GT') },
  };
  detection.sentence = nAll
    ? `AI marker detection (n = ${nAll} analyses): all three markers accepted without correction in ${f2(detection.autoPct)}% ` +
      `(${auto}/${nAll}); minor manual adjustment in ${adjusted}; manual placement needed in ${manual}. ` +
      `Mean detection confidence ASIS ${f2(100 * detection.conf.ASIS)}%, PSIS ${f2(100 * detection.conf.PSIS)}%, GT ${f2(100 * detection.conf.GT)}%.`
    : 'AI marker detection — no analyses saved yet.';

  const main = pairs[0];
  const headline = `${main.verdict.title}: ${main.verdict.text}`;

  return {
    loaLimit, target, iccMin, totalRecords: nAll, participants: trial1.length,
    pairs, reliability, moreRel, detection, headline,
    report: [...pairs.filter(p => p.stats.n >= 3).map(p => p.sentence), reliability.sentence,
      ...moreRel.filter(p => p.stats.n >= 3).map(p => p.sentence), detection.sentence],
  };
}
