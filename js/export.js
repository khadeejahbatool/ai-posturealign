/**
 * export.js — annotated image (PNG/JPG), CSV (UTF-8 BOM), 1-page PDF report,
 * validation summary, Bland–Altman plot, Android download & Web Share.
 * Everything is generated on the device.
 */

import { fmt2, round2, RAD } from './geometry.js';

export const APP_VERSION = '2.5.3';
export const APP_NAME = 'Align AI';
export const APP_AUTHOR = 'Dr. Syeda Khadija Batool';

export const COLORS = { ASIS: '#e8590c', PSIS: '#1971c2', GT: '#2f9e44', R: '#e03131', L: '#1971c2', wedge: '#ff922b', ref: '#15aabf', femur: '#ae3ec9', roi: '#fab005' };

/** Required columns — exact order. */
export const CSV_COLUMNS = [
  'Patient_ID', 'Session', 'Side', 'ASIS_X', 'ASIS_Y', 'PSIS_X', 'PSIS_Y', 'GT_X', 'GT_Y',
  'Calibration_Deg', 'Calibrated_APT_Deg', 'Detection_Status', 'Timestamp',
  // research extras (appended, never re-ordered)
  'Raw_APT_Deg', 'APT_Deg_Integer', 'Femur_Incl_Deg', 'ASIS_Conf', 'PSIS_Conf', 'GT_Conf',
  'AI_Model', 'Inference_ms', 'Image_Width', 'Image_Height', 'APECS_APT_Deg',
  'AI_Hip_to_GT_px', 'Trial',
  // v2.5: measure, examiner, frontal alignment (ASIS front photo / PSIS back photo)
  'Measure', 'Examiner_No', 'Alignment_Deg', 'Alignment_Abs_Deg', 'Higher_Side', 'R_X', 'R_Y', 'L_X', 'L_Y', 'R_Conf', 'L_Conf', 'APECS_Align_Deg',
];

/* ---------------- naming & time ---------------- */

const pad = (n, l = 2) => String(n).padStart(l, '0');

/** ISO 8601 local time with UTC offset, e.g. 2026-11-29T14:05:09+05:00 */
export function isoLocal(d = new Date()) {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const a = Math.abs(off);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

export function stamp(d = new Date()) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

const safe = s => String(s || 'NA').trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'NA';

/** PatientID_Session_Side_YYYYMMDD-HHMM.ext */
export function fileName(rec, ext) {
  const d = rec.Timestamp ? new Date(rec.Timestamp) : new Date();
  const side = rec.Side && rec.Side.startsWith('R') ? 'RightLateral' : 'LeftLateral';
  const trial = +rec.Trial === 2 ? '_T2' : '';
  return `${safe(rec.Patient_ID)}_${safe(rec.Session)}${trial}_${side}_${stamp(isNaN(d) ? new Date() : d)}.${ext}`;
}

/* ---------------- CSV ---------------- */

function csvCell(v) {
  if (v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v))) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** @param {{names?: boolean}} opt  names: append a Patient_Name column (off by default — de-identified data) */
export function toCSV(records, opt = {}) {
  const cols = opt.names ? [...CSV_COLUMNS, 'Patient_Name'] : CSV_COLUMNS;
  const lines = [cols.join(',')];
  const dflt = (r, c) => (c === 'Measure' ? (r.Measure || 'APT') : c === 'Examiner_No' ? (+r.Examiner_No === 2 ? 2 : 1) : r[c]);
  for (const r of records) lines.push(cols.map(c => csvCell(dflt(r, c))).join(','));
  return '﻿' + lines.join('\r\n') + '\r\n';
}

export function csvBlob(records, opt = {}) {
  return new Blob([toCSV(records, opt)], { type: 'text/csv;charset=utf-8' });
}

/* ---------------- download / share ---------------- */

/** iPhone / iPad (incl. iPadOS that reports itself as a Mac). */
export function isIOS() {
  return /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

/**
 * Save a file. Android / computers: normal download. iPhone: home-screen apps cannot download
 * files, so a small sheet appears whose button opens the iOS Share sheet (Save to Files,
 * WhatsApp, Mail, AirDrop …). The button press is a fresh user gesture, which iOS requires.
 */
/** Running inside the installed Android app (Capacitor)? */
export const isNative = () => !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());

async function nativeCacheFile(blob, name) {
  const { Filesystem } = window.Capacitor.Plugins;
  const data = (await blobToDataURL(blob)).split(',')[1];
  const r = await Filesystem.writeFile({ path: name, data, directory: 'CACHE' });
  return { uri: r.uri, data };
}

/** Android app: save a copy in Documents/AlignAI and offer the share sheet (Drive, WhatsApp, e-mail…). */
async function nativeSave(blob, name) {
  const { Filesystem, Share } = window.Capacitor.Plugins;
  let where = '';
  try {
    const { uri, data } = await nativeCacheFile(blob, name);
    try { await Filesystem.writeFile({ path: 'AlignAI/' + name, data, directory: 'DOCUMENTS', recursive: true }); where = 'Documents › AlignAI'; } catch (e) { console.warn('Documents save failed', e); }
    document.querySelectorAll('.ios-save').forEach(e => e.remove());
    const wrap = document.createElement('div');
    wrap.className = 'ios-save';
    wrap.innerHTML = `<div class="ios-card"><div class="ios-title">File ready</div><div class="ios-name"></div>
      <button class="btn primary block" data-a="share">⬆ Share / Save to Drive…</button>
      <button class="btn ghost block" data-a="close">Close</button>
      <p class="hint small"></p></div>`;
    wrap.querySelector('.ios-name').textContent = name;
    wrap.querySelector('.hint').textContent = where ? `A copy is saved on the tablet in ${where}.` : 'Use Share to save it (Drive, Files, WhatsApp, e-mail).';
    wrap.addEventListener('click', async (e) => {
      const a = e.target.closest('button') && e.target.closest('button').dataset.a;
      if (!a) { if (e.target === wrap) wrap.remove(); return; }
      if (a === 'close') { wrap.remove(); return; }
      try { await Share.share({ title: name, files: [uri] }); } catch (err) { if (!/cancel/i.test(String(err && err.message))) alert('Sharing failed: ' + (err && err.message)); }
    });
    document.body.appendChild(wrap);
  } catch (e) { alert('Could not save the file: ' + (e && e.message)); }
}

export function downloadBlob(blob, name) {
  if (isNative()) { nativeSave(blob, name); return; }
  if (isIOS()) { iosSaveSheet(blob, name); return; }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function iosSaveSheet(blob, name) {
  document.querySelectorAll('.ios-save').forEach(e => e.remove());
  const wrap = document.createElement('div');
  wrap.className = 'ios-save';
  const kb = blob.size < 1048576 ? `${Math.max(1, Math.round(blob.size / 1024))} KB` : `${(blob.size / 1048576).toFixed(1)} MB`;
  wrap.innerHTML = `<div class="ios-card"><div class="ios-title">File ready</div><div class="ios-name"></div>
    <button class="btn primary block" data-a="share">⬆ Save / Share…</button>
    <button class="btn block" data-a="open">Open file</button>
    <button class="btn ghost block" data-a="close">Close</button>
    <p class="hint small">Choose <b>Save to Files</b> to keep it on the iPhone, or send it (WhatsApp, Mail, AirDrop).</p></div>`;
  wrap.querySelector('.ios-name').textContent = `${name} · ${kb}`;
  const file = new File([blob], name, { type: blob.type || 'application/octet-stream' });
  wrap.addEventListener('click', async (e) => {
    const a = e.target.closest('button') && e.target.closest('button').dataset.a;
    if (!a) { if (e.target === wrap) wrap.remove(); return; }
    if (a === 'close') { wrap.remove(); return; }
    if (a === 'share' && navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: name }); wrap.remove(); } catch (err) { if (err.name !== 'AbortError') alert('Sharing failed: ' + err.message); }
      return;
    }
    // fallback: open the file; iOS then offers its own Share → Save to Files
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank') || (location.href = url);
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  });
  document.body.appendChild(wrap);
}

