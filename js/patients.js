/**
 * patients.js — patient registry derived from saved records (pure, no DOM).
 * Patients are numbered 1, 2, 3 … in the order they were first analysed.
 * For each patient and session (Pre / Post) the latest Trial 1 and Trial 2 analyses
 * are selected and the app-vs-APECS difference, retest difference and Pre→Post change
 * are calculated.
 */

import { appAPT, trialOf, num, measureOf, examinerOf, appAlign, apecsOf } from './validation.js';

export const patientKey = id => String(id ?? '').trim().toLowerCase();
const SESSIONS = ['Pre', 'Post'];

/** Next free "P001"-style ID. */
export function nextPatientId(records) {
  let max = 0;
  for (const r of records) {
    const m = /^P(\d+)$/i.exec(String(r.Patient_ID || '').trim());
    if (m) max = Math.max(max, +m[1]);
  }
  return 'P' + String(max + 1).padStart(3, '0');
}

/**
 * @param {object[]} records
 * @param {{loaLimit?: number, mdc95?: number}} ctx  study thresholds for per-patient flags
 * @returns {object[]} patients sorted by serial number
 */
export function buildPatients(records, { loaLimit = 3, mdc95 = NaN } = {}) {
  const map = new Map();
  for (const r of records) {
    const k = patientKey(r.Patient_ID);
    if (!k) continue;
    if (!map.has(k)) map.set(k, { key: k, id: String(r.Patient_ID).trim(), records: [] });
    map.get(k).records.push(r);
  }
  const list = [...map.values()].map(p => {
    p.records.sort((a, b) => (a.Timestamp || '').localeCompare(b.Timestamp || ''));
    p.first = p.records[0].Timestamp;
    p.last = p.records[p.records.length - 1].Timestamp;
    const named = [...p.records].reverse().find(r => String(r.Patient_Name || '').trim());
    p.name = named ? String(named.Patient_Name).trim() : '';
    const lat = p.records.filter(r => measureOf(r) === 'APT');
    p.side = (lat.length ? lat[lat.length - 1] : p.records[p.records.length - 1]).Side;
    p.sessions = {};
    const main = p.records.filter(r => measureOf(r) === 'APT' && examinerOf(r) === 1);
    // frontal alignment (ASIS / PSIS): latest Trial 1 / Trial 2 per session, Examiner 1
    p.align = {};
    for (const m of ['ASIS', 'PSIS']) {
      for (const s of SESSIONS) {
        const rs = p.records.filter(r => measureOf(r) === m && examinerOf(r) === 1 && r.Session === s);
        if (!rs.length) continue;
        const t1s = rs.filter(r => trialOf(r) === 1), t2s = rs.filter(r => trialOf(r) === 2);
        const t1 = t1s[t1s.length - 1] || null, t2 = t2s[t2s.length - 1] || null;
        const app = t1 ? appAlign(t1) : NaN, apecs = t1 ? apecsOf(t1) : NaN;
        const diffApecs = Math.abs(app) - apecs;
        (p.align[m] = p.align[m] || {})[s] = { t1, t2, app, apecs, diffApecs, retest: t2 ? appAlign(t2) : NaN,
          apecsWithin: Number.isFinite(diffApecs) ? Math.abs(diffApecs) <= loaLimit : null };
      }
    }
    for (const s of SESSIONS) {
      const rs = main.filter(r => r.Session === s);
      if (!rs.length) continue;
      const t1s = rs.filter(r => trialOf(r) === 1), t2s = rs.filter(r => trialOf(r) === 2);
      const t1 = t1s[t1s.length - 1] || null, t2 = t2s[t2s.length - 1] || null;
      const app = t1 ? appAPT(t1) : NaN;
      const apecs = t1 ? num(t1.APECS_APT_Deg) : NaN;
      const retest = t2 ? appAPT(t2) : NaN;
      const diffApecs = app - apecs;
      const diffRetest = retest - app;
      p.sessions[s] = {
        t1, t2, analyses: rs.length, olderAnalyses: rs.length - (t1 ? 1 : 0) - (t2 ? 1 : 0),
        app, apecs, retest, diffApecs, diffRetest,
        apecsWithin: Number.isFinite(diffApecs) ? Math.abs(diffApecs) <= loaLimit : null,
        retestWithin: Number.isFinite(diffRetest) && Number.isFinite(mdc95) ? Math.abs(diffRetest) <= mdc95 : null,
      };
    }
    const pre = p.sessions.Pre, post = p.sessions.Post;
    p.change = pre && post && Number.isFinite(pre.app) && Number.isFinite(post.app) ? post.app - pre.app : NaN;
    p.changeApecs = pre && post && Number.isFinite(pre.apecs) && Number.isFinite(post.apecs) ? post.apecs - pre.apecs : NaN;
    p.realChange = Number.isFinite(p.change) && Number.isFinite(mdc95) ? Math.abs(p.change) > mdc95 : null;
    const ss = Object.values(p.sessions);
    p.flags = {
      pre: !!pre, post: !!post,
      apecs: ss.length > 0 && ss.every(s => Number.isFinite(s.apecs)),
      apecsAny: ss.some(s => Number.isFinite(s.apecs)),
      retest: ss.some(s => s.t2),
    };
    return p;
  });
  list.sort((a, b) => (a.first || '').localeCompare(b.first || ''));
  list.forEach((p, i) => { p.serial = i + 1; });
  return list;
}