export function canShareFiles() {
  if (isNative()) return true;
  try {
    return !!(navigator.canShare && navigator.canShare({ files: [new File(['x'], 'x.txt', { type: 'text/plain' })] }));
  } catch { return false; }
}

/** Web Share API (WhatsApp, Drive, e-mail…). Returns false if not supported. */
export async function shareBlob(blob, name, title) {
  if (isNative()) {
    const { uri } = await nativeCacheFile(blob, name);
    try { await window.Capacitor.Plugins.Share.share({ title: title || name, files: [uri] }); } catch (e) { if (!/cancel/i.test(String(e && e.message))) throw e; }
    return true;
  }
  const file = new File([blob], name, { type: blob.type });
  if (!navigator.canShare || !navigator.canShare({ files: [file] })) return false;
  try { await navigator.share({ files: [file], title: title || name }); } catch (e) { if (e.name !== 'AbortError') throw e; }
  return true;
}

export function canvasToBlob(canvas, type = 'image/jpeg', q = 0.92) {
  return new Promise((res, rej) => canvas.toBlob(b => (b ? res(b) : rej(new Error('Image encoding failed'))), type, q));
}

export function blobToDataURL(blob) {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(blob); });
}

/* ---------------- annotated image ---------------- */

/**
 * Draw the full-resolution annotated image in an APECS-like style.
 * @param {object} s  { image, markers, res (computeAll), calDeg, side, patient, status, roi, knee, aiNote }
 * @param {object} o  { grid, roi, femur }
 */
export function renderAnnotated(s, o = {}) {
  const W = s.image.width, H = s.image.height;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  ctx.drawImage(s.image, 0, 0);
  const u = Math.max(W, H) / 1000; // drawing unit ≈ 1 px on a 1000-px image
  drawAnnotations(ctx, s, o, u, W, H);
  return c;
}

/** Front / back photo: right–left sticker line, true horizontal, angle wedge and labels. */
function drawAlignAnnotations(ctx, s, o, u, W, H) {
  const { R, L } = s.markers;
  const res = s.res;
  const cal = (s.calDeg || 0) / RAD;
  const name = s.view === 'back' ? 'PSIS' : 'ASIS';
  if (o.grid) {
    ctx.save(); ctx.strokeStyle = 'rgba(255,255,255,0.28)'; ctx.lineWidth = 1 * u;
    const step = 50 * u;
    for (let x = 0; x < W; x += step) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); }
    for (let y = 0; y < H; y += step) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }
    ctx.restore();
  }
  const d = Math.hypot(L.x - R.x, L.y - R.y) || 100 * u;
  const ringR = Math.max(4 * u, Math.min(9 * u, d * 0.05));
  // true horizontal through the higher sticker
  const hi = R.y <= L.y ? R : L, lo = hi === R ? L : R;
  ctx.save();
  ctx.setLineDash([14 * u, 8 * u]); ctx.strokeStyle = COLORS.ref; ctx.lineWidth = 2 * u;
  const Lh = Math.hypot(W, H);
  ctx.beginPath(); ctx.moveTo(hi.x - Math.cos(cal) * Lh, hi.y - Math.sin(cal) * Lh); ctx.lineTo(hi.x + Math.cos(cal) * Lh, hi.y + Math.sin(cal) * Lh); ctx.stroke();
  ctx.setLineDash([]);
  // wedge between horizontal (toward the lower sticker) and the sticker line
  const toLo = (Math.cos(cal) * (lo.x - hi.x) + Math.sin(cal) * (lo.y - hi.y)) >= 0 ? 0 : Math.PI;
  const a0 = cal + toLo, a1 = Math.atan2(lo.y - hi.y, lo.x - hi.x);
  let da = a1 - a0;
  while (da > Math.PI) da -= 2 * Math.PI;
  while (da < -Math.PI) da += 2 * Math.PI;
  const rr = Math.max(20 * u, 0.6 * d);
  ctx.beginPath(); ctx.moveTo(hi.x, hi.y); ctx.arc(hi.x, hi.y, rr, a0, a0 + da, da < 0); ctx.closePath();
  ctx.fillStyle = 'rgba(255,146,43,0.45)'; ctx.fill();
  ctx.beginPath(); ctx.moveTo(R.x, R.y); ctx.lineTo(L.x, L.y);
  ctx.strokeStyle = '#fff'; ctx.lineWidth = 4.5 * u; ctx.stroke();
  ctx.strokeStyle = COLORS.wedge; ctx.lineWidth = 2.5 * u; ctx.stroke();
  const mid = { x: (R.x + L.x) / 2, y: (R.y + L.y) / 2 };
  if (res) label(ctx, `${name} ${fmt2(res.abs)}° · ${res.higher === 'Level' ? 'level' : res.higher + ' higher'}`, mid.x, Math.min(R.y, L.y) - 120 * u, u, COLORS.wedge, 20, 'center', mid);
  for (const k of ['R', 'L']) {
    const p = s.markers[k];
    ctx.beginPath(); ctx.arc(p.x, p.y, ringR, 0, Math.PI * 2);
    ctx.lineWidth = 2.5 * u; ctx.strokeStyle = '#fff'; ctx.stroke();
    ctx.lineWidth = 1.5 * u; ctx.strokeStyle = COLORS[k]; ctx.stroke();
    ctx.beginPath(); ctx.arc(p.x, p.y, Math.max(1.5, 1.5 * u), 0, Math.PI * 2); ctx.fillStyle = COLORS[k]; ctx.fill();
    const out = Math.sign(p.x - mid.x) || (k === 'R' ? -1 : 1);
    label(ctx, `${k === 'R' ? 'Right' : 'Left'} ${name}`, p.x + out * 60 * u, p.y + 60 * u, u, COLORS[k], 15, out > 0 ? 'left' : 'right', p);
  }
  ctx.restore();
  if (s.patient) {
    const lines = [
      `Patient ${s.patient.id}  ·  ${s.patient.session}  ·  ${s.view === 'back' ? 'Back' : 'Front'} view`,
      `${s.patient.dateText}`,
      res ? `${name} alignment ${fmt2(res.abs)}° (${res.interpretation})  ·  Raw ${fmt2(Math.abs(res.rawDeg))}°` : '',
      `Calibration ${fmt2(s.calDeg || 0)}°  ·  ${s.status || ''}`,
    ].filter(Boolean);
    ctx.save();
    const fs = 15 * u;
    ctx.font = `600 ${fs}px system-ui, sans-serif`;
    const w = Math.max(...lines.map(l => ctx.measureText(l).width)) + 20 * u;
    const h = lines.length * fs * 1.35 + 14 * u;
    ctx.fillStyle = 'rgba(0,0,0,0.62)'; ctx.fillRect(10 * u, 10 * u, w, h);
    ctx.fillStyle = '#fff';
    lines.forEach((l, i) => ctx.fillText(l, 20 * u, 10 * u + 7 * u + fs * (i + 1) * 1.3 - 4 * u));
    ctx.restore();
  }
  ctx.save();
  const fs = 12 * u;
  ctx.font = `${fs}px system-ui, sans-serif`;
  const txt = `AI-assisted (MediaPipe Pose)  ·  ${APP_NAME} v${APP_VERSION} by ${APP_AUTHOR}`;
  const tw = ctx.measureText(txt).width;
  ctx.fillStyle = 'rgba(0,0,0,0.55)'; ctx.fillRect(W - tw - 26 * u, H - fs - 18 * u, tw + 16 * u, fs + 12 * u);
  ctx.fillStyle = '#fff'; ctx.fillText(txt, W - tw - 18 * u, H - 12 * u);
  ctx.restore();
}

/** Shared drawing (also used by the on-screen Results preview). */
export function drawAnnotations(ctx, s, o, u, W, H) {
  if (s.markers && s.markers.R && s.markers.L) return drawAlignAnnotations(ctx, s, o, u, W, H);
  const { ASIS, PSIS, GT } = s.markers;
  const res = s.res;
  const cal = (s.calDeg || 0) / RAD;

  if (o.grid) {
    ctx.save();
    ctx.strokeStyle = 'rgba(255,255,255,0.28)'; ctx.lineWidth = 1 * u;
    const step = 50 * u;
    for (let x = 0; x < W; x += step) { ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke(); }
    for (let y = 0; y < H; y += step) { ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke(); }
    ctx.restore();
  }
  if (o.roi && s.roi) {
    ctx.save(); ctx.setLineDash([10 * u, 8 * u]); ctx.strokeStyle = COLORS.roi; ctx.lineWidth = 2.5 * u;
    ctx.strokeRect(s.roi.x, s.roi.y, s.roi.w, s.roi.h); ctx.restore();
  }

  // calibrated horizontal reference (the TRUE horizontal as it appears in the photo), through ASIS
  if (ASIS) {
    ctx.save();
    ctx.setLineDash([14 * u, 8 * u]); ctx.strokeStyle = COLORS.ref; ctx.lineWidth = 2 * u;
    const L = Math.hypot(W, H);
    ctx.beginPath();
    ctx.moveTo(ASIS.x - Math.cos(cal) * L, ASIS.y - Math.sin(cal) * L);
    ctx.lineTo(ASIS.x + Math.cos(cal) * L, ASIS.y + Math.sin(cal) * L);
    ctx.stroke();
    ctx.restore();
  }

  // pelvic triangle (grey) GT–ASIS, GT–PSIS
  if (ASIS && PSIS && GT) {
    ctx.save(); ctx.strokeStyle = 'rgba(200,200,200,0.95)'; ctx.lineWidth = 3 * u;
    ctx.beginPath(); ctx.moveTo(ASIS.x, ASIS.y); ctx.lineTo(GT.x, GT.y); ctx.lineTo(PSIS.x, PSIS.y); ctx.stroke();
    ctx.restore();
  }

  // layout helpers: labels are pushed away from the (often small) pelvis with leader lines
  const a = s.side === 'R' ? 1 : -1;                     // +1: anterior is image-right
  const dAP = ASIS && PSIS ? Math.hypot(PSIS.x - ASIS.x, PSIS.y - ASIS.y) : 100 * u;
  const ringR = Math.max(4 * u, Math.min(9 * u, dAP * 0.09));
  const toward = (dir) => (dir > 0 ? 'left' : 'right');  // box extends in +x when anchored by its left edge

  // femur line GT → knee (AI-estimated)
  if (o.femur && s.knee && GT) {
    ctx.save(); ctx.setLineDash([8 * u, 6 * u]); ctx.strokeStyle = COLORS.femur; ctx.lineWidth = 2.5 * u;
    ctx.beginPath(); ctx.moveTo(GT.x, GT.y); ctx.lineTo(s.knee.x, s.knee.y); ctx.stroke();
    ctx.setLineDash([]);
    if (res && Number.isFinite(res.femurIncl)) {
      const dx = s.knee.x - GT.x;
      const dir = Math.abs(dx) > 30 * u ? Math.sign(dx) : a; // away from GT, anterior if the thigh is vertical
      label(ctx, `Femur ${fmt2(res.femurIncl)}° (AI)`, s.knee.x + dir * 30 * u, s.knee.y + 20 * u, u, COLORS.femur, 13, toward(dir), s.knee);
    }
    ctx.restore();
  }

  // APECS-style APT wedge: horizontal through ASIS toward PSIS, wedge up to ASIS–PSIS line
  if (ASIS && PSIS && res) {
    const toPsis = (Math.cos(cal) * (PSIS.x - ASIS.x) + Math.sin(cal) * (PSIS.y - ASIS.y)) >= 0 ? 0 : Math.PI;
    const a0 = cal + toPsis;
    const a1 = Math.atan2(PSIS.y - ASIS.y, PSIS.x - ASIS.x);
    let da = a1 - a0;
    while (da > Math.PI) da -= 2 * Math.PI;
    while (da < -Math.PI) da += 2 * Math.PI;
    const r = Math.max(20 * u, 0.75 * dAP);
    ctx.save();
    ctx.beginPath(); ctx.moveTo(ASIS.x, ASIS.y); ctx.arc(ASIS.x, ASIS.y, r, a0, a0 + da, da < 0); ctx.closePath();
    ctx.fillStyle = 'rgba(255,146,43,0.45)'; ctx.fill();
    ctx.strokeStyle = COLORS.wedge; ctx.lineWidth = 1.5 * u; ctx.stroke();
    // horizontal leg of the wedge
    ctx.beginPath(); ctx.moveTo(ASIS.x, ASIS.y); ctx.lineTo(ASIS.x + Math.cos(a0) * r * 1.3, ASIS.y + Math.sin(a0) * r * 1.3);
    ctx.strokeStyle = COLORS.wedge; ctx.lineWidth = 2.5 * u; ctx.stroke();
    // ASIS–PSIS line
    ctx.beginPath(); ctx.moveTo(ASIS.x, ASIS.y); ctx.lineTo(PSIS.x, PSIS.y);
    ctx.strokeStyle = '#fff'; ctx.lineWidth = 4.5 * u; ctx.stroke();
    ctx.strokeStyle = COLORS.wedge; ctx.lineWidth = 2.5 * u; ctx.stroke();
    const mid = { x: (ASIS.x + PSIS.x) / 2, y: (ASIS.y + PSIS.y) / 2 };
    label(ctx, `APT ${fmt2(res.apt)}°`, mid.x, Math.min(ASIS.y, PSIS.y) - 150 * u, u, COLORS.wedge, 20, 'center', mid);
    ctx.restore();
  }

  // markers + labels (ASIS anterior, PSIS posterior, GT anterior-below)
  const place = {
    ASIS: p => [p.x + a * 70 * u, p.y - 75 * u, toward(a)],
    PSIS: p => [p.x - a * 70 * u, p.y - 75 * u, toward(-a)],
    GT: p => [p.x + a * 70 * u, p.y + 45 * u, toward(a)],
  };
  for (const k of ['ASIS', 'PSIS', 'GT']) {
    const p = s.markers[k];
    if (!p) continue;
    ctx.save();
    ctx.beginPath(); ctx.arc(p.x, p.y, ringR, 0, Math.PI * 2);
    ctx.lineWidth = 2.5 * u; ctx.strokeStyle = '#fff'; ctx.stroke();
    ctx.lineWidth = 1.5 * u; ctx.strokeStyle = COLORS[k]; ctx.stroke();
    ctx.beginPath(); ctx.arc(p.x, p.y, Math.max(1.5, 1.5 * u), 0, Math.PI * 2); ctx.fillStyle = COLORS[k]; ctx.fill();
    const [lx, ly, al] = place[k](p);
    label(ctx, k, lx, ly, u, COLORS[k], 16, al, p);
    ctx.restore();
  }

  // info panel
  if (s.patient) {
    const lines = [
      `Patient ${s.patient.id}  ·  ${s.patient.session}  ·  ${s.side === 'R' ? 'Right' : 'Left'} Lateral`,
      `${s.patient.dateText}`,
      res ? `Calibrated APT ${fmt2(res.apt)}°  ·  Raw ${fmt2(res.rawAPT)}°` : '',
      `Calibration ${fmt2(s.calDeg || 0)}°  ·  ${s.status || ''}`,
    ].filter(Boolean);
    ctx.save();
    const fs = 15 * u;
    ctx.font = `600 ${fs}px system-ui, sans-serif`;
    const w = Math.max(...lines.map(l => ctx.measureText(l).width)) + 20 * u;
    const h = lines.length * fs * 1.35 + 14 * u;
    ctx.fillStyle = 'rgba(0,0,0,0.62)';
    ctx.fillRect(10 * u, 10 * u, w, h);
    ctx.fillStyle = '#fff';
    lines.forEach((l, i) => ctx.fillText(l, 20 * u, 10 * u + 7 * u + fs * (i + 1) * 1.3 - 4 * u));
    ctx.restore();
  }
  // footer
  ctx.save();
  const fs = 12 * u;
  ctx.font = `${fs}px system-ui, sans-serif`;
  const txt = `AI-assisted (MediaPipe Pose)  ·  ${APP_NAME} v${APP_VERSION} by ${APP_AUTHOR}${s.aiNote ? '  ·  ' + s.aiNote : ''}`;
  const tw = ctx.measureText(txt).width;
  ctx.fillStyle = 'rgba(0,0,0,0.55)'; ctx.fillRect(W - tw - 26 * u, H - fs - 18 * u, tw + 16 * u, fs + 12 * u);
  ctx.fillStyle = '#fff'; ctx.fillText(txt, W - tw - 18 * u, H - 12 * u);
  ctx.restore();
}

/**
 * Label box. (x, y) = anchor of the box's vertical centre; align 'left' means the box
 * starts at x (extends right), 'right' ends at x, 'center' is centred on x.
 * If `from` is given, a thin leader line joins the point to the box.
 */
function label(ctx, text, x, y, u, color, size, align = 'left', from = null) {
  ctx.save();
  const fs = size * u;
  ctx.font = `700 ${fs}px system-ui, sans-serif`;
  const w = ctx.measureText(text).width + 14 * u;
  const h = fs + 12 * u;
  const bx = align === 'right' ? x - w : align === 'center' ? x - w / 2 : x;
  const by = y - h / 2;
  if (from) {
    const cx = Math.max(bx, Math.min(bx + w, from.x)), cy = Math.max(by, Math.min(by + h, from.y));
    ctx.strokeStyle = 'rgba(255,255,255,0.95)'; ctx.lineWidth = 3 * u;
    ctx.beginPath(); ctx.moveTo(from.x, from.y); ctx.lineTo(cx, cy); ctx.stroke();
    ctx.strokeStyle = color; ctx.lineWidth = 1.4 * u; ctx.stroke();
  }
  ctx.fillStyle = 'rgba(255,255,255,0.93)';
  ctx.fillRect(bx, by, w, h);
  ctx.strokeStyle = color; ctx.lineWidth = 2 * u; ctx.strokeRect(bx, by, w, h);
  ctx.fillStyle = '#212529'; ctx.fillText(text, bx + 7 * u, by + fs + 2 * u);
  ctx.restore();
}

/* ---------------- PDF ---------------- */

const pdfSafe = s => String(s ?? '')
  .replace(/[∠]/g, 'angle ').replace(/[–—]/g, '-').replace(/[→]/g, '->').replace(/[✓]/g, 'OK').replace(/[·]/g, '|')
  .replace(/[^\x20-\x7E -ÿ]/g, '');

function newPDF() {
  const J = window.jspdf && window.jspdf.jsPDF;
  if (!J) throw new Error('PDF library (vendor/jspdf.umd.min.js) not loaded');
  return new J({ unit: 'mm', format: 'a4', orientation: 'portrait' });
}

/** 1-page A4 report for one record. `img` = annotated JPEG data URL. Optional validation page. */
export function buildReportPDF(rec, img, imgW, imgH, validation) {
  const doc = newPDF();
  const M = 12, PW = 210;
  doc.setFillColor(18, 184, 134); doc.rect(0, 0, PW, 22, 'F');
  doc.setTextColor(255); doc.setFont('helvetica', 'bold'); doc.setFontSize(14);
  doc.text(pdfSafe(APP_NAME), M, 10);
  doc.setFont('helvetica', 'normal'); doc.setFontSize(10);
  doc.text('Postural alignment assessment - pelvic tilt report', M, 16.5);
  doc.setTextColor(0);

  let y = 29;
  doc.setFontSize(9.5);
  const kv = (k, v, x, yy) => { doc.setFont('helvetica', 'bold'); doc.text(pdfSafe(k), x, yy); doc.setFont('helvetica', 'normal'); doc.text(pdfSafe(v), x + 27, yy); };
  kv('Patient ID', rec.Patient_ID + (rec.Patient_Name ? ` (${rec.Patient_Name})` : ''), M, y); kv('Date / time', new Date(rec.Timestamp).toLocaleString(), 110, y); y += 5;
  kv('Session', rec.Session + (+rec.Trial === 2 ? ' (Trial 2, retest)' : ''), M, y); kv('Examiner', rec.Examiner || '-', 110, y); y += 5;
  kv('Side', rec.Side, M, y); kv('Calibration', `${fmt2(rec.Calibration_Deg)} deg (${rec.CalibrationMethod || 'image horizontal'})`, 110, y); y += 5;
  doc.setFontSize(8.5); doc.setTextColor(90);
  doc.text(pdfSafe('Capture: lateral sagittal view, camera 3 m from patient on a level tripod at pelvis height; green markers on palpated ASIS, PSIS and greater trochanter.'), M, y + 1, { maxWidth: PW - 2 * M });
  doc.setTextColor(0);
  y += 8;

  // Portrait photo: image left (≤100 × 150 mm), tables right.
  // Landscape photo: image full width, tables in two columns below.
  const landscape = imgW > imgH;
  const maxW = landscape ? PW - 2 * M : 100, maxH = landscape ? 118 : 150;
  const s = Math.min(maxW / imgW, maxH / imgH);
  const iw = imgW * s, ih = imgH * s;
  const ix = landscape ? (PW - iw) / 2 : M;
  doc.addImage(img, 'JPEG', ix, y, iw, ih, undefined, 'FAST');
  doc.setDrawColor(180); doc.rect(ix, y, iw, ih);

  let x0, colW, ty;
  if (landscape) { x0 = M; colW = (PW - 2 * M - 6) / 2; ty = y + ih + 8; }
  else { x0 = M + Math.max(iw, 60) + 6; colW = PW - M - x0; ty = y + 2; }
  const col2 = landscape ? { x: M + colW + 6, y: ty } : null;
  const head = (t) => { doc.setFillColor(227, 248, 240); doc.rect(x0, ty - 4, colW, 6.2, 'F'); doc.setFont('helvetica', 'bold'); doc.setFontSize(10); doc.text(pdfSafe(t), x0 + 2, ty); ty += 6.5; doc.setFont('helvetica', 'normal'); doc.setFontSize(9); };
  const row = (k, v, bold) => { doc.setFont('helvetica', 'normal'); doc.text(pdfSafe(k), x0 + 2, ty); doc.setFont('helvetica', bold ? 'bold' : 'normal'); doc.text(pdfSafe(v), x0 + colW - 2, ty, { align: 'right' }); ty += 5; };

  head('Results');
  doc.setFontSize(9);
  row('Calibrated APT', `${fmt2(rec.Calibrated_APT_Deg)} deg`, true);
  doc.setFontSize(8); doc.setTextColor(70);
  doc.text(pdfSafe(rec.Interpretation || ''), x0 + 2, ty, { maxWidth: colW - 4 }); ty += 5;
  doc.setTextColor(0); doc.setFontSize(9);
  row('APT (integer, APECS-comparable)', `${rec.APT_Deg_Integer} deg`);
  row('Raw (uncalibrated) APT', `${fmt2(rec.Raw_APT_Deg)} deg`);
  row('Calibration offset', `${fmt2(rec.Calibration_Deg)} deg`);
  if (rec.Femur_Incl_Deg !== '' && rec.Femur_Incl_Deg !== null && rec.Femur_Incl_Deg !== undefined) row('Femur inclination (AI-estimated)', `${fmt2(rec.Femur_Incl_Deg)} deg`);
  if (rec.APECS_APT_Deg !== '' && rec.APECS_APT_Deg != null) row('APECS pelvis angle', `${fmt2(+rec.APECS_APT_Deg)} deg`);
  ty += 2;
  head('Markers (original image px)');
  doc.setFontSize(8.5);
  doc.setFont('helvetica', 'bold');
  doc.text('Marker', x0 + 2, ty); doc.text('X', x0 + 26, ty); doc.text('Y', x0 + 44, ty); doc.text('Conf.', x0 + colW - 2, ty, { align: 'right' }); ty += 4.6;
  doc.setFont('helvetica', 'normal');
  for (const k of ['ASIS', 'PSIS', 'GT']) {
    doc.text(k, x0 + 2, ty); doc.text(String(rec[k + '_X']), x0 + 26, ty); doc.text(String(rec[k + '_Y']), x0 + 44, ty);
    const cf = rec[k + '_Conf'];
    doc.text(cf === '' || cf == null ? '-' : `${Math.round(cf * 100)}%`, x0 + colW - 2, ty, { align: 'right' }); ty += 4.6;
  }
  ty += 2;
  if (col2) { x0 = col2.x; ty = col2.y; } // second column (landscape layout)
  head('Detection status');
  doc.setFontSize(8.5);
  doc.text(pdfSafe(rec.Detection_Status), x0 + 2, ty, { maxWidth: colW - 4 }); ty += 9;
  head('AI model');
  doc.setFontSize(8);
  const ai = [
    rec.AI_Model,
    `MediaPipe tasks-vision ${rec.TasksVisionVersion || ''} | ${rec.Delegate || ''} delegate | ${rec.Inference_ms} ms`,
    `Image ${rec.Image_Width} x ${rec.Image_Height} px`,
    rec.AI_Hip_to_GT_px !== '' && rec.AI_Hip_to_GT_px != null ? `Pose hip landmark to GT sticker: ${fmt2(+rec.AI_Hip_to_GT_px)} px` : '',
    `App v${rec.App_Version || APP_VERSION}`,
  ].filter(Boolean);
  ai.forEach(l => { const lines = doc.splitTextToSize(pdfSafe(l), colW - 4); doc.text(lines, x0 + 2, ty); ty += 4 * lines.length; });
  if (rec.Notes) {
    ty += 2; head('Notes'); doc.setFontSize(8);
    const lines = doc.splitTextToSize(pdfSafe(rec.Notes), colW - 4).slice(0, 8);
    doc.text(lines, x0 + 2, ty); ty += 4 * lines.length;
  }

  footer(doc);
  if (validation) addValidationPage(doc, validation);
  return doc.output('blob');
}

function footer(doc) {
  doc.setDrawColor(200); doc.line(12, 281, 198, 281);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8); doc.setTextColor(90);
  doc.text('AI-assisted measurement for research use; clinical interpretation by a qualified professional is required.', 12, 286);
  doc.text(`Generated on-device by ${pdfSafe(APP_NAME)} v${APP_VERSION} - app by ${APP_AUTHOR} - no data left this device.`, 12, 290);
  doc.setTextColor(0);
}

/** Validation & reliability summary as PDF page(s) (appended to a report, or alone). */
export function addValidationPage(doc, v) {
  doc.addPage();
  const M = 12, PW = 210;
  let y = 18;
  const need = (h) => { if (y + h > 276) { footer(doc); doc.addPage(); y = 18; } };
  doc.setFont('helvetica', 'bold'); doc.setFontSize(14);
  doc.text('Validity and reliability of the Align AI APT measurement', M, y); y += 6;
  doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5); doc.setTextColor(90);
  doc.text(pdfSafe(`Generated ${new Date().toLocaleString()} | ${v.participants} participant(s), ${v.totalRecords} analyses | acceptable limits of agreement +/-${fmt2(v.loaLimit)} deg | planned n = ${v.target}`), M, y);
  doc.setTextColor(0); y += 7;

  // table
  const cols = ['Comparison', 'n', 'ICC(2,1) [95% CI]', 'Bias', '95% LoA', 'r [95% CI]', 'SEM', 'MDC95'];
  const xs = [M, 58, 66, 102, 116, 145, 178, 191];
  doc.setFillColor(227, 248, 240); doc.rect(M, y - 4, PW - 2 * M, 6, 'F');
  doc.setFont('helvetica', 'bold'); doc.setFontSize(7.8);
  cols.forEach((c, i) => doc.text(c, xs[i], y));
  doc.setFont('helvetica', 'normal'); y += 6;
  for (const p of [...v.pairs, v.reliability]) {
    const s = p.stats;
    const vals = s.n >= 3
      ? [p.label, String(s.n), `${fmt2(s.icc)} [${fmt2(s.iccLo)}, ${fmt2(s.iccHi)}]`, fmt2(s.bias), `${fmt2(s.loaLow)} to ${fmt2(s.loaHigh)}`,
        `${fmt2(s.r)} [${fmt2(s.rLo)}, ${fmt2(s.rHi)}]`, fmt2(s.sem), fmt2(s.mdc95)]
      : [p.label, String(s.n), 'insufficient data (n < 3)', '', '', '', '', ''];
    vals.forEach((c, i) => doc.text(pdfSafe(c), xs[i], y, i === 0 ? { maxWidth: 45 } : undefined));
    y += 8;
  }
  doc.setFontSize(7.5); doc.setTextColor(90);
  doc.text('ICC(2,1): two-way random effects, absolute agreement, single measures (McGraw & Wong 1996); interpretation per Koo & Li (2016). LoA: Bland-Altman bias +/- 1.96 SD.', M, y, { maxWidth: PW - 2 * M });
  doc.text('SEM = SD x sqrt(1 - ICC); MDC95 = 1.96 x sqrt(2) x SEM. Angles in degrees.', M, y + 7.5, { maxWidth: PW - 2 * M });
  doc.setTextColor(0); y += 15;

  // narrative
  need(20);
  doc.setFont('helvetica', 'bold'); doc.setFontSize(10); doc.text('Summary', M, y); y += 5;
  doc.setFont('helvetica', 'normal'); doc.setFontSize(8.5);
  for (const para of [v.headline, ...v.report]) {
    const lines = doc.splitTextToSize(pdfSafe(para), PW - 2 * M);
    need(lines.length * 4 + 3);
    doc.text(lines, M, y); y += lines.length * 4 + 3;
  }

  // plots
  for (const p of [...v.pairs, v.reliability]) {
    if (!p.plot) continue;
    need(70);
    doc.setFont('helvetica', 'bold'); doc.setFontSize(9); doc.text(pdfSafe(`Bland-Altman: ${p.label}`), M, y);
    doc.addImage(p.plot, 'PNG', M, y + 2, 120, 60);
    y += 68;
  }
  footer(doc);
  return doc;
}

export function buildValidationPDF(v) {
  const doc = newPDF();
  addValidationPage(doc, v);
  doc.deletePage(1);
  return doc.output('blob');
}

export function validationCSV(v) {
  const head = ['Comparison', 'n', 'Mean_A', 'SD_A', 'Mean_B', 'SD_B', 'Bias_A_minus_B', 'SD_Diff', 'LoA_Lower', 'LoA_Upper',
    'ICC_2_1', 'ICC_CI95_Lower', 'ICC_CI95_Upper', 'ICC_Interpretation', 'Pearson_r', 'r_CI95_Lower', 'r_CI95_Upper', 'r_p_value',
    'SEM', 'MDC95', 'Mean_Abs_Diff', 'LoA_Within_Acceptable', 'Acceptable_LoA_Deg', 'Conclusion'];
  const r3 = x => (Number.isFinite(x) ? Math.round(x * 1000) / 1000 : '');
  const rows = [...v.pairs, v.reliability].map(p => {
    const s = p.stats || {};
    if (!(s.n >= 3)) return [p.label, s.n || 0, ...Array(head.length - 3).fill(''), 'insufficient data'];
    return [p.label, s.n, round2(s.meanA), round2(s.sdA), round2(s.meanB), round2(s.sdB), round2(s.bias), round2(s.sdDiff),
      round2(s.loaLow), round2(s.loaHigh), r3(s.icc), r3(s.iccLo), r3(s.iccHi), s.iccLabel, r3(s.r), r3(s.rLo), r3(s.rHi),
      Number.isFinite(s.rP) ? (s.rP < 0.001 ? '<0.001' : r3(s.rP)) : '', round2(s.sem), round2(s.mdc95), round2(s.meanAbsDiff),
      p.verdict.within ? 'yes' : 'no', v.loaLimit, p.verdict.text];
  });
  const d = v.detection;
  const extra = [[], ['AI detection', 'n analyses', d.n, 'auto-detected', d.auto, 'auto %', round2(d.autoPct), 'adjusted', d.adjusted, 'manual', d.manual, 'low-light pass', d.lowLight]];
  return new Blob(['﻿' + [head, ...rows, ...extra].map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n'], { type: 'text/csv;charset=utf-8' });
}

/** Bland–Altman scatter: x = mean of methods, y = difference, with bias & LoA lines. */
export function drawBlandAltman(canvas, ba, nameA, nameB, limit) {
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  const css = getComputedStyle(document.documentElement);
  const fg = canvas.dataset.print ? '#222' : (css.getPropertyValue('--fg').trim() || '#222');
  const bg = canvas.dataset.print ? '#fff' : (css.getPropertyValue('--card').trim() || '#fff');
  ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
  const pl = 52, pr = 92, pt = 14, pb = 38;
  if (!ba || ba.n < 3) { ctx.fillStyle = fg; ctx.font = '14px system-ui'; ctx.fillText('Not enough paired data (need ≥ 3).', 20, H / 2); return; }
  const xs = ba.means, ys = ba.diffs;
  let x0 = Math.min(...xs), x1 = Math.max(...xs);
  let y0 = Math.min(...ys, ba.loaLow, limit ? -limit : 0), y1 = Math.max(...ys, ba.loaHigh, limit ? limit : 0);
  const px = (x1 - x0) * 0.1 || 1, py = (y1 - y0) * 0.15 || 1;
  x0 -= px; x1 += px; y0 -= py; y1 += py;
  const X = v => pl + (v - x0) / (x1 - x0) * (W - pl - pr);
  const Y = v => pt + (1 - (v - y0) / (y1 - y0)) * (H - pt - pb);
  ctx.strokeStyle = fg; ctx.globalAlpha = 0.5; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(pl, pt); ctx.lineTo(pl, H - pb); ctx.lineTo(W - pr, H - pb); ctx.stroke();
  ctx.globalAlpha = 1;
  ctx.fillStyle = fg; ctx.font = '12px system-ui';
  for (let i = 0; i <= 4; i++) {
    const vy = y0 + (y1 - y0) * i / 4, vx = x0 + (x1 - x0) * i / 4;
    ctx.fillText(vy.toFixed(1), 6, Y(vy) + 4);
    ctx.fillText(vx.toFixed(1), X(vx) - 10, H - pb + 16);
  }
  ctx.fillText(`Mean of ${nameA} and ${nameB} (°)`, pl + 10, H - 4);
  ctx.save(); ctx.translate(14, H / 2 + 50); ctx.rotate(-Math.PI / 2); ctx.restore();
  const hline = (v, col, dash, text) => {
    ctx.save(); ctx.strokeStyle = col; ctx.lineWidth = 1.6; ctx.setLineDash(dash);
    ctx.beginPath(); ctx.moveTo(pl, Y(v)); ctx.lineTo(W - pr, Y(v)); ctx.stroke(); ctx.restore();
    ctx.fillStyle = col; ctx.font = '600 11px system-ui'; ctx.fillText(text, W - pr + 4, Y(v) + 4);
  };
  hline(0, '#868e96', [2, 3], '0');
  if (limit) { hline(limit, '#2b8a3e', [2, 5], `accept. +${limit}`); hline(-limit, '#2b8a3e', [2, 5], `accept. −${limit}`); }
  hline(ba.bias, '#1971c2', [], `bias ${ba.bias.toFixed(2)}`);
  hline(ba.loaHigh, '#e03131', [6, 4], `+1.96SD ${ba.loaHigh.toFixed(2)}`);
  hline(ba.loaLow, '#e03131', [6, 4], `−1.96SD ${ba.loaLow.toFixed(2)}`);
  ctx.fillStyle = '#e8590c';
  for (let i = 0; i < xs.length; i++) { ctx.beginPath(); ctx.arc(X(xs[i]), Y(ys[i]), 4, 0, Math.PI * 2); ctx.fill(); }
  ctx.fillStyle = fg; ctx.font = '11px system-ui';
  ctx.fillText(`Difference ${nameA} − ${nameB} (°)`, pl + 6, pt + 10);
}

/* ======================================================================= */
/* Patient report PDF — clean, patient-friendly A4 page                     */
/* ======================================================================= */

const C_MINT = [18, 184, 134], C_MINT_D = [10, 127, 94], C_INK = [22, 27, 34], C_MUTED = [110, 118, 129],
  C_LINE = [226, 230, 236], C_SOFT = [244, 246, 249], C_PRE = [61, 139, 253], C_POST = [10, 145, 104], C_APECS = [150, 158, 170];
const LIGHTS = {
  green: { fg: [10, 145, 104], bg: [227, 248, 240], word: 'VALID' },
  amber: { fg: [196, 124, 0], bg: [255, 244, 222], word: 'ON TRACK' },
  red: { fg: [201, 42, 42], bg: [255, 233, 233], word: 'NOT VALID YET' },
  grey: { fg: [110, 118, 129], bg: [241, 243, 245], word: 'COLLECTING DATA' },
};
const sgn = v => (Number.isFinite(v) ? (v > 0 ? '+' : v < 0 ? '-' : '') + fmt2(Math.abs(v)) : '-');
const deg = v => (Number.isFinite(v) ? sgn(v).replace(/^\+/, '') + ' deg' : '-');

/** Colour on the clinical scale (posterior blue → neutral green → anterior amber → coral). */
function scaleColour(v) {
  const stops = [[-20, [61, 139, 253]], [0, [18, 184, 134]], [20, [245, 165, 36]], [40, [255, 107, 87]]];
  for (let i = 1; i < stops.length; i++) {
    const [a, ca] = stops[i - 1], [b, cb] = stops[i];
    if (v <= b) { const t = Math.max(0, (v - a) / (b - a)); return ca.map((c, k) => Math.round(c + t * (cb[k] - c))); }
  }
  return stops.at(-1)[1];
}

/**
 * data = { serial, name, id, side, examiner, sessions:[{key, date, apt, interp, apecs, diff, within, retest, diffRetest,
 *          retestWithin, img, imgW, imgH}], change, realChange, mdc, loaLimit,
 *          validity:{ light, n, target, icc, iccLo, iccHi, bias, loaLow, loaHigh, relN, relIcc, met } }
 */
export function buildPatientReportPDF(data) {
  const doc = newPDF();
  const PW = 210, M = 14, W = PW - 2 * M;
  const T = (rgb) => doc.setTextColor(...rgb), F = (rgb) => doc.setFillColor(...rgb), D = (rgb) => doc.setDrawColor(...rgb);
  const font = (size, bold) => { doc.setFont('helvetica', bold ? 'bold' : 'normal'); doc.setFontSize(size); };
  const txt = (s, x, y, o) => doc.text(pdfSafe(s), x, y, o);

  // ---------- header
  F(C_MINT); doc.rect(0, 0, PW, 34, 'F');
  F(C_MINT_D); doc.rect(0, 30, PW, 4, 'F');
  // logo mark
  F([255, 255, 255]); doc.roundedRect(M, 8, 17, 17, 4, 4, 'F');
  D(C_MINT); doc.setLineWidth(1.6); doc.line(M + 4.5, 21.5, M + 8.5, 11); doc.line(M + 8.5, 11, M + 12.5, 21.5);
  D([255, 107, 87]); doc.setLineWidth(1.2); doc.line(M + 5.2, 18.2, M + 11.8, 16.6);
  T([255, 255, 255]); font(20, true); txt(APP_NAME, M + 22, 16.5);
  font(10, false); txt('Pelvic Tilt Assessment Report', M + 22, 23);
  font(8.5, false); txt(`by ${APP_AUTHOR}`, PW - M, 16.5, { align: 'right' });
  txt(`Report date: ${new Date().toLocaleDateString()}`, PW - M, 23, { align: 'right' });

  // ---------- patient card
  let y = 42;
  F(C_SOFT); doc.roundedRect(M, y, W, 20, 3, 3, 'F');
  F(C_MINT); doc.circle(M + 10, y + 10, 6, 'F');
  T([255, 255, 255]); font(11, true); txt(String(data.serial || ''), M + 10, y + 11.8, { align: 'center' });
  T(C_INK); font(14, true); txt(data.name || data.id, M + 20, y + 8.5);
  T(C_MUTED); font(9, false);
  txt([`Patient ID ${data.id}`, data.side, data.examiner ? `Examiner ${data.examiner}` : ''].filter(Boolean).join('   |   '), M + 20, y + 15);
  y += 28;

  const ss = data.sessions;
  // ---------- frontal alignment strip (ASIS front photo, PSIS back photo)
  const alignRows = (data.align || []).filter(a => a.Pre || a.Post);
  const drawAlign = () => {
    if (!alignRows.length) return;
    T(C_INK); font(11.5, true); txt('Pelvic alignment (front / back photos)', M, y); y += 3;
    const rowH = 9, hh = 6 + rowH * alignRows.length;
    F(C_SOFT); doc.roundedRect(M, y, W, hh, 3, 3, 'F');
    T(C_MUTED); font(7.5, true);
    txt('Measure', M + 5, y + 4.5); txt('Pre', M + 70, y + 4.5); txt('Post', M + 128, y + 4.5);
    alignRows.forEach((a, i) => {
      const yy = y + 6 + rowH * i + 6;
      T(C_INK); font(9, true); txt(a.name, M + 5, yy);
      for (const [k, x] of [['Pre', M + 70], ['Post', M + 128]]) {
        const v = a[k];
        if (!v) { T(C_MUTED); font(9, false); txt('-', x, yy); continue; }
        T(k === 'Post' ? C_POST : C_PRE); font(10, true); txt(`${fmt2(Math.abs(v.app))}\u00B0`, x, yy);
        T(C_MUTED); font(7.5, false);
        txt(`${v.higher}${Number.isFinite(v.apecs) ? `  |  APECS ${fmt2(v.apecs)}\u00B0` : ''}`, x + 15, yy);
      }
    });
    y += hh + 7;
  };
  if (!ss.length) {
    drawAlign();
  }
  // ---------- result cards
  if (ss.length) { T(C_INK); font(11.5, true); txt('Anterior Pelvic Tilt (APT)', M, y); y += 4; }
  const gap = 6, cw = ss.length > 1 ? (W - gap) / 2 : W, ch = 40;
  ss.forEach((s, i) => {
    const x = M + i * (cw + gap), col = s.key === 'Post' ? C_POST : C_PRE;
    D(C_LINE); doc.setLineWidth(0.3); F([255, 255, 255]); doc.roundedRect(x, y, cw, ch, 3, 3, 'FD');
    F(col); doc.roundedRect(x, y, 2.2, ch, 1, 1, 'F');
    F(col); doc.roundedRect(x + 6, y + 4.5, s.key === 'Post' ? 31 : 28, 6, 3, 3, 'F');
    T([255, 255, 255]); font(7.5, true); txt(s.key === 'Post' ? 'POST-TREATMENT' : 'PRE-TREATMENT', x + 8, y + 8.6);
    T(C_MUTED); font(8, false); txt(s.date || '', x + cw - 5, y + 8.6, { align: 'right' });
    T(col); font(26, true); txt(Number.isFinite(s.apt) ? `${fmt2(s.apt)}°` : '-', x + 6, y + 22);
    T(C_INK); font(8.5, true); txt((s.interp || '').replace(/\s*\(.*\)$/, ''), x + 6, y + 28);
    T(C_MUTED); font(8, false);
    const ap = Number.isFinite(s.apecs) ? `APECS ${fmt2(s.apecs)}°   |   difference ${sgn(s.diff)}°` : 'APECS value not entered';
    txt(ap, x + 6, y + 33.5);
    if (s.within !== null && s.within !== undefined) {
      T(s.within ? C_POST : [201, 42, 42]); font(8, true);
      txt(s.within ? `Agrees with APECS (within +/-${fmt2(data.loaLimit)}°)` : `Differs from APECS by more than ${fmt2(data.loaLimit)}°`, x + 6, y + 37.8);
    } else if (Number.isFinite(s.retest)) { T(C_MUTED); font(8, false); txt(`Trial 2: ${fmt2(s.retest)}°`, x + 6, y + 37.8); }
  });
  if (ss.length) y += ch + 5;
  if (ss.length && Number.isFinite(data.change)) {
    const good = data.change < 0;
    F(good ? [227, 248, 240] : C_SOFT); doc.roundedRect(M, y, W, 11, 3, 3, 'F');
    T(C_MUTED); font(9, true); txt('Change Pre -> Post', M + 5, y + 7.2);
    T(good ? C_POST : [210, 90, 60]); font(13, true); txt(`${sgn(data.change)}\u00B0`, M + 42, y + 7.6);
    T(C_INK); font(8.5, true);
    const parts = [data.realChange === null ? '' : data.realChange ? 'Real change' : 'Within measurement error',
      Number.isFinite(data.mdc) ? `smallest real change ${fmt2(data.mdc)}\u00B0` : '', good ? 'tilt reduced after treatment' : ''].filter(Boolean);
    txt(parts.join('   |   '), M + 64, y + 7.2);
    y += 18;
  } else y += 5;
  if (ss.length) drawAlign();

  // ---------- graph 1: clinical scale
  if (ss.length) {
  T(C_INK); font(11.5, true); txt('Where the patient sits on the scale', M, y); y += 9;
  const sx0 = M + 4, sx1 = PW - M - 4, sMin = -20, sMax = 40, X = v => sx0 + (Math.max(sMin, Math.min(sMax, v)) - sMin) / (sMax - sMin) * (sx1 - sx0);
  for (let v = sMin; v < sMax; v += 0.5) { F(scaleColour(v + 0.25)); doc.rect(X(v), y, X(v + 0.5) - X(v) + 0.15, 5, 'F'); }
  T(C_MUTED); font(7.5, false);
  for (const t of [-20, -10, 0, 10, 20, 30, 40]) { D([255, 255, 255]); doc.setLineWidth(0.4); doc.line(X(t), y, X(t), y + 5); txt(`${t > 0 ? '+' : ''}${t}°`, X(t), y + 9.5, { align: 'center' }); }
  font(7.5, true); T(C_PRE); txt('Posterior tilt', X(-10), y + 14, { align: 'center' }); T(C_MINT_D); txt('Neutral', X(0), y + 14, { align: 'center' }); T([210, 90, 60]); txt('Anterior tilt', X(22), y + 14, { align: 'center' });
  ss.forEach((s, i) => {
    if (!Number.isFinite(s.apt)) return;
    const col = s.key === 'Post' ? C_POST : C_PRE, px = X(s.apt);
    F(col); doc.triangle(px - 2.4, y - 3.6, px + 2.4, y - 3.6, px, y - 0.4, 'F');
    font(8, true); T(col); txt(`${s.key} ${fmt2(s.apt)}°`, px, y - 4.8 - (ss.length > 1 && Math.abs(X(ss[0].apt) - X(ss[1].apt)) < 22 && i === 1 ? 4 : 0), { align: 'center' });
  });
  y += 22;
  }

  // ---------- graph 2 (left): app vs APECS bars · photos (right)
  const footerTop = 279, vH = 30, vy = footerTop - 6 - vH;
  const pics = ss.length ? ss.filter(s => s.img) : (data.alignPhotos || []).slice(0, 4);
  const gx = M, gw = !ss.length ? -8 : pics.length ? 98 : W, gh = vy - 10 - (y + 8) - 8;
  if (ss.length) {
  T(C_INK); font(11.5, true); txt('App vs APECS', gx, y);
  F(ss.length === 1 && ss[0].key === 'Post' ? C_POST : C_PRE); doc.rect(gx + 38, y - 2.6, 3, 3, 'F'); T(C_MUTED); font(8, false); txt('Align AI', gx + 42.5, y);
  F(C_APECS); doc.rect(gx + 58, y - 2.6, 3, 3, 'F'); txt('APECS', gx + 62.5, y);
  const vals = ss.flatMap(s => [s.apt, s.apecs]).filter(Number.isFinite);
  const hi = Math.max(5, ...vals), lo = Math.min(0, ...vals);
  const step = (hi - lo) > 30 ? 10 : 5, top = Math.ceil(hi / step) * step, bot = Math.floor(lo / step) * step;
  const py0 = y + 8, py1 = py0 + gh; const Y = v => py1 - (v - bot) / (top - bot) * gh, ax = gx + 10;
  font(7, false); T(C_MUTED); D(C_LINE); doc.setLineWidth(0.25);
  for (let t = bot; t <= top + 1e-9; t += step) { doc.line(ax, Y(t), gx + gw, Y(t)); txt(`${t}°`, ax - 1.5, Y(t) + 1, { align: 'right' }); }
  const gW = (gx + gw - ax) / ss.length;
  ss.forEach((s, i) => {
    const cx = ax + gW * (i + 0.5), bw = Math.min(14, gW / 4);
    [[s.apt, s.key === 'Post' ? C_POST : C_PRE, -1], [s.apecs, C_APECS, 1]].forEach(([v, col, side]) => {
      if (!Number.isFinite(v)) return;
      const bx = cx + (side < 0 ? -bw - 1 : 1);
      F(col); doc.rect(bx, Math.min(Y(v), Y(0)), bw, Math.max(0.4, Math.abs(Y(v) - Y(0))), 'F');
      T(C_INK); font(7.5, true); txt(fmt2(v), bx + bw / 2, (v >= 0 ? Y(v) - 1.4 : Y(v) + 3.6), { align: 'center' });
    });
    T(C_MUTED); font(8, true); txt(s.key, cx, py1 + 5, { align: 'center' });
  });
  D([160, 166, 175]); doc.setLineWidth(0.35); doc.line(ax, Y(0), gx + gw, Y(0));
  }
  const py1 = y + 8 + gh;

  if (pics.length) {
    const px0 = gx + gw + 8, pwAll = PW - M - px0;
    T(C_INK); font(11.5, true); txt('Marked photo' + (pics.length > 1 ? 's' : ''), px0, y);
    const pyTop = y + 4, pH = py1 + 6 - pyTop, pw = (pwAll - 3 * (pics.length - 1)) / pics.length;
    pics.forEach((s, i) => {
      const bx = px0 + i * (pw + 3);
      F(C_SOFT); doc.roundedRect(bx, pyTop, pw, pH, 2.5, 2.5, 'F');
      const sc = Math.min((pw - 2) / s.imgW, (pH - 2) / s.imgH), iw = s.imgW * sc, ih = s.imgH * sc;
      doc.addImage(s.img, 'JPEG', bx + (pw - iw) / 2, pyTop + (pH - ih) / 2, iw, ih, undefined, 'FAST');
      const col = s.key === 'Post' ? C_POST : C_PRE;
      F(col); doc.roundedRect(bx + 2, pyTop + 2, 12, 5, 2.5, 2.5, 'F');
      T([255, 255, 255]); font(7, true); txt(s.key, bx + 8, pyTop + 5.4, { align: 'center' });
    });
  }

  // ---------- validity status
  const v = data.validity || {}, L = LIGHTS[v.light] || LIGHTS.grey;
  F(L.bg); doc.roundedRect(M, vy, W, vH, 3, 3, 'F');
  F(L.fg); doc.circle(M + 8, vy + 8.5, 3.2, 'F');
  T(L.fg); font(11, true); txt(`Validity against APECS: ${L.word}`, M + 14, vy + 10);
  T(C_MUTED); font(8, false); txt(`Study data: ${v.n || 0} of ${v.target || '-'} patients`, PW - M - 5, vy + 10, { align: 'right' });
  T(C_INK); font(8.5, false);
  const line1 = v.n >= 3
    ? `ICC ${fmt2(v.icc)} (95% CI ${fmt2(v.iccLo)} to ${fmt2(v.iccHi)})   |   mean difference ${sgn(v.bias)}°   |   95% limits of agreement ${sgn(v.loaLow)}° to ${sgn(v.loaHigh)}°`
    : 'Validity statistics appear once at least 3 patients have an APECS value.';
  txt(line1, M + 6, vy + 17.5);
  T(C_MUTED); font(7.5, false);
  const crit = `Valid when ICC >= ${fmt2(v.iccMin || 0.75)} (lower 95% CI too), limits of agreement within +/-${fmt2(data.loaLimit)}° and at least 10 patients.`
    + (v.relN >= 3 ? `   Test-retest ICC ${fmt2(v.relIcc)} (n = ${v.relN}).` : '');
  doc.text(doc.splitTextToSize(pdfSafe(crit), W - 12), M + 6, vy + 23.5);

  // ---------- footer
  D(C_LINE); doc.setLineWidth(0.3); doc.line(M, 283, PW - M, 283);
  T(C_MUTED); font(7.5, false);
  txt('Research use. Results should be interpreted by a qualified physiotherapist. Measured on-device; no data left the phone.', M, 288);
  txt(`${APP_NAME} v${APP_VERSION}`, PW - M, 288, { align: 'right' });
  return doc.output('blob');
}
