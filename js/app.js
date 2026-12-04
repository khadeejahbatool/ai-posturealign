/**
 * app.js — application state, navigation and screen controllers.
 *
 * Workflow: Patient → Capture → (AI analysis) → Review → Calibrate → Results → Records
 * plus Validation, Settings and Protocol screens.
 */

import { computeAll, computeAlign, fmt2, round2, dist, referenceLineOffset, RAD } from './geometry.js';
import { detectRobust, detectPair, PAIR_ROLES, maskLooksValid, sampleColor, ROLES, DEFAULT_HSV } from './markers.js';
import { initPose, runPose, buildPersonMask, maskToCanvas, computeROI, estimateFacing, poseInfo, TASKS_VISION_VERSION } from './pose.js';
import { startCamera, stopCamera, startLevel, stopLevel, captureFrame, loadImageFile, requestMotionPermission } from './camera.js';
import { Viewer } from './viewer.js';
import * as store from './storage.js';
import * as ex from './export.js';
import { buildValidation, appAPT, trialOf, num, measureOf, examinerOf, apecsField, appValue, MEASURE_NAMES } from './validation.js';
import { buildPatients, patientKey, nextPatientId } from './patients.js';
import { runTests } from './tests.js';
import { makeBackupBlob, recordsFromBackupJSON, recordsFromCSV, mergePlan, hydrateImages } from './backup.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const COLORS = { ASIS: '#e8590c', PSIS: '#1971c2', GT: '#2f9e44', R: '#e03131', L: '#1971c2' };

/* ---------- measurements: APT (side photo), ASIS alignment (front photo), PSIS alignment (back photo) ---------- */
const MEASURES = {
  APT: { view: 'lat', name: 'Pelvic tilt (APT)', photo: 'Side photo', short: 'APT', stickers: 'ASIS, PSIS and greater trochanter (side facing the camera)' },
  ASIS: { view: 'front', name: 'ASIS alignment', photo: 'Front photo', short: 'ASIS', stickers: 'right and left ASIS · patient faces the camera' },
  PSIS: { view: 'back', name: 'PSIS alignment', photo: 'Back photo', short: 'PSIS', stickers: 'right and left PSIS · patient\'s back to the camera' },
};
const MEASURE_ORDER = ['APT', 'ASIS', 'PSIS'];
const isLat = () => !state.view || state.view === 'lat';
const roles = () => (isLat() ? ROLES : PAIR_ROLES);
const pairName = () => (state.view === 'back' ? 'PSIS' : 'ASIS');
const roleName = r => (r === 'R' || r === 'L' ? `${r === 'R' ? 'R' : 'L'} ${pairName()}` : r);
function setMeasure(m) { state.measure = m; state.view = MEASURES[m].view; }
const sessionMeasures = () => (state.patient && state.patient.measures && state.patient.measures.length ? state.patient.measures : ['APT']);
const nextMeasure = () => sessionMeasures()[(state.vi || 0) + 1] || null;
const unconfirmedMarkers = () => (state.markers ? roles().filter(r => markerStatus(r) === 'Manual (estimated)') : []);
const SKELETON = [[11, 12], [11, 23], [12, 24], [23, 24], [11, 13], [13, 15], [12, 14], [14, 16], [23, 25], [25, 27], [24, 26], [26, 28], [27, 29], [29, 31], [27, 31], [28, 30], [30, 32], [28, 32]];

/* ======================================================================= */
/* State                                                                    */
/* ======================================================================= */

let settings = store.loadSettings();

const state = {
  measure: 'APT', view: 'lat', vi: 0, checklistOK: false,
  patient: null,            // {id, session, side, examiner, notes}
  image: null,              // full-res canvas (EXIF-corrected)
  imageInfo: null,          // {source, name, orientation, exifAppliedBy, scaled, deviceRoll}
  capturedAt: null,
  pose: null,               // {found, landmarks, inferenceMs, delegate, roiInfo, facing, personMask, maskCanvas, error}
  detection: null,          // detectMarkers() result
  ai: null,                 // AI marker output {ASIS:{x,y,conf,source}, ...} — reference for Detection_Status
  markers: null,            // current {ASIS:{x,y}, ...}
  origin: null,             // per marker: 'auto' | 'estimated' | 'manual'
  confirmed: null,          // per marker: estimated marker confirmed by clinician
  history: [], future: [],
  cal: { mode: 'none', deg: 0, manual: 0, sensor: null, lines: {} },
  savedId: null,
  warnings: [],
  analysisMs: 0,
  annotCache: null,
};

/* ======================================================================= */
/* Utilities                                                                */
/* ======================================================================= */

function toast(msg, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, ms);
}

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const frame = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));

/** Modal dialog. buttons: [{label, value, cls}] → resolves with value. */
function dialog(html, buttons = [{ label: 'OK', value: true, cls: 'primary' }], onOpen) {
  const d = $('#dialog');
  $('#dlgBody').innerHTML = html;
  const act = $('#dlgActions');
  act.innerHTML = '';
  return new Promise(resolve => {
    for (const b of buttons) {
      const el = document.createElement('button');
      el.className = 'btn ' + (b.cls || '');
      el.textContent = b.label;
      el.type = 'button';
      el.onclick = async () => {
        if (b.onClick) { const keep = await b.onClick(); if (keep === false) return; }
        d.close(); resolve(b.value);
      };
      act.appendChild(el);
    }
    d.onclose = () => resolve(undefined);
    d.showModal();
    if (onOpen) onOpen(d);
  });
}

const confirmDlg = (msg, yes = 'Yes', cls = 'primary') =>
  dialog(`<p>${msg}</p>`, [{ label: 'Cancel', value: false }, { label: yes, value: true, cls }]);

/* Sub-page: covers the page area (top bar and bottom bar stay). Existing nodes can be moved in and are put back on close. */
let spMoved = [];
function closeSub() {
  for (const { node, mark } of spMoved) mark.replaceWith(node);
  spMoved = [];
  $('#spBody').innerHTML = '';
  $('#subpage').hidden = true;
}
function openSub(title, content) {
  closeSub();
  $('#spTitle').textContent = title;
  const body = $('#spBody');
  for (const c of [].concat(content)) {
    if (typeof c === 'string') { body.insertAdjacentHTML('beforeend', c); continue; }
    const mark = document.createComment('sp');
    c.replaceWith(mark); spMoved.push({ node: c, mark });
    body.appendChild(c);
  }
  body.scrollTop = 0;
  $('#subpage').hidden = false;
}

/* ======================================================================= */
/* Navigation                                                               */
/* ======================================================================= */

let current = 'patient';
/** Photos whose long side is below this are treated as low resolution. */
const LOW_RES_PX = 2000;
const SCREENS = ['home', 'trends', 'patient', 'capture', 'review', 'calibrate', 'results', 'records', 'profile', 'validation', 'settings', 'protocol'];
const SESSION_STEPS = ['patient', 'capture', 'review', 'calibrate', 'results'];
const APP_TAB = { home: 'home', trends: 'trends', records: 'records', profile: 'records', validation: 'validation', settings: 'settings' };
let prevScreen = 'home';

function go(name) {
  if (!SCREENS.includes(name)) return;
  if (['capture'].includes(name) && !state.patient) { toast('Enter the patient name and ID first.'); name = 'patient'; }
  if (['review', 'calibrate', 'results'].includes(name) && !state.markers) {
    toast(state.patient ? 'Take or choose a photo first.' : 'Start a new session first.');
    name = state.patient ? 'capture' : 'patient';
  }
  if (['calibrate', 'results'].includes(name) && current === 'review' && unconfirmedMarkers().length) {
    const u = unconfirmedMarkers().map(roleName).join(', ');
    dialog(`<h2>Check the markers first</h2><p><b>${esc(u)}</b> ${unconfirmedMarkers().length > 1 ? 'were' : 'was'} not found automatically and ${unconfirmedMarkers().length > 1 ? 'are' : 'is'} only at an estimated position.</p>
      <p>Drag ${unconfirmedMarkers().length > 1 ? 'each one' : 'it'} onto the sticker (or tap <b>Confirm marker positions</b> if it is already exactly on the sticker). If the sticker is hidden, retake the photo.</p>`);
    return;
  }
  if (current === 'capture' && name !== 'capture') closeCamera();
  closeSheet();
  if (name !== current && current !== 'protocol') prevScreen = current;
  current = name;
  for (const s of SCREENS) $('#screen-' + s).hidden = s !== name;
  $('#pageTitle').textContent = $('#screen-' + name).dataset.title || 'Align AI';
  $('#topBack').hidden = !['profile', 'protocol'].includes(name);
  $('#topLogo').hidden = name !== 'home';
  $('.top-actions [data-goto="protocol"]').hidden = name === 'protocol';
  if (name === 'capture' && state.patient) $('#pageTitle').textContent = MEASURES[state.measure].photo;
  const inSession = SESSION_STEPS.includes(name);
  document.body.classList.toggle('in-session', inSession);
  $('#stepbar').hidden = !inSession;
  const stepIdx = SESSION_STEPS.indexOf(name);
  $$('.stepbar button').forEach((b, i) => { b.classList.toggle('active', i === stepIdx); b.classList.toggle('done', stepIdx > i); });
  $$('.appnav button').forEach(b => b.classList.toggle('active', b.dataset.goto === APP_TAB[name]));
  updateNav();
  const m = document.getElementById("main"); if (m) m.scrollTop = 0;
  if (typeof closeSub === 'function' && !$('#subpage').hidden) closeSub();
  const enter = { home: enterHome, trends: renderTrends, patient: enterPatient, review: enterReview, calibrate: enterCalibrate, results: enterResults, records: renderRecords, profile: renderProfile, validation: renderValidation, settings: enterSettings, capture: enterCapture };
  if (enter[name]) enter[name]();
}

/* ---------- bottom sheet (Save / Share / Tools) ---------- */
function closeSheet() { const w = $('#sheet'); if (w) w.hidden = true; }
/**
 * items: { icon, tone, label, sub, onClick } or { toggle: true, label, checked, onChange }
 */
function openSheet(title, items) {
  $('#sheetTitle').textContent = title;
  const body = $('#sheetBody');
  body.innerHTML = '';
  for (const it of items) {
    if (it.toggle) {
      const l = document.createElement('label');
      l.className = 'toggle-row';
      l.innerHTML = `<span>${esc(it.label)}</span><input type="checkbox" class="switch">`;
      const cb = l.querySelector('input'); cb.checked = !!it.checked;
      cb.addEventListener('change', () => it.onChange(cb.checked));
      body.appendChild(l);
      continue;
    }
    const b = document.createElement('button');
    b.className = 'link-row';
    b.innerHTML = `<span class="lr-ic ${it.tone || 'mint'}"><svg><use href="#i-${it.icon}"/></svg></span><span class="lr-text"><b>${esc(it.label)}</b>${it.sub ? `<small>${esc(it.sub)}</small>` : ''}</span><svg class="lr-chev"><use href="#i-chev"/></svg>`;
    b.addEventListener('click', async () => { if (!it.keepOpen) closeSheet(); await it.onClick(); });
    body.appendChild(b);
  }
  $('#sheet').hidden = false;
}

/* ---------- home ---------- */
async function enterHome() {
  let all = [];
  try { all = await store.listRecords(); } catch { /* storage unavailable */ }
  const pts = buildPatients(all);
  $('#homePatients').textContent = pts.length;
  $('#homeAnalyses').textContent = all.length;
  const tr = trendData(pts);
  $('#homeAvg').textContent = Number.isFinite(tr.avgPre) ? `${fmt2(tr.avgPre)}°` : '—';
  $('#homeAvgSub').textContent = Number.isFinite(tr.avgPre) ? `Pre sessions · ${tr.nPre} patients` : 'No data yet';
  const recent = [...pts].sort((a, b) => (b.last || '').localeCompare(a.last || '')).slice(0, 3);
  $('#homeRecent').innerHTML = recent.length ? `<ul class="pat-list">${recent.map(p => {
    const x = p.sessions.Post || p.sessions.Pre;
    return `<li data-key="${esc(p.key)}"><div class="avatar av-${p.serial % 4}">${esc((p.name || p.id).trim().charAt(0).toUpperCase())}</div>
      <div class="pat-main"><div class="pat-name">${esc(p.name || p.id)}</div><div class="pat-sub">${esc(p.id)} · ${new Date(p.last).toLocaleDateString()}</div></div>
      <div class="rec-apt">${x && Number.isFinite(x.app) ? fmt2(x.app) + '°' : ''}</div></li>`;
  }).join('')}</ul>` : `<div class="card empty-card"><img src="icons/logo.svg" alt=""><p class="muted">Your patients will appear here.</p></div>`;
  $$('#homeRecent li').forEach(li => li.addEventListener('click', () => openProfile(li.dataset.key)));
  const v = buildValidation(all, { loaLimit: settings.valLoaLimit, target: settings.valTarget, iccMin: settings.valIccMin });
  const vd = v.pairs[0].verdict;
  const st = $('#homeValidityStatus');
  st.textContent = vd.title; st.className = 'tile-status ' + vd.light;
  updateNavLight(v);
  const h = new Date().getHours();
  $('#homeHello').textContent = h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
}

/* ---------- trends ---------- */
const mean = a => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN);

/** Per-patient latest Trial-1 APT for Pre and Post, plus averages and change. */
function trendData(pts) {
  const rows = pts.map(p => ({
    serial: p.serial, key: p.key, name: p.name || p.id, id: p.id,
    pre: p.sessions.Pre ? p.sessions.Pre.app : NaN, post: p.sessions.Post ? p.sessions.Post.app : NaN,
    preDate: p.sessions.Pre && p.sessions.Pre.t1 ? p.sessions.Pre.t1.Timestamp : null,
    postDate: p.sessions.Post && p.sessions.Post.t1 ? p.sessions.Post.t1.Timestamp : null,
  }));
  const pre = rows.filter(r => Number.isFinite(r.pre)), post = rows.filter(r => Number.isFinite(r.post));
  const paired = rows.filter(r => Number.isFinite(r.pre) && Number.isFinite(r.post));
  return {
    rows, avgPre: mean(pre.map(r => r.pre)), avgPost: mean(post.map(r => r.post)),
    change: mean(paired.map(r => r.post - r.pre)), nPre: pre.length, nPost: post.length, nPaired: paired.length,
  };
}

/** Clean axis ticks. */
function niceTicks(lo, hi) {
  const span = hi - lo, step = span > 40 ? 10 : 5;
  const a = Math.floor(lo / step) * step, b = Math.ceil(hi / step) * step;
  const t = []; for (let v = a; v <= b + 1e-9; v += step) t.push(v);
  return t;
}

function attachTips(box, svg) {
  const tip = box.querySelector('.tip');
  svg.querySelectorAll('[data-tip]').forEach(el => {
    const show = () => {
      const bb = box.getBoundingClientRect(), eb = el.getBoundingClientRect();
      tip.textContent = el.dataset.tip; tip.hidden = false;
      tip.style.left = `${Math.min(bb.width - 60, Math.max(60, eb.left - bb.left + eb.width / 2))}px`;
      tip.style.top = `${eb.top - bb.top}px`;
    };
    el.addEventListener('pointerenter', show);
    el.addEventListener('click', show);
    el.addEventListener('pointerleave', () => { tip.hidden = true; });
  });
}

/** Dumbbell chart: each patient's Pre (blue) and Post (green) APT, with the Pre average. */
function patientChart(box, t) {
  const rows = t.rows.filter(r => Number.isFinite(r.pre) || Number.isFinite(r.post));
  const W = Math.max(300, box.clientWidth || 340), H = 230, L = 34, R = 12, T = 14, B = 26;
  const vals = rows.flatMap(r => [r.pre, r.post]).filter(Number.isFinite);
  const ticks = niceTicks(Math.min(0, ...vals), Math.max(10, ...vals));
  const y0 = ticks[0], y1 = ticks[ticks.length - 1];
  const Y = v => T + (1 - (v - y0) / (y1 - y0)) * (H - T - B);
  const step = (W - L - R) / Math.max(1, rows.length);
  const X = i => L + step * (i + 0.5);
  let g = '';
  for (const tk of ticks) g += `<line x1="${L}" x2="${W - R}" y1="${Y(tk)}" y2="${Y(tk)}" stroke-width="1" style="stroke:var(--c-grid)"/><text x="${L - 6}" y="${Y(tk) + 4}" text-anchor="end" font-size="10" font-weight="600" style="fill:var(--c-axis)">${tk}°</text>`;
  if (Number.isFinite(t.avgPre)) g += `<line x1="${L}" x2="${W - R}" y1="${Y(t.avgPre)}" y2="${Y(t.avgPre)}" stroke-width="1.5" stroke-opacity=".55" style="stroke:var(--fg-2)"/><text x="${W - R}" y="${Y(t.avgPre) - 5}" text-anchor="end" font-size="10" font-weight="800" style="fill:var(--fg-2)">Pre avg ${fmt2(t.avgPre)}°</text>`;
  const labelEvery = Math.ceil(rows.length / 12);
  rows.forEach((r, i) => {
    const x = X(i);
    if (Number.isFinite(r.pre) && Number.isFinite(r.post)) g += `<line x1="${x}" x2="${x}" y1="${Y(r.pre)}" y2="${Y(r.post)}" stroke-opacity=".45" stroke-width="2" style="stroke:var(--c-axis)"/>`;
    const tipText = `#${r.serial} ${r.name}: ${Number.isFinite(r.pre) ? 'Pre ' + fmt2(r.pre) + '°' : ''}${Number.isFinite(r.pre) && Number.isFinite(r.post) ? ' · ' : ''}${Number.isFinite(r.post) ? 'Post ' + fmt2(r.post) + '°' : ''}`;
    for (const [v, c] of [[r.pre, 'var(--c-pre)'], [r.post, 'var(--c-post)']]) {
      if (!Number.isFinite(v)) continue;
      g += `<circle cx="${x}" cy="${Y(v)}" r="5" stroke-width="2" style="fill:${c};stroke:var(--card)"/>`;
    }
    g += `<rect x="${x - step / 2}" y="${T}" width="${step}" height="${H - T - B}" fill="transparent" data-tip="${esc(tipText)}"/>`;
    if (i % labelEvery === 0) g += `<text x="${x}" y="${H - 8}" text-anchor="middle" font-size="10" font-weight="600" style="fill:var(--c-axis)">${r.serial}</text>`;
  });
  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Pelvic tilt of each patient, Pre and Post">${g}</svg><div class="tip" hidden></div>`;
  attachTips(box, box.querySelector('svg'));
}

/** Running average of APT over time, Pre and Post as two lines. */
function timeChart(box, t) {
  const series = [['pre', 'preDate', 'var(--c-pre)', 'Pre'], ['post', 'postDate', 'var(--c-post)', 'Post']].map(([k, dk, c, name]) => {
    const pts = t.rows.filter(r => Number.isFinite(r[k]) && r[dk]).map(r => ({ d: new Date(r[dk]).getTime(), v: r[k] })).sort((a, b) => a.d - b.d);
    let sum = 0;
    return { c, name, pts: pts.map((p, i) => { sum += p.v; return { d: p.d, v: sum / (i + 1), n: i + 1 }; }) };
  }).filter(s => s.pts.length);
  if (!series.length) { box.innerHTML = '<p class="muted small">No data yet.</p>'; return; }
  const W = Math.max(300, box.clientWidth || 340), H = 200, L = 34, R = 56, T = 14, B = 26;
  const all = series.flatMap(s => s.pts);
  const ticks = niceTicks(Math.min(...all.map(p => p.v)) - 2, Math.max(...all.map(p => p.v)) + 2);
  const y0 = ticks[0], y1 = ticks[ticks.length - 1];
  const d0 = Math.min(...all.map(p => p.d)), d1 = Math.max(...all.map(p => p.d)) || d0 + 1;
  const X = d => L + (d1 === d0 ? 0.5 : (d - d0) / (d1 - d0)) * (W - L - R);
  const Y = v => T + (1 - (v - y0) / (y1 - y0)) * (H - T - B);
  let g = '';
  for (const tk of ticks) g += `<line x1="${L}" x2="${W - R}" y1="${Y(tk)}" y2="${Y(tk)}" stroke-width="1" style="stroke:var(--c-grid)"/><text x="${L - 6}" y="${Y(tk) + 4}" text-anchor="end" font-size="10" font-weight="600" style="fill:var(--c-axis)">${tk}°</text>`;
  const fmtD = ms => new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  g += `<text x="${L}" y="${H - 8}" font-size="10" font-weight="600" style="fill:var(--c-axis)">${fmtD(d0)}</text><text x="${W - R}" y="${H - 8}" text-anchor="end" font-size="10" font-weight="600" style="fill:var(--c-axis)">${fmtD(d1)}</text>`;
  for (const s of series) {
    const path = s.pts.map((p, i) => `${i ? 'L' : 'M'}${X(p.d).toFixed(1)} ${Y(p.v).toFixed(1)}`).join(' ');
    g += `<path d="${path}" fill="none" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" style="stroke:${s.c}"/>`;
    const e = s.pts[s.pts.length - 1];
    g += `<circle cx="${X(e.d)}" cy="${Y(e.v)}" r="5" stroke-width="2" style="fill:${s.c};stroke:var(--card)"/>`;
    g += `<text x="${X(e.d) + 9}" y="${Y(e.v) + 4}" font-size="11" font-weight="800" style="fill:var(--fg)">${fmt2(e.v)}°</text>`;
    for (const p of s.pts) g += `<circle cx="${X(p.d)}" cy="${Y(p.v)}" r="12" fill="transparent" data-tip="${s.name} average after ${p.n} patient${p.n === 1 ? '' : 's'}: ${fmt2(p.v)}° (${fmtD(p.d)})"/>`;
  }
  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Average pelvic tilt over time">${g}</svg><div class="tip" hidden></div>`;
  attachTips(box, box.querySelector('svg'));
}

async function renderTrends() {
  let all = [];
  try { all = await store.listRecords(); } catch { /* storage unavailable */ }
  const t = trendData(buildPatients(all));
  const body = $('#trendsBody');
  if (!t.nPre && !t.nPost) {
    body.innerHTML = `<div class="card empty-card"><img src="icons/logo.svg" alt=""><h2>No trends yet</h2><p class="muted">Analyse your first patient and the averages will appear here.</p></div>`;
    return;
  }
  const ch = t.change;
  const tableHtml = `<table class="trend-table"><tr><th>#</th><th>Patient</th><th>Pre</th><th>Post</th><th>Change</th></tr>
      ${t.rows.map(r => `<tr><td class="muted">${r.serial}</td><td>${esc(r.name)}</td><td>${Number.isFinite(r.pre) ? fmt2(r.pre) + '°' : '—'}</td><td>${Number.isFinite(r.post) ? fmt2(r.post) + '°' : '—'}</td><td>${Number.isFinite(r.pre) && Number.isFinite(r.post) ? ((r.post - r.pre) > 0 ? '+' : '') + fmt2(r.post - r.pre) + '°' : '—'}</td></tr>`).join('')}
      </table>`;
  body.innerHTML = `
    <div class="stat-row">
      <div class="stat-tile"><small><i class="sw pre"></i>Pre</small><b>${Number.isFinite(t.avgPre) ? fmt2(t.avgPre) + '°' : '—'}</b><span>${t.nPre} patients</span></div>
      <div class="stat-tile"><small><i class="sw post"></i>Post</small><b>${Number.isFinite(t.avgPost) ? fmt2(t.avgPost) + '°' : '—'}</b><span>${t.nPost} patients</span></div>
      <div class="stat-tile"><small>Change</small><b>${Number.isFinite(ch) ? (ch > 0 ? '+' : '') + fmt2(ch) + '°' : '—'}</b><span>${t.nPaired} with both</span></div>
    </div>
    <div class="card chart-card">
      <div class="chart-top">
        <div class="seg chart-seg" role="radiogroup" aria-label="Chart">
          <label><input type="radio" name="trendView" value="p" ${trendView === 'p' ? 'checked' : ''}><span>By patient</span></label>
          <label><input type="radio" name="trendView" value="t" ${trendView === 't' ? 'checked' : ''}><span>Over time</span></label>
        </div>
        <button class="icon-btn soft" id="trendTable" aria-label="Table"><svg><use href="#i-table"/></svg></button>
      </div>
      <div class="legend"><span><i class="sw pre"></i>Pre</span><span><i class="sw post"></i>Post</span></div>
      <div class="chart" id="chartMain"></div>
    </div>`;
  const draw = () => (trendView === 'p' ? patientChart : timeChart)($('#chartMain'), t);
  body.querySelectorAll('input[name=trendView]').forEach(x => x.addEventListener('change', () => { trendView = x.value; draw(); }));
  $('#trendTable').onclick = () => openSub('Table', tableHtml);
  draw();
}
let trendView = 'p';


function startNewSession() {
  resetAnalysis();
  state.patient = null;
  $('#pId').value = ''; $('#pName').value = ''; $('#pNotes').value = '';
  $('#patientForm').trial.value = '1';
  go('patient');
}

function updateNav() {
  const has = !!state.markers;
  $$('.stepbar button').forEach(b => {
    const g = b.dataset.goto;
    b.disabled = (['review', 'calibrate', 'results'].includes(g) && !has) || (g === 'capture' && !state.patient);
  });
}

/* ======================================================================= */
/* Screen 1 — Patient                                                       */
/* ======================================================================= */

function initPatient() {
  const f = $('#patientForm');
  f.session.value = settings.lastSession || 'Pre';
  f.side.value = settings.lastSide || 'L';
  $('#pExaminer').value = settings.lastExaminer || '';
  f.trial.value = '1';
  f.examinerNo.value = String(settings.lastExaminerNo || 1);
  const lastM = Array.isArray(settings.lastMeasures) && settings.lastMeasures.length ? settings.lastMeasures : ['APT', 'ASIS', 'PSIS'];
  $$('input[name="measure"]', f).forEach(c => { c.checked = lastM.includes(c.value); });
  const syncSide = () => { $('#sideSeg').classList.toggle('dim', !$('input[name="measure"][value="APT"]', f).checked); };
  $$('input[name="measure"]', f).forEach(c => c.addEventListener('change', syncSide));
  syncSide();
  const sideHint = () => {
    $('#sideHint').textContent = f.side.value === 'R'
      ? "Patient's right side faces the camera → anterior on the image RIGHT."
      : "Patient's left side faces the camera → anterior on the image LEFT.";
  };
  sideHint();
  $$('input[name="side"]', f).forEach(r => r.addEventListener('change', () => {
    sideHint();
    if (state.patient) { state.patient.side = f.side.value; settings.lastSide = f.side.value; store.saveSettings(settings); if (state.markers) toast('Side changed — re-run AI detection on the Review screen to relabel.'); }
  }));
  // picking an existing patient (by name or ID) fills in the other field and the side
  $('#pName').addEventListener('change', () => {
    const n = $('#pName').value.trim().toLowerCase();
    const p = knownPatients.find(q => q.name.toLowerCase() === n);
    if (p) { $('#pId').value = p.id; showKnown(); }
  });
  $('#pId').addEventListener('input', showKnown);
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = $('#pName').value.trim();
    if (!$('#pId').value.trim()) $('#pId').value = nextPatientId((await store.listRecords().catch(() => [])));
    const id = $('#pId').value.trim();
    const err = (msg, el) => { $('#patientError').textContent = msg; $('#patientError').hidden = false; el.focus(); };
    if (!name) return err('Patient name is required.', $('#pName'));
    if (!id) return err('Patient ID is required.', $('#pId'));
    const known = knownPatients.find(q => patientKey(q.id) === patientKey(id));
    if (known && known.name && known.name.toLowerCase() !== name.toLowerCase() &&
      !(await confirmDlg(`Patient ID ${esc(id)} already belongs to <b>${esc(known.name)}</b>. Use this ID for <b>${esc(name)}</b> anyway?`, 'Use anyway'))) return;
    const measures = MEASURE_ORDER.filter(m => $(`input[name="measure"][value="${m}"]`, f).checked);
    if (!measures.length) return err('Tick at least one measurement (APT, ASIS or PSIS).', $('input[name="measure"]', f));
    $('#patientError').hidden = true;
    state.patient = { id, name, session: f.session.value, side: f.side.value, trial: +f.trial.value || 1, examiner: $('#pExaminer').value.trim(), notes: $('#pNotes').value.trim(),
      examinerNo: +f.examinerNo.value === 2 ? 2 : 1, measures };
    Object.assign(settings, { lastSession: state.patient.session, lastSide: state.patient.side, lastExaminer: state.patient.examiner, lastExaminerNo: state.patient.examinerNo, lastMeasures: measures });
    store.saveSettings(settings);
    resetAnalysisKeepPatient();
    state.vi = 0; setMeasure(measures[0]);
    state.checklistOK = false;
    go('capture');
  });
}

let knownPatients = [];
/** Patient screen: suggest existing patients and the next free ID. */
async function enterPatient() {
  try { knownPatients = buildPatients(await store.listRecords()); } catch { knownPatients = []; }
  $('#patientNames').innerHTML = knownPatients.filter(p => p.name).map(p => `<option value="${esc(p.name)}">#${p.serial} · ${esc(p.id)}</option>`).join('');
  $('#patientIds').innerHTML = knownPatients.map(p => `<option value="${esc(p.id)}">#${p.serial}${p.name ? ' · ' + esc(p.name) : ''}</option>`).join('');
  if (!$('#pId').value.trim()) $('#pId').value = nextPatientId(knownPatients.map(p => ({ Patient_ID: p.id })));
  showKnown();
}

function showKnown() {
  const p = knownPatients.find(q => patientKey(q.id) === patientKey($('#pId').value));
  const el = $('#pKnown');
  if (!p) { el.hidden = true; return; }
  if (!$('#pName').value.trim() && p.name) $('#pName').value = p.name;
  const sess = ['Pre', 'Post'].map(x => `${x} ${p.sessions[x] ? '✓' : '—'}`).join(' · ');
  el.innerHTML = `Existing patient <b>#${p.serial}${p.name ? ' · ' + esc(p.name) : ''}</b> (${esc(p.side || '')}) — ${sess}. A new analysis will be added to this patient's profile.`;
  el.hidden = false;
}

/** Image shown in the viewers and saved images. */
function displayImage() { return state.image; }

function resetAnalysis() {
  Object.assign(state, { hsvOverride: null, image: null, viewImage: null, imageInfo: null, pose: null, detection: null, ai: null, markers: null, origin: null, confirmed: null, history: [], future: [], savedId: null, warnings: [], annotCache: null });
  state.cal = { mode: 'none', deg: 0, manual: 0, sensor: null, lines: {} };
  $('#rApecs').value = '';
  updateNav();
}

/* ======================================================================= */
/* Screen 2 — Capture / Upload                                              */
/* ======================================================================= */

function enterCapture() {
  $('#captureError').hidden = true;
  const ms = sessionMeasures(), m = MEASURES[state.measure];
  $('#viewCard').innerHTML = `<div class="vc-step">Photo ${(state.vi || 0) + 1} of ${ms.length}${state.patient && state.patient.trial === 2 ? ' · Trial 2' : ''}${state.patient && state.patient.examinerNo === 2 ? ' · Examiner 2' : ''}</div>
    <div class="vc-title">${esc(m.photo)} · ${esc(m.short)}</div>
    <div class="vc-sub">Stickers: ${esc(m.stickers)}</div>
    ${ms.length > 1 ? `<div class="vc-dots">${ms.map((k, i) => `<span class="${i < state.vi ? 'done' : i === state.vi ? 'cur' : ''}">${i < state.vi ? '✓ ' : ''}${esc(MEASURES[k].short)}</span>`).join('')}</div>` : ''}`;
  if (!state.checklistOK) showChecklistConfirm();
}

/** Before the first photo of a session: confirm the photo checklist. */
function showChecklistConfirm() {
  const html = `<h2>Before the photo</h2>
    <ul class="check-list">
      <li>Tripod at 2 m, lens at pelvis height, phone level</li>
      <li>Barefoot, feet on the footprints, natural stance</li>
      <li>Eyes on the wall mark; arms as in the guide</li>
      <li>Green stickers on a thin fitted layer, all visible</li>
      <li>Plain background, even light, nothing green nearby</li>
    </ul>
    <label class="confirm-tick"><input type="checkbox" id="chkAll"> I have completed all checklist items</label>`;
  dialog(html, [
    { label: 'Full guide', value: 'guide' },
    { label: 'Continue', value: 'ok', cls: 'primary', onClick: () => { if (!$('#chkAll').checked) { toast('Tick the box to confirm the checklist.'); return false; } return true; } },
  ]).then(v => {
    if (v === 'ok') { state.checklistOK = true; return; }
    if (v === 'guide') go('protocol');
    else if (!state.checklistOK) toast('Please confirm the checklist before taking the photo.');
  });
}

function captureError(msg) {
  const e = $('#captureError');
  e.textContent = msg; e.hidden = false;
}

function initCapture() {
  $('#openCameraBtn').onclick = async () => {
    if (!state.checklistOK) { showChecklistConfirm(); return; }
    // must run inside the tap, before any await (iPhone motion-sensor permission)
    const motion = requestMotionPermission();
    $('#captureError').hidden = true;
    $('#cameraView').hidden = false;
    try {
      const s = await startCamera($('#video'));
      $('#camRes').textContent = s.width ? `${s.width}×${s.height}` : '';
    } catch (e) {
      $('#cameraView').hidden = true;
      captureError(e.message);
      return;
    }
    const onLevel = (roll) => {
      const line = $('#levelLine'), ro = $('#levelReadout');
      if (roll === null) { ro.textContent = 'Level sensor unavailable'; return; }
      const good = Math.abs(roll) <= 1;
      // the guide line shows how a true horizontal will appear in the photo
      line.style.transform = `rotate(${roll.toFixed(2)}deg)`;
      line.classList.toggle('ok', good); ro.classList.toggle('ok', good);
      ro.textContent = Math.abs(roll) > 45 ? 'Hold the phone in portrait' : `Tilt ${roll >= 0 ? '+' : ''}${roll.toFixed(1)}°${good ? '  ✓ level' : ''}`;
    };
    const ok = await startLevel(onLevel, motion);
    if (!ok) {
      // a tap on the message asks again (the request must come from a tap)
      const ro = $('#levelReadout');
      ro.textContent = 'Level sensor off — tap here to allow';
      ro.classList.add('tap');
      ro.onclick = async () => {
        const p = requestMotionPermission();
        if (await startLevel(onLevel, p)) { ro.classList.remove('tap'); ro.onclick = null; ro.textContent = 'Level sensor…'; }
        else ro.textContent = 'Motion access blocked — close and reopen the app, then allow "Motion & Orientation"';
      };
    }
  };
  $('#closeCameraBtn').onclick = closeCamera;
  $('#shutterBtn').onclick = async () => {
    try {
      const { canvas, roll } = await captureFrame($('#video'));
      closeCamera();
      await setNewImage(canvas, { source: 'camera', name: 'camera', orientation: 1, exifAppliedBy: 'n/a', scaled: 1, deviceRoll: roll });
    } catch (e) { captureError('Capture failed: ' + e.message); closeCamera(); }
  };
  $('label[for="fileInput"]').addEventListener('click', (e) => { if (!state.checklistOK) { e.preventDefault(); showChecklistConfirm(); } });
  $('#fileInput').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try {
      const r = await loadImageFile(f);
      await setNewImage(r.canvas, { source: 'gallery', name: r.name, orientation: r.orientation, exifAppliedBy: r.exifAppliedBy, scaled: r.scaled, deviceRoll: null });
    } catch (err) { captureError(err.message); }
  });
}

function closeCamera() {
  stopCamera(); stopLevel();
  $('#cameraView').hidden = true;
}

async function setNewImage(canvas, info) {
  resetAnalysisKeepPatient();
  state.image = canvas;
  state.imageInfo = info;
  state.capturedAt = new Date();
  if (info.deviceRoll !== null && info.deviceRoll !== undefined && Number.isFinite(info.deviceRoll) && Math.abs(info.deviceRoll) < 45) {
    state.cal.sensor = info.deviceRoll;
    state.cal.mode = 'sensor';
    state.cal.deg = info.deviceRoll;
  }
  await analyze();
}

function resetAnalysisKeepPatient() {
  const p = state.patient, keep = { measure: state.measure, view: state.view, vi: state.vi, checklistOK: state.checklistOK };
  resetAnalysis();
  state.patient = p;
  Object.assign(state, keep);
}

/* ======================================================================= */
/* Screen 3 — AI analysis                                                   */
/* ======================================================================= */

function progress(step, status, note) {
  const ol = $('#progressSteps');
  const li = ol.querySelector(`[data-step="${step}"]`);
  if (status === 'active') { li.className = 'active'; }
  else if (status) li.className = status;
  if (note !== undefined) $('#progressNote').textContent = note;
}

/**
 * Full AI pipeline. With reusePose the pose inference result for the current
 * image is kept (used by "Re-run AI detection" after colour tuning).
 */
async function analyze({ reusePose = false } = {}) {
  const ov = $('#progress');
  $$('#progressSteps li').forEach(li => { li.className = ''; });
  $('#progressNote').textContent = '';
  ov.hidden = false;
  const t0 = performance.now();
  const warnings = [];
  const W = state.image.width, H = state.image.height;
  const side = state.patient.side;

  // Low-resolution photos (e.g. sent via WhatsApp or screenshots) shrink the stickers to a few
  // pixels and JPEG compression washes out their colour → warn the user up front.
  if (Math.max(W, H) < LOW_RES_PX) {
    warnings.push({ err: true, msg: `Low-resolution photo (${W}×${H} px). Stickers are only a few pixels wide and their colour is blurred, so they may be missed. Use the ORIGINAL photo from the phone camera (not a WhatsApp copy or screenshot), or take the photo inside the app.` });
  }

  // ---- 1. pose ----
  progress('pose', 'active', poseInfo().variant ? '' : 'Loading AI model (first run may take a few seconds)…');
  await frame();
  let pose = reusePose && state.pose && state.pose.variant === settings.model ? state.pose : null;
  if (!pose) {
    pose = { found: false, variant: settings.model };
    try {
      const info = await initPose(settings.model);
      if (info.warning) warnings.push({ msg: info.warning });
      $('#progressNote').textContent = `${info.delegate} delegate`;
      await frame();
      const r = await runPose(state.image);
      Object.assign(pose, r, { variant: settings.model, modelName: info.modelName, loadMs: info.loadMs });
    } catch (e) {
      console.error(e);
      pose.error = e.message || String(e);
    }
  }
  if (pose.error) {
    progress('pose', 'warn');
    warnings.push({ err: true, msg: `Body detection is not available right now (${pose.error}). Stickers were searched in the whole photo.` });
  } else if (!pose.found) {
    progress('pose', 'warn');
    warnings.push({ err: true, msg: 'No person found in the photo. Check framing and light — stickers were searched in the whole photo.' });
  } else progress('pose', 'done');

  // ---- 2. segmentation ----
  progress('seg', 'active'); await frame();
  if (pose.found && pose.mask) {
    // dilation is scale-aware: at least 3 % of the hip–knee length (≈1 cm) so stickers on the body outline survive
    const Lpx = computeROI(pose.landmarks, side, W, H).L;
    pose.dilatePx = Math.max(settings.maskDilatePx, 0.03 * Lpx);
    pose.personMask = buildPersonMask(pose.mask, W, H, settings.maskThreshold, pose.dilatePx);
    pose.maskCanvas = maskToCanvas(pose.personMask);
    if (pose.personMask.coverage < 0.01) warnings.push({ msg: 'The body outline was unclear, so the background was kept.' });
    progress('seg', 'done');
  } else progress('seg', 'warn');

  // ---- 3. ROI + facing ----
  progress('roi', 'active'); await frame();
  if (pose.found && !isLat()) {
    // front / back photo: pelvic box centred between both hips
    const lm = pose.landmarks, lh = lm[23], rh = lm[24];
    const ri = computeROI(lm, 'L', W, H);
    const mid = { x: (lh.x + rh.x) / 2, y: (lh.y + rh.y) / 2 };
    const hipW = Math.max(10, Math.hypot(lh.x - rh.x, lh.y - rh.y));
    const L = ri.L, bw = Math.max(2.4 * hipW, 1.2 * L), bh = 1.1 * L;
    const x0 = Math.max(0, mid.x - bw / 2), y0 = Math.max(0, mid.y - 0.65 * bh), x1 = Math.min(W, mid.x + bw / 2), y1 = Math.min(H, mid.y + 0.35 * bh);
    pose.roiInfo = { ...ri, roi: { x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0) }, hip: mid, pair: { mid, rHip: { x: rh.x, y: rh.y }, lHip: { x: lh.x, y: lh.y }, hipW, L } };
    // MediaPipe labels the patient's own left / right: in a front photo the right hip is on the image left
    const rightOnImageLeft = rh.x < lh.x;
    if (state.view === 'front' && !rightOnImageLeft) warnings.push({ err: true, msg: 'This looks like a BACK photo, but a front photo (patient facing the camera) is needed for ASIS alignment.' });
    if (state.view === 'back' && rightOnImageLeft) warnings.push({ err: true, msg: 'This looks like a FRONT photo, but a back photo (patient\'s back to the camera) is needed for PSIS alignment.' });
    progress('roi', 'done');
  } else if (pose.found) {
    pose.roiInfo = computeROI(pose.landmarks, side, W, H);
    pose.facing = estimateFacing(pose.landmarks, pose.roiInfo.L);
    const v = pose.roiInfo.vis;
    if (v.hip < 0.5 && v.otherHip < 0.5) warnings.push({ msg: `Low landmark visibility (hip ${Math.round(v.hip * 100)}%). ROI may be inaccurate — verify markers.` });
    if (pose.roiInfo.swapped) warnings.push({ msg: 'Selected-side hip had low visibility; the other hip landmark was used for the ROI.' });
    if (pose.facing.facing && pose.facing.facing !== side) {
      warnings.push({ err: true, msg: 'The patient seems to face the other way — please check Left / Right lateral.' });
    }
    progress('roi', 'done');
  } else progress('roi', 'warn');

  // ---- 4. markers ----
  progress('detect', 'active'); await frame();
  const roi = pose.roiInfo ? pose.roiInfo.roi : { x: 0, y: 0, w: W, h: H };
  const rx = Math.floor(roi.x), ry = Math.floor(roi.y);
  const rw = Math.max(1, Math.min(W - rx, Math.ceil(roi.x + roi.w) - rx));
  const rh = Math.max(1, Math.min(H - ry, Math.ceil(roi.y + roi.h) - ry));
  const crop = state.image.getContext('2d', { willReadFrequently: true }).getImageData(rx, ry, rw, rh);
  // the body outline is used only when it agrees with the body points found by the model
  const useMask = pose.personMask && maskLooksValid(pose.personMask, pose.landmarks) ? pose.personMask : null;
  const det = !isLat() ? detectPair({
    lowRes: Math.max(W, H) < LOW_RES_PX,
    image: crop, origin: { x: rx, y: ry }, roi: { x: rx, y: ry, w: rw, h: rh },
    personMask: useMask, hsv: state.hsvOverride || { ...DEFAULT_HSV },
    view: state.view, pair: pose.roiInfo && pose.roiInfo.pair ? pose.roiInfo.pair : null, stickerPct: settings.stickerPct,
  }) : detectRobust({
    lowRes: Math.max(W, H) < LOW_RES_PX,
    image: crop, origin: { x: rx, y: ry }, roi: { x: rx, y: ry, w: rw, h: rh },
    personMask: useMask,
    hsv: state.hsvOverride || { ...DEFAULT_HSV },
    side,
    pose: pose.roiInfo ? { hip: pose.roiInfo.hip, L: pose.roiInfo.L } : null,
    stickerPct: settings.stickerPct,
  });
  progress('detect', det.accepted === roles().length ? 'done' : 'warn');

  // ---- 5. labelling ----
  progress('label', 'active'); await frame();
  state.pose = pose;
  state.detection = det;
  state.ai = {};
  state.markers = {}; state.origin = {}; state.confirmed = {};
  for (const r of roles()) {
    const m = det.markers[r];
    state.ai[r] = { ...m };
    state.markers[r] = { x: m.x, y: m.y };
    state.origin[r] = m.source === 'estimated' ? 'estimated' : 'auto';
    state.confirmed[r] = m.source !== 'estimated';
  }
  state.history = []; state.future = [];
  state.annotCache = null;
  state.savedId = null;
  for (const w of det.warnings) warnings.push({ msg: w });
  state.warnings = warnings;
  state.analysisMs = performance.now() - t0;
  state.focusPending = true;
  progress('label', 'done');
  await frame();
  ov.hidden = true;
  updateNav();
  go('review');
}

/* ======================================================================= */
/* Marker status & history                                                  */
/* ======================================================================= */

function markerStatus(r) {
  const o = state.origin[r];
  if (o === 'estimated') return state.confirmed[r] ? 'Manual' : 'Manual (estimated)';
  if (o === 'manual') return 'Manual';
  return dist(state.markers[r], state.ai[r]) > 0.5 ? 'Manually Adjusted' : 'Auto-Detected';
}

/** Overall Detection_Status, e.g. "Auto-Detected", "Manually Adjusted (ASIS,GT)", "Manual (PSIS)". */
function detectionStatus() {
  const manual = roles().filter(r => markerStatus(r).startsWith('Manual (est') || markerStatus(r) === 'Manual');
  const adjusted = roles().filter(r => markerStatus(r) === 'Manually Adjusted');
  const unconfirmed = roles().filter(r => markerStatus(r) === 'Manual (estimated)');
  if (manual.length) {
    let s = `Manual (${manual.join(',')})`;
    if (unconfirmed.length) s += ` [estimated, unconfirmed: ${unconfirmed.join(',')}]`;
    if (adjusted.length) s += `; Manually Adjusted (${adjusted.join(',')})`;
    return s;
  }
  if (adjusted.length) return `Manually Adjusted (${adjusted.join(',')})`;
  return 'Auto-Detected';
}

const snapshot = () => JSON.stringify({ m: state.markers, o: state.origin, c: state.confirmed });
function restore(s) { const d = JSON.parse(s); state.markers = d.m; state.origin = d.o; state.confirmed = d.c; state.annotCache = null; }
function pushHistory() { state.history.push(snapshot()); if (state.history.length > 100) state.history.shift(); state.future = []; }
function undo() { if (!state.history.length) return; state.future.push(snapshot()); restore(state.history.pop()); refreshReview(); }
function redo() { if (!state.future.length) return; state.history.push(snapshot()); restore(state.future.pop()); refreshReview(); }

function currentResults() {
  if (!state.markers || !state.image) return null;
  if (!isLat()) {
    const a = computeAlign({ markers: state.markers, calDeg: state.cal.deg, width: state.image.width, height: state.image.height });
    if (a) a.kind = 'align';
    return a;
  }
  const knee = state.pose && state.pose.roiInfo && state.pose.roiInfo.vis.knee > 0.3 ? state.pose.roiInfo.knee : null;
  return computeAll({ markers: state.markers, calDeg: state.cal.deg, width: state.image.width, height: state.image.height, side: state.patient.side, knee });
}

/* ======================================================================= */
/* Screen 4 — Review                                                        */
/* ======================================================================= */

let reviewViewer = null, calViewer = null;
let sampling = false;
let pendingPlace = null;

/**
 * Wrong photo? Discard the current analysis and go back to Capture.
 * If it was already auto-saved, the saved record is deleted as well.
 */
async function discardAnalysis() {
  if (!state.image) { go('capture'); return; }
  const saved = !!state.savedId;
  const ok = await confirmDlg(`Discard this photo${saved ? ' and delete it from the patient\'s profile' : ''}? You can then capture or choose another photo for <b>${esc(state.patient ? (state.patient.name || state.patient.id) : '')}</b>.`,
    saved ? 'Discard & delete' : 'Discard', 'danger');
  if (!ok) return;
  if (saved) { try { await store.deleteRecord(state.savedId); } catch (e) { console.error(e); } }
  resetAnalysisKeepPatient();
  setSampling(false);
  toast('Photo discarded. Choose another photo.');
  go('capture');
}

function openToolsSheet() {
  openSheet('Tools', [
    { icon: 'refresh', tone: 'mint', label: 'Detect stickers again', sub: 'Replaces your corrections', onClick: () => $('#rerunBtn').click() },
    { icon: 'target', tone: 'coral', label: 'Tune sticker colour', sub: 'Tap a sticker on the photo', onClick: () => $('#sampleBtn').click() },
    { toggle: true, label: 'Pelvic area box', checked: settings.showROI, onChange: v => { $('#tROI').checked = v; $('#tROI').onchange(); } },
    { toggle: true, label: 'Body points', checked: settings.showSkeleton, onChange: v => { $('#tSkel').checked = v; $('#tSkel').onchange(); } },
    { toggle: true, label: 'Body outline', checked: settings.showMask, onChange: v => { $('#tMask').checked = v; $('#tMask').onchange(); } },
  ]);
}

function showAnalysisDetails() {
  renderAIPanel();
  dialog(`<h2>Analysis details</h2>${$('#aiPanelBody').innerHTML}`);
}

function initReview() {
  $('#toolsBtn').onclick = openToolsSheet;
  $('#aiInfoBtn').onclick = showAnalysisDetails;
  $('#discardBtn').onclick = discardAnalysis;
  $('#discardResultBtn').onclick = discardAnalysis;
  reviewViewer = new Viewer($('#reviewCanvas'), {
    drawOverlay: drawReviewOverlay,
    onDragStart: () => pushHistory(),
    onDrag: (id, p) => {
      state.markers[id] = { x: p.x, y: p.y };
      if (state.origin[id] === 'estimated') state.confirmed[id] = true;
      state.annotCache = null;
      updateReviewInfo(true);
    },
    onDragEnd: (id, moved) => { if (!moved) state.history.pop(); refreshReview(); },
    onLongPress: (ip, sp) => showPlaceMenu(ip, sp),
    onTap: (ip) => { if (sampling) doSample(ip); },
  });
  $('#zoomIn').onclick = () => reviewViewer.zoomBy(1.5);
  $('#zoomOut').onclick = () => reviewViewer.zoomBy(1 / 1.5);
  $('#zoomReset').onclick = () => reviewViewer.fit();
  $('#undoBtn').onclick = undo;
  $('#redoBtn').onclick = redo;
  $('#rerunBtn').onclick = async () => {
    if (state.history.length && !(await confirmDlg('Re-run AI detection? Your manual corrections will be replaced by the new AI result and cannot be undone.', 'Re-run'))) return;
    analyze({ reusePose: true });
  };
  $('#sampleBtn').onclick = () => setSampling(!sampling);
  $('#confirmEstBtn').onclick = () => {
    pushHistory();
    for (const r of roles()) if (state.origin[r] === 'estimated') state.confirmed[r] = true;
    refreshReview();
    toast('Estimated markers confirmed (status: Manual).');
  };
  const bindToggle = (id, key) => {
    const el = $(id);
    el.checked = !!settings[key];
    el.onchange = () => { settings[key] = el.checked; store.saveSettings(settings); reviewViewer.requestRender(); };
  };
  bindToggle('#tROI', 'showROI'); bindToggle('#tSkel', 'showSkeleton'); bindToggle('#tMask', 'showMask');

  $('#placeMenu').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const role = b.dataset.place;
    $('#placeMenu').hidden = true;
    if (role && pendingPlace) {
      pushHistory();
      state.markers[role] = { ...pendingPlace };
      state.origin[role] = 'manual';
      state.confirmed[role] = true;
      refreshReview();
      toast(`${roleName(role)} placed manually.`);
    }
    pendingPlace = null;
  });
  document.addEventListener('pointerdown', (e) => {
    if (!$('#placeMenu').hidden && !e.target.closest('#placeMenu')) { $('#placeMenu').hidden = true; pendingPlace = null; }
  }, true);
}

function showPlaceMenu(ip, sp) {
  pendingPlace = ip;
  const m = $('#placeMenu');
  $('#placeMenuBtns').innerHTML = roles().map(r => `<button data-place="${r}">${esc(roleName(r))}</button>`).join('');
  const r = $('#reviewCanvas').getBoundingClientRect();
  m.hidden = false;
  const mw = m.offsetWidth, mh = m.offsetHeight;
  m.style.left = Math.min(window.innerWidth - mw - 8, Math.max(8, r.left + sp.x - mw / 2)) + 'px';
  m.style.top = Math.min(window.innerHeight - mh - 8, Math.max(8, r.top + sp.y - mh - 20)) + 'px';
}

function setSampling(on) {
  sampling = on;
  $('#sampleHint').hidden = !on;
  $('#sampleBtn').classList.toggle('primary', on);
}

async function doSample(ip) {
  setSampling(false);
  const r = 7;
  const x0 = Math.max(0, Math.round(ip.x) - r - 1), y0 = Math.max(0, Math.round(ip.y) - r - 1);
  const id = state.image.getContext('2d', { willReadFrequently: true }).getImageData(x0, y0, 2 * r + 3, 2 * r + 3);
  const s = sampleColor({ width: id.width, height: id.height, data: id.data }, ip.x - x0, ip.y - y0, r);
  if (!s) { toast('Could not sample a colour there — tap the centre of a sticker.'); return; }
  const sg = s.suggested;
  const ok = await dialog(`<h2>Sampled sticker colour</h2>
    <div class="swatch" style="background:hsl(${s.mean.h.toFixed(0)} ${(s.mean.s * 100).toFixed(0)}% ${(s.mean.v * 50).toFixed(0)}%)"></div>
    <table class="kv"><tr><td>Mean H / S / V</td><td>${s.mean.h.toFixed(1)}° / ${s.mean.s.toFixed(2)} / ${s.mean.v.toFixed(2)} (n=${s.n})</td></tr>
    <tr><td>Suggested hue</td><td>${sg.hMin}° – ${sg.hMax}°</td></tr>
    <tr><td>Suggested S min / V min</td><td>${sg.sMin} / ${sg.vMin}</td></tr>
    </table>
    <p class="small muted">Used for this photo only. Other photos keep the standard green setting.</p>`,
  [{ label: 'Cancel', value: false }, { label: 'Apply & re-run', value: true, cls: 'primary' }]);
  if (!ok) return;
  state.hsvOverride = { ...sg };
  analyze({ reusePose: true });
}

/** Initial view: zoom onto the AI pelvic ROI (or the three markers) so stickers are visible. */
function focusPelvis(v) {
  const r = state.pose && state.pose.roiInfo ? state.pose.roiInfo.roi : null;
  if (r) { v.fitRect(r, 1.1); return; }
  const xs = roles().map(k => state.markers[k].x), ys = roles().map(k => state.markers[k].y);
  const pad = 0.15 * Math.max(state.image.width, state.image.height);
  v.fitRect({ x: Math.min(...xs) - pad, y: Math.min(...ys) - pad, w: Math.max(...xs) - Math.min(...xs) + 2 * pad, h: Math.max(...ys) - Math.min(...ys) + 2 * pad }, 1);
}

let reviewImage = null;
function enterReview() {
  if (reviewImage !== displayImage() || state.focusPending) {
    reviewViewer.setImage(displayImage());
    focusPelvis(reviewViewer);
    reviewImage = displayImage(); state.focusPending = false;
  }
  refreshReview();
}

function refreshReview() {
  state.annotCache = null;
  reviewViewer.setHandles(roles().map(r => ({
    id: r, x: state.markers[r].x, y: state.markers[r].y, color: COLORS[r], draggable: true,
    label: state.origin[r] === 'auto' ? `${roleName(r)} ${Math.round(state.ai[r].conf * 100)}%` : (markerStatus(r) === 'Manual (estimated)' ? `${roleName(r)} ?` : roleName(r)),
    estimated: markerStatus(r) === 'Manual (estimated)',
    labelPos: labelPos(r),
  })));
  updateReviewInfo(false);
}

/** ASIS label on the anterior side, PSIS on the posterior side, GT below — avoids overlaps. */
function labelPos(r) {
  if (r === 'R' || r === 'L') { const o = state.markers[r === 'R' ? 'L' : 'R']; return state.markers[r].x <= o.x ? 'left' : 'right'; }
  if (r === 'GT') return 'below';
  const anteriorLeft = state.patient.side !== 'R';
  return (r === 'ASIS') === anteriorLeft ? 'left' : 'right';
}

/** APT outside ±40° is not physiologically realistic → almost certainly wrong markers. */
const APT_PLAUSIBLE = 40, ALIGN_PLAUSIBLE = 15;
function implausibleRes(res) {
  if (!res) return '';
  if (res.kind === 'align') return res.abs > ALIGN_PLAUSIBLE ? `${pairName()} alignment ${fmt2(res.abs)}° is larger than expected (> ${ALIGN_PLAUSIBLE}°). Check that both markers are on the stickers and that the phone was level.` : '';
  return implausibleText(res.apt);
}
function implausibleText(apt) {
  return Number.isFinite(apt) && Math.abs(apt) > APT_PLAUSIBLE
    ? `APT ${fmt2(apt)}° is outside the realistic range (±${APT_PLAUSIBLE}°). The markers are almost certainly on the wrong spots — go back to Review and drag ASIS, PSIS and GT onto the stickers.`
    : '';
}

function updateReviewInfo(dragging) {
  if (dragging) {
    // live update during drag: handles + angles only
    reviewViewer.handles.forEach(h => { h.x = state.markers[h.id].x; h.y = state.markers[h.id].y; });
  }
  const res = currentResults();
  $('#liveAngles').innerHTML = !res ? '' : res.kind === 'align'
    ? `<span>${pairName()} ${fmt2(res.abs)}°</span><span>${esc(res.interpretation)}</span>`
    : `<span>APT ${fmt2(res.apt)}°</span><span>raw ${fmt2(res.rawAPT)}°</span>${state.cal.deg ? `<span>cal ${fmt2(state.cal.deg)}°</span>` : ''}`;
  if (dragging) { reviewViewer.requestRender(); return; }

  $('#undoBtn').disabled = !state.history.length;
  $('#redoBtn').disabled = !state.future.length;
  $('#markerChips').innerHTML = roles().map(r => {
    const st = markerStatus(r);
    const conf = state.origin[r] === 'auto' ? state.ai[r].conf : null;
    const low = conf !== null && conf < 0.6;
    return `<div class="chip ${low ? 'low' : ''}" style="border-color:${COLORS[r]}">
      <div class="c-name" style="color:${COLORS[r]}">${roleName(r)}</div>
      <div class="c-conf">${conf !== null ? `${Math.round(conf * 100)}%` : esc({ 'Manually Adjusted': 'Adjusted', 'Manual (estimated)': 'Check', Manual: 'Manual' }[st] || st)}</div></div>`;
  }).join('');
  const ws = [...state.warnings];
  if (implausibleRes(res)) ws.unshift({ err: true, msg: implausibleRes(res) });
  const est = roles().filter(r => markerStatus(r) === 'Manual (estimated)');
  $('#confirmEstBtn').hidden = !est.length;
  $('#reviewWarnings').innerHTML = ws.map(w => `<li class="${w.err ? 'err' : ''}">${esc(w.msg)}</li>`).join('');
  const pill = $('#notesPill');
  pill.hidden = !ws.length;
  if (ws.length) {
    pill.className = 'notes-pill' + (ws.some(w => w.err) ? ' err' : '');
    pill.textContent = `⚠ ${ws.length === 1 ? '1 note' : ws.length + ' notes'} — please check · tap to read`;
    pill.onclick = () => dialog(`<h2>Notes</h2><ul class="warnings">${$('#reviewWarnings').innerHTML}</ul>`);
  }
  renderAIPanel();
  reviewViewer.requestRender();
}

function drawReviewOverlay(ctx, v, { inLoupe }) {
  const px = n => n / v.scale; // screen px → image units
  const p = state.pose;
  if (!inLoupe && settings.showMask && p && p.maskCanvas) {
    ctx.save(); ctx.imageSmoothingEnabled = true;
    ctx.drawImage(p.maskCanvas, 0, 0, state.image.width, state.image.height);
    ctx.restore();
  }
  if (settings.showROI && p && p.roiInfo) {
    const r = p.roiInfo.roi;
    ctx.save(); ctx.setLineDash([px(8), px(6)]); ctx.strokeStyle = '#fab005'; ctx.lineWidth = px(2);
    ctx.strokeRect(r.x, r.y, r.w, r.h);
    ctx.setLineDash([]);
    if (!inLoupe) { ctx.fillStyle = '#fab005'; ctx.font = `600 ${px(12)}px system-ui`; ctx.fillText('Pelvic area', r.x + px(4), r.y - px(5)); }
    // candidate blobs (transparency): valid = white, rejected = grey
    if (state.detection) {
      for (const c of state.detection.candidates) {
        ctx.strokeStyle = c.reject ? 'rgba(160,160,160,.8)' : 'rgba(255,255,255,.9)';
        ctx.lineWidth = px(1.2);
        ctx.strokeRect(c.bbox.x - px(2), c.bbox.y - px(2), c.bbox.w + px(4), c.bbox.h + px(4));
      }
    }
    ctx.restore();
  }
  if (settings.showSkeleton && p && p.found) {
    const L = p.landmarks;
    ctx.save(); ctx.strokeStyle = 'rgba(0,230,255,.9)'; ctx.lineWidth = px(2.5);
    for (const [a, b] of SKELETON) { ctx.beginPath(); ctx.moveTo(L[a].x, L[a].y); ctx.lineTo(L[b].x, L[b].y); ctx.stroke(); }
    for (let i = 0; i < L.length; i++) {
      ctx.fillStyle = L[i].visibility > 0.5 ? '#00e6ff' : 'rgba(255,80,80,.9)';
      ctx.beginPath(); ctx.arc(L[i].x, L[i].y, px(3.5), 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
  }
  if ((settings.showSkeleton || settings.showROI) && p && p.roiInfo) {
    const h = p.roiInfo.hip, s = px(7);
    ctx.save(); ctx.fillStyle = '#ff3bd4'; ctx.strokeStyle = '#fff'; ctx.lineWidth = px(1.5);
    ctx.beginPath(); ctx.moveTo(h.x, h.y - s); ctx.lineTo(h.x + s, h.y); ctx.lineTo(h.x, h.y + s); ctx.lineTo(h.x - s, h.y); ctx.closePath(); ctx.fill(); ctx.stroke();
    if (!inLoupe) { ctx.fillStyle = '#ff3bd4'; ctx.font = `600 ${px(11)}px system-ui`; ctx.fillText('Hip', h.x + s + px(3), h.y + px(4)); }
    ctx.restore();
  }
  drawMarkerLines(ctx, px);
}

function drawMarkerLines(ctx, px) {
  const m = state.markers;
  if (!m) return;
  if (!isLat()) {
    const hi = m.R.y <= m.L.y ? m.R : m.L, c = state.cal.deg / RAD, Lw = state.image.width * 2;
    ctx.save();
    ctx.setLineDash([px(10), px(6)]); ctx.strokeStyle = 'rgba(21,170,191,.95)'; ctx.lineWidth = px(1.6);
    ctx.beginPath(); ctx.moveTo(hi.x - Math.cos(c) * Lw, hi.y - Math.sin(c) * Lw); ctx.lineTo(hi.x + Math.cos(c) * Lw, hi.y + Math.sin(c) * Lw); ctx.stroke();
    ctx.setLineDash([]); ctx.strokeStyle = '#ff922b'; ctx.lineWidth = px(3);
    ctx.beginPath(); ctx.moveTo(m.R.x, m.R.y); ctx.lineTo(m.L.x, m.L.y); ctx.stroke();
    ctx.restore();
    return;
  }
  ctx.save();
  // calibrated horizontal through ASIS
  const c = state.cal.deg / RAD, L = state.image.width * 2;
  ctx.setLineDash([px(10), px(6)]); ctx.strokeStyle = 'rgba(21,170,191,.95)'; ctx.lineWidth = px(1.6);
  ctx.beginPath(); ctx.moveTo(m.ASIS.x - Math.cos(c) * L, m.ASIS.y - Math.sin(c) * L); ctx.lineTo(m.ASIS.x + Math.cos(c) * L, m.ASIS.y + Math.sin(c) * L); ctx.stroke();
  ctx.setLineDash([]);
  ctx.strokeStyle = 'rgba(210,210,210,.95)'; ctx.lineWidth = px(2);
  ctx.beginPath(); ctx.moveTo(m.ASIS.x, m.ASIS.y); ctx.lineTo(m.GT.x, m.GT.y); ctx.lineTo(m.PSIS.x, m.PSIS.y); ctx.stroke();
  ctx.strokeStyle = '#ff922b'; ctx.lineWidth = px(3);
  ctx.beginPath(); ctx.moveTo(m.ASIS.x, m.ASIS.y); ctx.lineTo(m.PSIS.x, m.PSIS.y); ctx.stroke();
  ctx.restore();
}

/* ---------- AI pipeline transparency panel ---------- */

function renderAIPanel() {
  const p = state.pose || {}, d = state.detection || {}, info = poseInfo();
  const row = (k, v) => `<tr><td>${k}</td><td>${v}</td></tr>`;
  const pct = v => (v === undefined || v === null ? '—' : `${Math.round(v * 100)}%`);
  const lm = p.landmarks;
  const vis = i => (lm ? pct(lm[i].visibility) : '—');
  const hipGT = aiHipToGT();
  const rej = d.stats ? d.stats.rejected : null;
  $('#aiPanelBody').innerHTML = `<table class="kv">
    ${row('Pose model', esc(p.modelName || info.modelName || 'not loaded'))}
    ${row('Framework', `MediaPipe Tasks Vision ${TASKS_VISION_VERSION} (WASM, on-device)`)}
    ${row('Delegate', esc((p.delegate || info.delegate || '—') + (p.cpuReason ? ` (fallback: ${p.cpuReason})` : '')))}
    ${row('Model load time', info.loadMs ? `${Math.round(info.loadMs)} ms` : '—')}
    ${row('Inference time', p.inferenceMs ? `${Math.round(p.inferenceMs)} ms (input ${p.inputSize ? p.inputSize.join('×') : '—'})` : '—')}
    ${row('Person detected', p.error ? `error: ${esc(p.error)}` : p.found ? 'yes' : 'no')}
    ${row('Visibility L hip / R hip', `${vis(23)} / ${vis(24)}`)}
    ${row('Visibility L knee / R knee', `${vis(25)} / ${vis(26)}`)}
    ${p.roiInfo ? row('ROI hip landmark', `${p.roiInfo.hipIdx === 23 ? 'left (23)' : 'right (24)'}${p.roiInfo.swapped ? ' — swapped (low visibility)' : ''}`) : ''}
    ${p.roiInfo ? row('Scale L', `${p.roiInfo.L.toFixed(1)} px (${p.roiInfo.Lsource})`) : ''}
    ${p.roiInfo ? row('Pelvic ROI', `${Math.round(p.roiInfo.roi.w)}×${Math.round(p.roiInfo.roi.h)} px at (${Math.round(p.roiInfo.roi.x)}, ${Math.round(p.roiInfo.roi.y)})`) : ''}
    ${p.personMask ? row('Person mask coverage', `${(p.personMask.coverage * 100).toFixed(1)}% (thr ${settings.maskThreshold}, dilate ${Math.round(p.dilatePx || settings.maskDilatePx)}px)`) : ''}
    ${p.facing ? row('Facing (AI)', p.facing.facing ? `${p.facing.facing === 'L' ? 'anterior image-left (Left Lateral)' : 'anterior image-right (Right Lateral)'} · ${p.facing.votes.map(v => esc(v.src)).join(', ')}` : 'undetermined') : ''}
    ${row('Green pixels (HSV) / removed by mask', d.stats ? `${d.stats.hsvPixels} / ${d.stats.maskedOut}` : '—')}
    ${row('Green candidates found', d.stats ? `${d.stats.components}` : '—')}
    ${row('Passed shape/size filters', d.stats ? `${d.stats.valid}${rej ? ` (rejected: circ ${rej.circularity}, aspect ${rej.aspect}, size ${rej.size}, weak colour ${rej.colour || 0})` : ''}` : '—')}
    ${row('Accepted as markers', d.accepted !== undefined ? `${d.accepted} of ${roles().length}` : '—')}
    ${row('Colour pass', d.pass ? (d.pass === 'small-photo' ? `small-photo pass (previous ${esc(d.previousPass.pass)} pass found ${d.previousPass.accepted})` : d.pass === 'low-light' ? `low-light (standard pass found ${d.firstPass.accepted})` : `standard${d.secondPass ? ` (low-light pass also tried: ${d.secondPass.accepted})` : ''}`) + (d.hsvUsed ? ` · H ${d.hsvUsed.hMin}–${d.hsvUsed.hMax}°, S≥${d.hsvUsed.sMin}, V≥${d.hsvUsed.vMin}` : '') : '—')}
    ${roles().map(r => row(`${roleName(r)} confidence`, state.ai ? (state.ai[r].source === 'estimated' ? 'not found (estimated)' : pct(state.ai[r].conf)) : '—')).join('')}
    ${row('AI hip → GT sticker distance', hipGT !== null ? `${hipGT.toFixed(1)} px` : '—')}
    ${row('Detection time', d.ms ? `${Math.round(d.ms)} ms` : '—')}
    ${row('Total analysis', state.analysisMs ? `${Math.round(state.analysisMs)} ms` : '—')}
    ${row('Image', state.image ? `${state.image.width}×${state.image.height} px · ${esc(state.imageInfo.source)}${state.imageInfo.orientation > 1 ? ` · EXIF ${state.imageInfo.orientation} (${esc(state.imageInfo.exifAppliedBy)})` : ''}${state.imageInfo.scaled < 1 ? ` · downscaled ×${state.imageInfo.scaled.toFixed(2)}` : ''}` : '—')}
  </table>
  <p class="small muted">The pose model only isolates the person and the pelvic region. Final ASIS/PSIS/GT coordinates come from the green sticker centroids (or your manual correction).</p>`;
}

function aiHipToGT() {
  const p = state.pose;
  if (!p || !p.roiInfo || !state.markers || !isLat()) return null;
  return dist(p.roiInfo.hip, state.markers.GT);
}

/* ======================================================================= */
/* Screen 5 — Calibration                                                   */
/* ======================================================================= */

function initCalibrate() {
  calViewer = new Viewer($('#calCanvas'), {
    drawOverlay: drawCalOverlay,
    onDrag: (id, p) => {
      const mode = state.cal.mode;
      state.cal.lines[mode][id === 'R1' ? 0 : 1] = { x: p.x, y: p.y };
      state.cal.deg = referenceLineOffset(state.cal.lines[mode][0], state.cal.lines[mode][1], mode);
      state.annotCache = null;
      calViewer.handles.forEach(h => { if (h.id === id) { h.x = p.x; h.y = p.y; } });
      updateCalInfo();
    },
  });
  $('#calZoomIn').onclick = () => calViewer.zoomBy(1.5);
  $('#calZoomOut').onclick = () => calViewer.zoomBy(1 / 1.5);
  $('#calZoomReset').onclick = () => calViewer.fit();
  $$('input[name="calMode"]').forEach(r => r.addEventListener('change', () => setCalMode(r.value)));
  $('#calInput').addEventListener('input', () => {
    const v = parseFloat($('#calInput').value);
    if (!Number.isFinite(v)) return;
    if (state.cal.mode !== 'manual') { $$('input[name="calMode"]').forEach(r => { r.checked = r.value === 'manual'; }); state.cal.mode = 'manual'; setCalHandles(); }
    state.cal.manual = Math.max(-45, Math.min(45, v));
    state.cal.deg = state.cal.manual;
    state.annotCache = null;
    updateCalInfo(false);
  });
}

function defaultLine(mode) {
  const W = state.image.width, H = state.image.height;
  const m = state.markers;
  if (mode === 'plumb') return [{ x: W * 0.12, y: H * 0.15 }, { x: W * 0.12, y: H * 0.85 }];
  const lowY = m ? (isLat() ? m.GT.y : Math.max(m.R.y, m.L.y)) : H * 0.5;
  const y = Math.min(H * 0.95, lowY + H * 0.3);
  return [{ x: W * 0.15, y }, { x: W * 0.85, y }];
}

function setCalMode(mode) {
  const c = state.cal;
  c.mode = mode;
  if (mode === 'none') c.deg = 0;
  else if (mode === 'sensor') c.deg = c.sensor ?? 0;
  else if (mode === 'manual') c.deg = c.manual || 0;
  else {
    if (!c.lines[mode]) c.lines[mode] = defaultLine(mode);
    c.deg = referenceLineOffset(c.lines[mode][0], c.lines[mode][1], mode);
  }
  state.annotCache = null;
  setCalHandles();
  updateCalInfo();
}

function setCalHandles() {
  const mode = state.cal.mode;
  const hs = roles().map(r => ({ id: r, x: state.markers[r].x, y: state.markers[r].y, color: COLORS[r], label: roleName(r), draggable: false, dim: true, labelPos: labelPos(r) }));
  if (mode === 'horizontal' || mode === 'plumb') {
    const [a, b] = state.cal.lines[mode];
    hs.push({ id: 'R1', x: a.x, y: a.y, color: '#15aabf', label: 'Ref 1', draggable: true });
    hs.push({ id: 'R2', x: b.x, y: b.y, color: '#15aabf', label: 'Ref 2', draggable: true });
  }
  calViewer.setHandles(hs);
}

let calImage = null;
function enterCalibrate() {
  if (calImage !== state.image) { calViewer.setImage(state.image); calViewer.fit(); calImage = state.image; }
  const c = state.cal;
  $('#calSensorOpt').hidden = c.sensor === null || c.sensor === undefined;
  $$('input[name="calMode"]').forEach(r => { r.checked = r.value === c.mode; });
  setCalMode(c.mode);
}

function updateCalInfo(syncInput = true) {
  const c = state.cal;
  if (syncInput) $('#calInput').value = round2(c.deg).toFixed(2);
  const hints = {
    none: 'Using the true image horizontal (offset 0°). Choose another reference if the tripod was not perfectly level.',
    horizontal: 'Drag Ref 1 and Ref 2 onto a line that is truly horizontal in the room (floor/wall edge).',
    plumb: 'Drag Ref 1 and Ref 2 onto a hanging plumb line or a truly vertical edge.',
    sensor: `Device level sensor at capture: ${fmt2(c.sensor ?? 0)}° (phone roll).`,
    manual: 'Type the calibration offset in degrees (positive = reference appears rotated clockwise).',
  };
  $('#calHint').textContent = hints[c.mode];
  const res = currentResults();
  $('#calAngles').innerHTML = `<span>Offset ${fmt2(c.deg)}°</span>${!res ? '' : res.kind === 'align' ? `<span>${pairName()} ${fmt2(res.abs)}° · ${esc(res.interpretation)}</span>` : `<span>APT ${fmt2(res.apt)}° (raw ${fmt2(res.rawAPT)}°)</span>`}`;
  calViewer.requestRender();
}

function drawCalOverlay(ctx, v) {
  const px = n => n / v.scale;
  const c = state.cal;
  if (c.mode === 'horizontal' || c.mode === 'plumb') {
    const [a, b] = c.lines[c.mode];
    ctx.save(); ctx.strokeStyle = '#15aabf'; ctx.lineWidth = px(3);
    ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    ctx.restore();
  }
  // true horizontal grid as seen in the photo (rotated by the offset), every 10 % of height
  const W = state.image.width, H = state.image.height, t = c.deg / RAD;
  ctx.save(); ctx.strokeStyle = 'rgba(255,255,255,.25)'; ctx.lineWidth = px(1);
  for (let i = 1; i < 10; i++) {
    const cy = H * i / 10;
    ctx.beginPath(); ctx.moveTo(W / 2 - Math.cos(t) * W, cy - Math.sin(t) * W); ctx.lineTo(W / 2 + Math.cos(t) * W, cy + Math.sin(t) * W); ctx.stroke();
  }
  ctx.restore();
  drawMarkerLines(ctx, px);
}

/* ======================================================================= */
/* Screen 6 — Results                                                       */
/* ======================================================================= */

function annotState() {
  const res = currentResults();
  const p = state.patient;
  return {
    image: displayImage(),
    markers: state.markers,
    res,
    calDeg: state.cal.deg,
    side: p.side,
    view: state.view,
    patient: { id: p.id, session: p.session + (p.trial === 2 ? ' · Trial 2' : '') + (p.examinerNo === 2 ? ' · Examiner 2' : ''), dateText: state.capturedAt.toLocaleString() + (p.examiner ? ` · Examiner ${p.examiner}` : '') },
    status: detectionStatus(),
    roi: state.pose && state.pose.roiInfo ? state.pose.roiInfo.roi : null,
    knee: res && res.kind !== 'align' && Number.isFinite(res.femurIncl) ? state.pose.roiInfo.knee : null,
  };
}

/** Full-resolution annotated canvas (cached until markers/calibration/options change). */
function annotated() {
  const key = JSON.stringify([state.markers, state.cal.deg, settings.exportGrid, settings.exportROI, settings.showFemur, settings.whiteBg !== false, !!state.viewImage, state.patient]);
  if (state.annotCache && state.annotCache.key === key) return state.annotCache;
  const canvas = ex.renderAnnotated(annotState(), { grid: settings.exportGrid, roi: settings.exportROI, femur: settings.showFemur });
  state.annotCache = { key, canvas, jpeg: null, png: null };
  return state.annotCache;
}

async function annotatedBlob(type) {
  const a = annotated();
  if (type === 'png') return a.png || (a.png = await ex.canvasToBlob(a.canvas, 'image/png'));
  return a.jpeg || (a.jpeg = await ex.canvasToBlob(a.canvas, 'image/jpeg', 0.9));
}

let previewURL = null;
async function enterResults() {
  const res = currentResults();
  if (!res) return;
  const p = state.patient;
  $('#rName').textContent = p.name || p.id;
  const tail = `${p.session} · Trial ${p.trial || 1}${p.examinerNo === 2 ? ' · Examiner 2' : ''}`;
  const nm = nextMeasure();
  $('#newPatientBtn').innerHTML = nm ? `<span class="ra mint"><svg><use href="#i-chev"/></svg></span>Next: ${esc(MEASURES[nm].short)}` : `<span class="ra mint"><svg><use href="#i-plus"/></svg></span>New`;
  if (res.kind === 'align') {
    $('#rApt').textContent = `${fmt2(res.abs)}°`;
    $('#rSub').textContent = `${MEASURES[state.measure].name} · ${tail}`;
    drawTilt(res.deg);
    $('#rInterp').innerHTML = `<span class="pill ${res.higher === 'Level' ? 'neu' : 'ant'}">${esc(res.interpretation)}</span>`;
    $('#rImplausible').textContent = implausibleRes(res);
    $('#rImplausible').hidden = !implausibleRes(res);
    $('#rRaw').textContent = `${fmt2(Math.abs(res.rawDeg))}°`;
    $('#rCal').textContent = `${fmt2(state.cal.deg)}°`;
    $('#rStatus').textContent = detectionStatus();
    $('#rMarkers').innerHTML = `<tr><th>Marker</th><th>X</th><th>Y</th><th>X′ (cal)</th><th>Y′ (cal)</th><th>Conf.</th></tr>` +
      roles().map(r => `<tr><td style="color:${COLORS[r]};font-weight:800">${roleName(r)}</td><td>${fmt2(res.raw[r].x)}</td><td>${fmt2(res.raw[r].y)}</td><td>${fmt2(res.cal[r].x)}</td><td>${fmt2(res.cal[r].y)}</td><td>${state.origin[r] === 'auto' ? Math.round(state.ai[r].conf * 100) + '%' : '—'}</td></tr>`).join('');
    $('#retestBtn').hidden = state.patient.trial === 2;
    autoSave();
    await makePreview();
    return;
  }
  $('#rApt').textContent = `${fmt2(res.apt)}°`;
  $('#rSub').textContent = `${p.id} · ${tail} · ${p.side === 'R' ? 'Right' : 'Left'} lateral`;
  drawGauge(res.apt);
  const kind = res.apt > 0.005 ? ['ant', 'Anterior tilt'] : res.apt < -0.005 ? ['post', 'Posterior tilt'] : ['neu', 'Neutral'];
  $('#rInterp').innerHTML = `<span class="pill ${kind[0]}">${kind[1]}</span>`;
  const st = detectionStatus();
  $('#rStatusShort').textContent = st.startsWith('Auto') ? 'Auto' : st.startsWith('Manually') ? 'Adjusted' : 'Manual';
  $('#rImplausible').textContent = implausibleText(res.apt);
  $('#rImplausible').hidden = !implausibleText(res.apt);
  $('#rRaw').textContent = `${fmt2(res.rawAPT)}°`;
  $('#rCal').textContent = `${fmt2(state.cal.deg)}°`;
  $('#rFemur').textContent = Number.isFinite(res.femurIncl) ? `${fmt2(res.femurIncl)}°` : '—';
  $('#rStatus').textContent = detectionStatus();
  $('#rMarkers').innerHTML = `<tr><th>Marker</th><th>X</th><th>Y</th><th>X′ (cal)</th><th>Y′ (cal)</th><th>Conf.</th></tr>` +
    ROLES.map(r => `<tr><td style="color:${COLORS[r]};font-weight:800">${r}</td><td>${fmt2(res.raw[r].x)}</td><td>${fmt2(res.raw[r].y)}</td><td>${fmt2(res.cal[r].x)}</td><td>${fmt2(res.cal[r].y)}</td><td>${state.origin[r] === 'auto' ? Math.round(state.ai[r].conf * 100) + '%' : '—'}</td></tr>`).join('') +
    `<tr><td colspan="6" class="muted small">${ROLES.map(r => `${r}: ${markerStatus(r)}`).join(' · ')}</td></tr>`;
  $('#saveBtn').textContent = state.savedId ? '✓ Saved to patient profile' : '💾 Save record';
  $('#retestBtn').hidden = state.patient.trial === 2;
  autoSave();
  await makePreview();
}

async function makePreview() {
  const img = $('#rPreview');
  img.removeAttribute('src');
  await frame();
  // small preview (fast) from the full-res annotated canvas
  const a = annotated().canvas;
  const s = Math.min(1, 1100 / Math.max(a.width, a.height));
  const c = document.createElement('canvas');
  c.width = Math.round(a.width * s); c.height = Math.round(a.height * s);
  c.getContext('2d').drawImage(a, 0, 0, c.width, c.height);
  const b = await ex.canvasToBlob(c, 'image/jpeg', 0.85);
  if (previewURL) URL.revokeObjectURL(previewURL);
  previewURL = URL.createObjectURL(b);
  img.src = previewURL;
}

/** Results are saved automatically (and updated after any later change). */
async function autoSave() {
  try {
    const rec = await saveCurrent({ auto: true });
    if (rec) toast(`Saved automatically to ${rec.Patient_Name || rec.Patient_ID}'s profile ✓`);
    updateResultAgreement();
  } catch (e) { console.error(e); toast('Auto-save failed: ' + e.message); }
}

/** Under the APECS box on Results: this patient's difference + study validity so far. */
async function updateResultAgreement() {
  const el = $('#rAgree');
  const res = currentResults();
  const apecs = parseFloat($('#rApecs').value);
  let html = '';
  if (res && Number.isFinite(apecs)) {
    const d = (res.kind === 'align' ? res.abs : res.apt) - apecs, ok = Math.abs(d) <= settings.valLoaLimit;
    html += `<div>Difference <b>${d >= 0 ? '+' : ''}${fmt2(d)}°</b> · ${ok ? `<span class="ok-txt">✓ good agreement</span>` : `<span class="bad-txt">✗ more than ±${fmt2(settings.valLoaLimit)}°</span>`}</div>`;
  }
  el.innerHTML = html;
}

let apecsTimer = 0;
const numOrBlank = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : ''; };

/** Build the record object: all CSV columns (+ extra fields). */
function buildRecord() {
  const res = currentResults();
  const p = state.patient, pose = state.pose || {};
  const conf = r => (state.origin[r] === 'auto' ? round2(state.ai[r].conf) : '');
  const calMethod = { none: 'image horizontal', horizontal: 'horizontal reference line', plumb: 'plumb reference line', sensor: 'device level sensor', manual: 'manual entry' }[state.cal.mode];
  const aiModel = pose.found ? (pose.modelName || poseInfo().modelName) : (pose.error ? 'none (model unavailable; colour-only)' : 'BlazePose (no person detected; colour-only)');
  if (res && res.kind === 'align') {
    return {
      Patient_ID: p.id, Patient_Name: p.name || '', Session: p.session,
      Side: state.view === 'back' ? 'Back view' : 'Front view',
      ASIS_X: '', ASIS_Y: '', PSIS_X: '', PSIS_Y: '', GT_X: '', GT_Y: '',
      Calibration_Deg: round2(state.cal.deg), Calibrated_APT_Deg: '',
      Detection_Status: detectionStatus(), Timestamp: ex.isoLocal(state.capturedAt),
      Raw_APT_Deg: '', APT_Deg_Integer: '', Femur_Incl_Deg: '', ASIS_Conf: '', PSIS_Conf: '', GT_Conf: '',
      AI_Model: aiModel, Inference_ms: pose.inferenceMs ? Math.round(pose.inferenceMs) : '',
      Image_Width: state.image.width, Image_Height: state.image.height,
      APECS_APT_Deg: '', AI_Hip_to_GT_px: '', Trial: p.trial || 1,
      Measure: state.measure, Examiner_No: p.examinerNo || 1,
      Alignment_Deg: round2(res.deg), Alignment_Abs_Deg: round2(res.abs), Higher_Side: res.higher,
      R_X: round2(res.raw.R.x), R_Y: round2(res.raw.R.y), L_X: round2(res.raw.L.x), L_Y: round2(res.raw.L.y),
      R_Conf: conf('R'), L_Conf: conf('L'),
      APECS_Align_Deg: numOrBlank($('#rApecs').value),
      Examiner: p.examiner, Notes: p.notes, Interpretation: `${MEASURES[state.measure].name}: ${res.interpretation}`,
      CalibrationMethod: calMethod, Delegate: pose.delegate || '', TasksVisionVersion: TASKS_VISION_VERSION, App_Version: ex.APP_VERSION,
      ColourPass: state.detection ? state.detection.pass : '',
      MarkerStatus: Object.fromEntries(roles().map(r => [r, markerStatus(r)])),
      Full: { align: res.deg, rawAlign: res.rawDeg, cal: state.cal.deg, markers: state.markers, calibrated: res.cal, view: state.view },
    };
  }
  const hipGT = aiHipToGT();
  return {
    Measure: 'APT', Examiner_No: p.examinerNo || 1,
    Patient_ID: p.id,
    Patient_Name: p.name || '',
    Session: p.session,
    Side: p.side === 'R' ? 'Right Lateral' : 'Left Lateral',
    ASIS_X: round2(res.raw.ASIS.x), ASIS_Y: round2(res.raw.ASIS.y),
    PSIS_X: round2(res.raw.PSIS.x), PSIS_Y: round2(res.raw.PSIS.y),
    GT_X: round2(res.raw.GT.x), GT_Y: round2(res.raw.GT.y),
    Calibration_Deg: round2(state.cal.deg),
    Calibrated_APT_Deg: round2(res.apt),
    Detection_Status: detectionStatus(),
    Timestamp: ex.isoLocal(state.capturedAt),
    Raw_APT_Deg: round2(res.rawAPT),
    APT_Deg_Integer: res.aptInteger,
    Femur_Incl_Deg: Number.isFinite(res.femurIncl) ? round2(res.femurIncl) : '',
    ASIS_Conf: conf('ASIS'), PSIS_Conf: conf('PSIS'), GT_Conf: conf('GT'),
    AI_Model: pose.found ? (pose.modelName || poseInfo().modelName) : (pose.error ? 'none (model unavailable; colour-only)' : 'BlazePose (no person detected; colour-only)'),
    Inference_ms: pose.inferenceMs ? Math.round(pose.inferenceMs) : '',
    Image_Width: state.image.width, Image_Height: state.image.height,
    APECS_APT_Deg: numOrBlank($('#rApecs').value),
    AI_Hip_to_GT_px: hipGT !== null ? round2(hipGT) : '',
    Trial: p.trial || 1,
    // ---- not in CSV ----
    Examiner: p.examiner, Notes: p.notes,
    Interpretation: res.interpretation,
    CalibrationMethod: { none: 'image horizontal', horizontal: 'horizontal reference line', plumb: 'plumb reference line', sensor: 'device level sensor', manual: 'manual entry' }[state.cal.mode],
    Delegate: pose.delegate || '',
    TasksVisionVersion: TASKS_VISION_VERSION,
    App_Version: ex.APP_VERSION,
    ColourPass: state.detection ? state.detection.pass : '',
    MarkerStatus: Object.fromEntries(ROLES.map(r => [r, markerStatus(r)])),
    Full: { apt: res.apt, rawAPT: res.rawAPT, femurIncl: res.femurIncl, cal: state.cal.deg, markers: state.markers, calibrated: res.cal },
  };
}

async function thumbBlob(canvas) {
  const s = 200 / Math.max(canvas.width, canvas.height);
  const c = document.createElement('canvas');
  c.width = Math.round(canvas.width * s); c.height = Math.round(canvas.height * s);
  c.getContext('2d').drawImage(canvas, 0, 0, c.width, c.height);
  return ex.canvasToBlob(c, 'image/jpeg', 0.8);
}

const curApecsField = () => (isLat() ? 'APECS_APT_Deg' : 'APECS_Align_Deg');
async function saveCurrent({ auto = false } = {}) {
  const unconfirmed = unconfirmedMarkers();
  if (unconfirmed.length) {
    $('#saveBtn').textContent = '💾 Save record (confirm estimated markers first)';
    if (!auto) dialog(`<p><b>${esc(unconfirmed.map(roleName).join(', '))}</b> ${unconfirmed.length > 1 ? 'are' : 'is'} still at an estimated position. Drag ${unconfirmed.length > 1 ? 'them' : 'it'} onto the sticker on the Markers screen before saving.</p>`);
    return null;
  }
  // never lose an APECS value entered elsewhere (Validation table / patient profile)
  if (state.savedId && $('#rApecs').value.trim() === '') {
    const old = await store.getRecord(state.savedId);
    const f = curApecsField();
    if (old && old[f] !== '' && old[f] != null) $('#rApecs').value = old[f];
  }
  const rec = buildRecord();
  rec.annotatedJpeg = await annotatedBlob('jpg');
  rec.thumb = await thumbBlob(annotated().canvas);
  if (state.savedId) rec.id = state.savedId;
  state.savedId = await store.saveRecord(rec);
  rec.id = state.savedId;
  $('#saveBtn').textContent = '✓ Saved to patient profile';
  if (!auto) toast(`Saved to ${rec.Patient_Name || rec.Patient_ID}'s profile ✓`);
  return rec;
}

async function pdfForRecord(rec, jpegBlob, w, h, withValidation) {
  // Downscale for the PDF (≤ 1800 px) to keep the file small
  const bmp = await createImageBitmap(jpegBlob);
  const s = Math.min(1, 1800 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close && bmp.close();
  const url = c.toDataURL('image/jpeg', 0.88);
  const v = withValidation ? await validationSummary(true) : null;
  return ex.buildReportPDF(rec, url, w || c.width, h || c.height, v);
}

/** Downscaled JPEG data URL of a stored photo blob. */
async function photoDataURL(blob, maxSide = 1300) {
  const bmp = await createImageBitmap(blob);
  const s = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close && bmp.close();
  return { url: c.toDataURL('image/jpeg', 0.86), w: c.width, h: c.height };
}

/** Patient-friendly PDF report (results, graphs, photos, study validity). `extra` = current, not yet saved record. */
async function patientReportPDF(patientId, extra) {
  toast('Preparing PDF…');
  let all = await store.listRecords();
  if (extra) all = [...all.filter(r => r.id !== extra.id), extra];
  const study = buildValidation(all, { loaLimit: settings.valLoaLimit, target: settings.valTarget, iccMin: settings.valIccMin });
  const mdc = study.reliability.stats.mdc95;
  const p = buildPatients(all, { loaLimit: settings.valLoaLimit, mdc95: mdc }).find(x => x.key === patientKey(patientId));
  if (!p) throw new Error('No saved analysis for this patient yet.');
  // the report uses Examiner 1 values; Examiner 2 photos are only for inter-rater reliability
  const sessions = [];
  for (const key of ['Pre', 'Post']) {
    const x = p.sessions[key];
    if (!x || !x.t1) continue;
    const ph = x.t1.annotatedJpeg ? await photoDataURL(x.t1.annotatedJpeg) : null;
    sessions.push({ key, date: new Date(x.t1.Timestamp).toLocaleDateString(), apt: x.app, interp: x.t1.Interpretation || '', apecs: x.apecs,
      diff: x.diffApecs, within: x.apecsWithin, retest: x.retest, img: ph && ph.url, imgW: ph && ph.w, imgH: ph && ph.h });
  }
  const a = study.pairs[0], rl = study.reliability.stats;
  const last = p.records[p.records.length - 1];
  const align = ['ASIS', 'PSIS'].filter(m => p.align && p.align[m]).map(m => {
    const o = { name: MEASURE_NAMES[m] };
    for (const k of ['Pre', 'Post']) { const x = p.align[m][k]; if (x && Number.isFinite(x.app)) o[k] = { app: x.app, apecs: x.apecs, higher: x.t1 ? x.t1.Higher_Side || '' : '' }; }
    return o;
  });
  const alignPhotos = [];
  if (!sessions.length) {
    for (const m of ['ASIS', 'PSIS']) for (const k of ['Pre', 'Post']) {
      const x = p.align && p.align[m] && p.align[m][k];
      if (x && x.t1 && x.t1.annotatedJpeg) { const ph = await photoDataURL(x.t1.annotatedJpeg); alignPhotos.push({ key: `${m} ${k}`, img: ph.url, imgW: ph.w, imgH: ph.h }); }
    }
  }
  return ex.buildPatientReportPDF({
    align, alignPhotos,
    serial: p.serial, name: p.name, id: p.id, side: p.side, examiner: last && last.Examiner, sessions,
    change: p.change, realChange: p.realChange, mdc, loaLimit: settings.valLoaLimit,
    validity: { light: a.verdict.light, n: a.stats.n, target: study.target, icc: a.stats.icc, iccLo: a.stats.iccLo, iccHi: a.stats.iccHi,
      bias: a.stats.bias, loaLow: a.stats.loaLow, loaHigh: a.stats.loaHigh, iccMin: settings.valIccMin, relN: rl.n, relIcc: rl.icc },
  });
}
const reportName = p => `${String(p.name || p.id).replace(/[^A-Za-z0-9_-]+/g, '-')}_Report_${ex.stamp()}.pdf`;

/** Front / back result graphic: pelvis line tilted by the measured angle (exaggerated ×3 for visibility). */
function drawTilt(deg) {
  const a = Math.max(-18, Math.min(18, deg * 3)) / RAD;
  const cx = 120, cy = 50, Lh = 72;
  // patient's right is drawn on the viewer's left in a front photo and on the right in a back photo
  const rightOnLeft = state.view !== 'back';
  const sgn = rightOnLeft ? 1 : -1;
  // deg > 0: right side higher
  const xR = cx - sgn * Lh * Math.cos(a), yR = cy - Lh * Math.sin(a) * 1;
  const xL = cx + sgn * Lh * Math.cos(a), yL = cy + Lh * Math.sin(a) * 1;
  const nm = pairName();
  $('#rGauge').innerHTML = `
    <path d="M20 ${cy} H220" stroke="#3d8bfd" stroke-width="2" stroke-dasharray="6 5" fill="none"/>
    <path d="M${xR.toFixed(1)} ${yR.toFixed(1)} L${xL.toFixed(1)} ${yL.toFixed(1)}" stroke="#ff922b" stroke-width="7" stroke-linecap="round" fill="none"/>
    <circle cx="${xR.toFixed(1)}" cy="${yR.toFixed(1)}" r="11" fill="#fff" stroke="#e03131" stroke-width="4"/>
    <circle cx="${xL.toFixed(1)}" cy="${yL.toFixed(1)}" r="11" fill="#fff" stroke="#1971c2" stroke-width="4"/>
    ${[[xR, yR, '#e03131', 'R'], [xL, yL, '#1971c2', 'L']].map(([x, y, c, k]) => `<text x="${(x < cx ? x - 16 : x + 16).toFixed(1)}" y="${(y + 4).toFixed(1)}" text-anchor="${x < cx ? 'end' : 'start'}" font-size="12" font-weight="800" fill="${c}">${k}</text>`).join('')}`;
}

/** Semicircular gauge: −20° … +40°, posterior (blue) | anterior (green → coral). */
function drawGauge(apt) {
  const min = -20, max = 40, cx = 120, cy = 122, R = 96;
  const ang = v => Math.PI * (1 - (Math.max(min, Math.min(max, v)) - min) / (max - min));
  const pt = (v, rr = R) => [cx + rr * Math.cos(ang(v)), cy - rr * Math.sin(ang(v))];
  const arc = (a, b) => { const [x1, y1] = pt(a), [x2, y2] = pt(b); return `M${x1.toFixed(1)} ${y1.toFixed(1)} A${R} ${R} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)}`; };
  const v = Number.isFinite(apt) ? apt : 0;
  const [nx, ny] = pt(v);
  const tick = t => { const [x1, y1] = pt(t, R - 22), [x2, y2] = pt(t, R + 12); return `<path d="M${x1} ${y1} L${x2} ${y2}" stroke="currentColor" stroke-opacity=".25" stroke-width="2"/>`; };
  const lab = (t, txt, below) => { const [x, y] = below ? [pt(t)[0], cy + 22] : pt(t, R - 30); return `<text x="${x.toFixed(1)}" y="${(below ? y : y + 4).toFixed(1)}" text-anchor="middle" font-size="11" font-weight="700" fill="currentColor" fill-opacity=".45">${txt}</text>`; };
  $('#rGauge').innerHTML = `
    <defs><linearGradient id="gAnt" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#12b886"/><stop offset=".55" stop-color="#f5a524"/><stop offset="1" stop-color="#ff6b57"/></linearGradient></defs>
    <path d="${arc(min, max)}" stroke="currentColor" stroke-opacity=".08" stroke-width="20" fill="none" stroke-linecap="round"/>
    <path d="${arc(min, 0)}" stroke="#3d8bfd" stroke-width="20" fill="none" stroke-linecap="round"/>
    <path d="${arc(0, max)}" stroke="url(#gAnt)" stroke-width="20" fill="none" stroke-linecap="round"/>
    ${tick(0)}${lab(min, min + '°', true)}${lab(0, '0°')}${lab(max, '+' + max + '°', true)}
    <circle cx="${nx.toFixed(1)}" cy="${ny.toFixed(1)}" r="13" fill="#fff" stroke="#101418" stroke-width="4"/>
  `;
}

const EXPORTS = {
  pdf: { icon: 'file', tone: 'coral', label: 'PDF report', sub: 'Result, graphs, photos and validity' },
  jpg: { icon: 'image', tone: 'sky', label: 'Marked photo (JPG)', sub: 'Full resolution' },
  csv: { icon: 'table', tone: 'mint', label: 'CSV – this patient', sub: 'All photos of this patient' },
  allcsv: { icon: 'table', tone: 'mint', label: 'CSV – all patients', sub: 'For SPSS / Excel' },
};

/** Build an export file → { blob, name }. */
async function buildExport(kind) {
  if (unconfirmedMarkers().length) throw new Error('confirm the estimated markers on the Markers screen first');
  const rec = buildRecord();
  if (kind === 'jpg') return { blob: await annotatedBlob('jpg'), name: ex.fileName(rec, 'jpg') };
  if (kind === 'png') { toast('Preparing PNG…'); return { blob: await annotatedBlob('png'), name: ex.fileName(rec, 'png') }; }
  if (kind === 'pdf') {
    let extra = null;
    if (!state.savedId) { extra = { ...rec, id: -1, annotatedJpeg: await annotatedBlob('jpg') }; }
    else { const saved = await store.getRecord(state.savedId); extra = saved ? { ...saved, ...rec, id: state.savedId, annotatedJpeg: saved.annotatedJpeg || await annotatedBlob('jpg') } : null; }
    return { blob: await patientReportPDF(rec.Patient_ID, extra), name: reportName({ name: rec.Patient_Name, id: rec.Patient_ID }) };
  }
  if (kind === 'csv') {
    const saved = (await store.listRecords()).filter(r => r.Patient_ID === rec.Patient_ID);
    const rows = state.savedId ? saved : [...saved, rec];
    rows.sort((a, b) => a.Timestamp.localeCompare(b.Timestamp));
    return { blob: ex.csvBlob(rows, { names: settings.csvNames }), name: ex.fileName(rec, 'csv') };
  }
  const all = (await store.listRecords()).sort((a, b) => a.Timestamp.localeCompare(b.Timestamp));
  return { blob: ex.csvBlob(all, { names: settings.csvNames }), name: `AllPatients_${ex.stamp()}.csv` };
}

function openExportSheet(mode) {
  openSheet(mode === 'share' ? 'Share' : 'Save', Object.entries(EXPORTS).map(([kind, e]) => ({
    ...e,
    onClick: async () => {
      let out;
      try { out = await buildExport(kind); } catch (err) { console.error(err); toast('Could not create the file: ' + err.message, 4000); return; }
      const { blob, name } = out;
      if (mode === 'share') {
        try { if (await ex.shareBlob(blob, name, name)) return; } catch (err) { if (err && err.name === 'AbortError') return; }
      }
      ex.downloadBlob(blob, name);
    },
  })));
}

function showResultDetails() {
  const res = currentResults();
  if (!res) return;
  if (res.kind === 'align') {
    dialog(`<h2>Result details</h2><table class="kv">
      <tr><td>${pairName()} alignment (calibrated)</td><td><b>${fmt2(res.abs)}°</b> · ${esc(res.interpretation)}</td></tr>
      <tr><td>Signed value (+ = right higher)</td><td>${fmt2(res.deg)}°</td></tr>
      <tr><td>Raw angle / correction</td><td>${fmt2(res.rawDeg)}° / ${fmt2(state.cal.deg)}°</td></tr>
      <tr><td>Markers</td><td>${esc(detectionStatus())}</td></tr></table>
      <table class="tbl kv" style="margin-top:10px">${$('#rMarkers').innerHTML}</table>`);
    return;
  }
  dialog(`<h2>Result details</h2><table class="kv">
    <tr><td>Pelvic tilt (calibrated)</td><td><b>${fmt2(res.apt)}°</b></td></tr>
    <tr><td>APECS-comparable (whole degrees)</td><td>${res.aptInteger}°</td></tr>
    <tr><td>Raw angle / correction</td><td>${fmt2(res.rawAPT)}° / ${fmt2(state.cal.deg)}°</td></tr>
    <tr><td>Thigh angle</td><td>${Number.isFinite(res.femurIncl) ? fmt2(res.femurIncl) + '°' : '—'}</td></tr>
    <tr><td>Markers</td><td>${esc(detectionStatus())}</td></tr>
  </table>
  <table class="tbl kv" style="margin-top:10px">${$('#rMarkers').innerHTML}</table>`);
}

function initResults() {
  $('#saveMenuBtn').onclick = () => openExportSheet('save');
  $('#shareMenuBtn').onclick = () => openExportSheet('share');
  $('#resultInfoBtn').onclick = showResultDetails;
  $('#viewPhotoBtn').onclick = () => { if (previewURL) dialog(`<img src="${previewURL}" alt="Marked photo">`); };
  $('#saveBtn').onclick = saveCurrent;
  $('#dlJpg').onclick = async () => ex.downloadBlob(await annotatedBlob('jpg'), ex.fileName(buildRecord(), 'jpg'));
  $('#dlPng').onclick = async () => { toast('Encoding PNG…'); ex.downloadBlob(await annotatedBlob('png'), ex.fileName(buildRecord(), 'png')); };
  $('#dlCsv').onclick = async () => {
    const cur = buildRecord();
    const saved = (await store.listRecords()).filter(r => r.Patient_ID === cur.Patient_ID);
    const rows = state.savedId ? saved : [...saved, cur];
    rows.sort((a, b) => a.Timestamp.localeCompare(b.Timestamp));
    ex.downloadBlob(ex.csvBlob(rows, { names: settings.csvNames }), `${ex.fileName(cur, 'csv')}`);
  };
  $('#dlAllCsv').onclick = exportAllCSV;
  $('#dlPdf').onclick = async () => {
    toast('Building PDF…');
    const rec = buildRecord();
    const blob = await pdfForRecord(rec, await annotatedBlob('jpg'), 0, 0, $('#pdfValidation').checked);
    ex.downloadBlob(blob, ex.fileName(rec, 'pdf'));
  };
  $('#shareBtn').onclick = async () => {
    const rec = buildRecord();
    const choice = await dialog('<h2>Share</h2><p>Choose what to share (WhatsApp, Drive, e-mail…).</p>', [
      { label: 'Cancel', value: null }, { label: 'CSV', value: 'csv' }, { label: 'Image', value: 'jpg' }, { label: 'PDF', value: 'pdf', cls: 'primary' }]);
    if (!choice) return;
    let blob;
    if (choice === 'jpg') blob = await annotatedBlob('jpg');
    else if (choice === 'csv') blob = ex.csvBlob([rec], { names: settings.csvNames });
    else blob = await pdfForRecord(rec, await annotatedBlob('jpg'), 0, 0, $('#pdfValidation').checked);
    try {
      const ok = await ex.shareBlob(blob, ex.fileName(rec, choice), `${rec.Patient_ID} ${rec.Session}`);
      if (!ok) { ex.downloadBlob(blob, ex.fileName(rec, choice)); toast('Sharing not supported — downloaded instead.'); }
    } catch (e) { toast('Share failed: ' + e.message); }
  };
  $('#retestBtn').onclick = async () => {
    if (!state.savedId && !(await confirmDlg('Trial 1 is not saved yet. Save it first?', 'Save Trial 1'))) return;
    if (!state.savedId && !(await saveCurrent())) return;
    const p = { ...state.patient, trial: 2 };
    resetAnalysis();
    state.patient = p;
    state.vi = 0; setMeasure(sessionMeasures()[0]); state.checklistOK = true;
    $('#patientForm').trial.value = '2';
    toast('Trial 2: re-position the patient, then take the photos again.', 4000);
    go('capture');
  };
  $('#newPatientBtn').onclick = async () => {
    const nm = nextMeasure();
    if (nm) {
      if (!state.savedId) { toast('Confirm the markers so this result is saved first.'); return; }
      const vi = (state.vi || 0) + 1;
      resetAnalysisKeepPatient();
      state.vi = vi; setMeasure(nm);
      toast(`${MEASURES[nm].photo}: ${MEASURES[nm].stickers}.`, 4000);
      go('capture');
      return;
    }
    if (!state.savedId && !(await confirmDlg('This analysis is not saved. Start a new one anyway?', 'Discard'))) return;
    const keep = state.patient;
    startNewSession();
    if (keep) { $('#patientForm').session.value = keep.session; $('#patientForm').side.value = keep.side; }
  };
  $('#rApecs').addEventListener('input', () => {
    clearTimeout(apecsTimer);
    apecsTimer = setTimeout(async () => {
      if (!state.savedId) return;
      await store.updateRecord(state.savedId, { [curApecsField()]: numOrBlank($('#rApecs').value) });
      $('#saveBtn').textContent = '✓ Saved to patient profile (APECS updated)';
      updateResultAgreement();
    }, 600);
  });
}

async function exportAllCSV() {
  const all = await store.listRecords();
  if (!all.length) { toast('No saved records yet.'); return; }
  all.sort((a, b) => a.Timestamp.localeCompare(b.Timestamp));
  ex.downloadBlob(ex.csvBlob(all, { names: settings.csvNames }), `AllRecords_${ex.stamp()}.csv`);
}

/* ======================================================================= */
/* Screen 7 — Records                                                       */
/* ======================================================================= */

let thumbURLs = [];
const sign = v => (v >= 0 ? '+' : '') + fmt2(v);

/** Patients screen: numbered patient list (default) or all individual analyses. */
async function renderRecords() {
  const q = $('#recSearch').value.trim().toLowerCase();
  const f = $('#recFilter').value;
  const tab = document.querySelector('input[name="recTab"]:checked').value;
  let all = [];
  try { all = await store.listRecords(); } catch (e) { toast('Storage error: ' + e.message); }
  thumbURLs.forEach(u => URL.revokeObjectURL(u)); thumbURLs = [];
  const patients = buildPatients(all, { loaLimit: settings.valLoaLimit });
  const match = p => !q || p.id.toLowerCase().includes(q) || p.name.toLowerCase().includes(q);
  $('#patList').hidden = tab !== 'patients';
  $('#recList').hidden = tab !== 'analyses';
  $('#patList').innerHTML = ''; $('#recList').innerHTML = '';

  if (tab === 'patients') {
    const list = patients.filter(p => match(p) && (
      !f || (f === 'Pre' && p.flags.pre) || (f === 'Post' && p.flags.post) ||
      (f === 'noapecs' && !p.flags.apecs) || (f === 'noretest' && !p.flags.retest)));
    $('#recEmpty').hidden = list.length > 0;
    $('#recEmpty').textContent = patients.length ? 'No patient matches the search / filter.' : 'No saved patients yet. Every analysis is saved here automatically.';
    for (const p of list) {
      const li = document.createElement('li');
      const pre = p.sessions.Pre, post = p.sessions.Post;
      const tag = (ok, text) => `<span class="tag ${ok ? 'ok' : 'miss'}">${text}</span>`;
      void tag;
      li.innerHTML = `<div class="pat-no">${p.serial}</div>
        <div class="pat-main"><div class="pat-name">${esc(p.name || p.id)}</div></div>
        <div class="rec-apt">${post && Number.isFinite(post.app) ? fmt2(post.app) + '°' : pre && Number.isFinite(pre.app) ? fmt2(pre.app) + '°' : ''}</div>`;
      li.onclick = () => openProfile(p.key);
      $('#patList').appendChild(li);
    }
  } else {
    const names = new Map(patients.map(p => [p.key, p]));
    const list = all.filter(r => {
      const p = names.get(patientKey(r.Patient_ID));
      return (!q || String(r.Patient_ID).toLowerCase().includes(q) || (p && p.name.toLowerCase().includes(q))) &&
        (!f || r.Session === f || (f === 'noapecs' && trialOf(r) === 1 && !Number.isFinite(num(r.APECS_APT_Deg))) || f === 'noretest');
    });
    $('#recEmpty').hidden = list.length > 0;
    $('#recEmpty').textContent = 'No saved analyses.';
    for (const r of list) {
      const li = document.createElement('li');
      const url = r.thumb ? URL.createObjectURL(r.thumb) : '';
      if (url) thumbURLs.push(url);
      const p = names.get(patientKey(r.Patient_ID));
      li.innerHTML = `${url ? `<img src="${url}" alt="">` : '<div style="width:56px"></div>'}
        <div class="rec-main"><div class="rec-title">${p ? '#' + p.serial + ' ' : ''}${esc((p && p.name) || r.Patient_ID)} · ${esc(r.Session)}${trialOf(r) === 2 ? ' · Trial 2' : ''}</div>
        <div class="rec-sub">${esc(r.Patient_ID)} · ${new Date(r.Timestamp).toLocaleString()}</div>
        <div class="rec-sub">${esc(r.Detection_Status)}${Number.isFinite(num(r.APECS_APT_Deg)) ? ` · APECS ${fmt2(num(r.APECS_APT_Deg))}°` : ''}</div></div>
        <div class="rec-apt">${fmt2(r.Calibrated_APT_Deg)}°</div>`;
      li.onclick = () => openRecord(r.id);
      $('#recList').appendChild(li);
    }
  }
  const vv = buildValidation(all, { loaLimit: settings.valLoaLimit, target: settings.valTarget, iccMin: settings.valIccMin });
  const vs = vv.pairs[0].stats;
  updateNavLight(vv);
  $('#valMini').innerHTML = `<button class="link-row" id="valMiniBtn"><span class="lr-ic purple"><svg><use href="#i-check"/></svg></span>
    <span class="lr-text"><b>Validity · ${esc(vv.pairs[0].verdict.title)}</b><small>${vs.n} of ${vv.target} patients with APECS</small></span><svg class="lr-chev"><use href="#i-chev"/></svg></button>`;
  $('#valMiniBtn').onclick = () => go('validation');
  const withApecs = patients.filter(p => p.flags.apecsAny).length, withRetest = patients.filter(p => p.flags.retest).length; void withApecs;
  $('#recSummary').textContent = `${patients.length} patients · ${all.length} photos · APECS ${withApecs} · Trial 2 ${withRetest}`;
  $('#csvNames').checked = !!settings.csvNames;
  const est = await store.storageEstimate();
  const persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : false;
  $('#storageInfo').textContent = `Saved on this device${est ? ` · ${(est.usage / 1048576).toFixed(1)} MB` : ''}${persisted ? ' · protected' : ''}`;
}

/* ---------------- patient profile ---------------- */

let profileKey = null;
function openProfile(key) { profileKey = key; go('profile'); }

async function renderProfile() {
  const all = await store.listRecords();
  const study = buildValidation(all, { loaLimit: settings.valLoaLimit, target: settings.valTarget, iccMin: settings.valIccMin });
  const mdc = study.reliability.stats.mdc95;
  const p = buildPatients(all, { loaLimit: settings.valLoaLimit, mdc95: mdc }).find(x => x.key === profileKey);
  const body = $('#profileBody');
  thumbURLs.forEach(u => URL.revokeObjectURL(u)); thumbURLs = [];
  if (!p) { body.innerHTML = '<p class="muted">This patient has no saved analyses.</p>'; return; }
  const lim = settings.valLoaLimit;
  const okTxt = (ok, yes, no) => (ok === null ? '' : ok ? `<span class="ok-txt">✓ ${yes}</span>` : `<span class="bad-txt">✗ ${no}</span>`);
  const det = {};
  let html = `<div class="prof-head"><div class="pat-no">${p.serial}</div>
      <div class="prof-name">${esc(p.name || p.id)}</div>
      <div class="prof-acts">
        <button class="icon-btn soft" id="pfRename" aria-label="Edit name"><svg><use href="#i-edit"/></svg></button>
        <button class="icon-btn soft" id="pfCsv" aria-label="Save report"><svg><use href="#i-download"/></svg></button>
        <button class="icon-btn soft" id="pfDelete" aria-label="Delete patient"><svg><use href="#i-trash"/></svg></button>
      </div></div>
    <div class="sess-grid">`;
  for (const sName of ['Pre', 'Post']) {
    const x = p.sessions[sName];
    if (!x) {
      html += `<div class="card sess-mini empty"><div class="sm-top"><b>${sName}</b></div><div class="sm-apt muted">—</div><p class="small muted">Not done yet</p></div>`;
      continue;
    }
    det[sName] = `<h2>${sName}</h2><p class="muted small">Patient ID ${esc(p.id)} · ${esc(p.side || '')}${x.t1 ? ' · ' + new Date(x.t1.Timestamp).toLocaleString() : ''}</p><table class="kv">
        <tr><td>App − APECS</td><td>${Number.isFinite(x.diffApecs) ? sign(x.diffApecs) + '° ' + okTxt(x.apecsWithin, `within ±${fmt2(lim)}°`, `more than ±${fmt2(lim)}°`) : '—'}</td></tr>
        <tr><td>Trial 2</td><td>${Number.isFinite(x.retest) ? `${fmt2(x.retest)}° (difference ${sign(x.diffRetest)}°) ${okTxt(x.retestWithin, 'within MDC95', 'larger than MDC95')}` : '<span class="muted">not done</span>'}</td></tr>
        <tr><td>Detection</td><td>${x.t1 ? esc(x.t1.Detection_Status) : '—'}</td></tr>
        <tr><td>Confidence ASIS / PSIS / GT</td><td>${x.t1 ? ['ASIS', 'PSIS', 'GT'].map(k => Number.isFinite(num(x.t1[k + '_Conf'])) ? Math.round(100 * num(x.t1[k + '_Conf'])) + '%' : '—').join(' / ') : '—'}</td></tr>
        <tr><td>Calibration</td><td>${x.t1 ? `${fmt2(num(x.t1.Calibration_Deg))}° (${esc(x.t1.CalibrationMethod || '')})` : '—'}</td></tr>
        ${x.olderAnalyses > 0 ? `<tr><td>Earlier analyses</td><td>${x.olderAnalyses}</td></tr>` : ''}
      </table><div class="thumbs" data-sess="${sName}"></div>`;
    html += `<div class="card sess-mini">
      <div class="sm-top"><b>${sName}</b><button class="icon-btn soft sm-info" data-sess="${sName}" aria-label="${sName} details"><svg><use href="#i-info"/></svg></button></div>
      <div class="sm-apt">${Number.isFinite(x.app) ? fmt2(x.app) + '°' : '—'}</div>
      ${x.t1 ? `<label class="sm-apecs">APECS<input type="number" step="0.01" inputmode="decimal" class="pf-apecs" data-id="${x.t1.id}" value="${Number.isFinite(x.apecs) ? x.t1.APECS_APT_Deg : ''}" placeholder="°"></label>` : ''}
      <div class="sm-ok">${okTxt(x.apecsWithin, `±${fmt2(lim)}°`, `±${fmt2(lim)}°`)}</div>
      ${!x.t2 && x.t1 ? `<button class="btn small soft block pf-retest" data-sess="${sName}">Trial 2</button>` : `<div class="sm-t2 small muted">${Number.isFinite(x.retest) ? 'Trial 2 ' + fmt2(x.retest) + '°' : ''}</div>`}
    </div>`;
  }
  html += `</div>`;
  if (p.sessions.Pre && p.sessions.Post) {
    html += `<div class="card change-line"><span>Pre → Post</span><b>${Number.isFinite(p.change) ? sign(p.change) + '°' : '—'}</b>
      ${p.realChange === null ? '' : p.realChange ? `<span class="ok-txt">real change</span>` : `<span class="muted small">within error</span>`}</div>`;
  }
  const al = p.align || {};
  if (al.ASIS || al.PSIS) {
    const cell = (x) => (!x ? '<span class="muted">—</span>' : `<b>${fmt2(Math.abs(x.app))}°</b><small>${esc(x.t1 ? x.t1.Higher_Side || '' : '')}${Number.isFinite(x.apecs) ? ` · APECS ${fmt2(x.apecs)}°` : ''}</small>`);
    html += `<div class="card align-card"><table>
      <tr><th></th><th>Pre</th><th>Post</th></tr>
      ${['ASIS', 'PSIS'].filter(m => al[m]).map(m => `<tr><td>${m} alignment</td><td>${cell(al[m].Pre)}</td><td>${cell(al[m].Post)}</td></tr>`).join('')}
    </table></div>`;
  }
  html += `<button class="btn primary big block" id="pfNew"><svg class="ic"><use href="#i-plus"/></svg> New photo</button>`;
  body.innerHTML = html;

  // thumbnails → open the analysis (inside the details dialog)
  const fillThumbs = (root, sName) => {
    const box = root.querySelector(`.thumbs[data-sess="${sName}"]`);
    if (!box) return;
    for (const r of p.records.filter(rr => rr.Session === sName)) {
      if (!r.thumb) continue;
      const u = URL.createObjectURL(r.thumb); thumbURLs.push(u);
      const img = document.createElement('img');
      img.src = u; img.alt = `${sName} ${trialOf(r) === 2 ? 'Trial 2' : 'Trial 1'}`; img.title = img.alt;
      img.onclick = async () => { $('#dialog').close(); await openRecord(r.id); go('profile'); };
      box.appendChild(img);
    }
  };
  body.querySelectorAll('[data-goto]').forEach(b => b.addEventListener('click', () => go(b.dataset.goto)));
  body.querySelectorAll('.sm-info').forEach(b => b.addEventListener('click', () => dialog(det[b.dataset.sess], undefined, d => fillThumbs(d, b.dataset.sess))));
  body.querySelectorAll('.pf-apecs').forEach(inp => inp.addEventListener('change', async () => {
    await store.updateRecord(+inp.dataset.id, { APECS_APT_Deg: numOrBlank(inp.value) });
    toast('APECS value saved ✓'); renderProfile();
  }));
  const startFor = (session, trial) => {
    const last = p.records[p.records.length - 1];
    resetAnalysis();
    state.patient = { id: p.id, name: p.name, session, side: String(last.Side).startsWith('R') ? 'R' : 'L', trial, examiner: last.Examiner || settings.lastExaminer || '', notes: '', examinerNo: 1, measures: ['APT'] };
    state.vi = 0; setMeasure('APT'); state.checklistOK = false;
    const f = $('#patientForm');
    $('#pName').value = p.name; $('#pId').value = p.id; f.session.value = session; f.side.value = state.patient.side; f.trial.value = String(trial);
    go('capture');
  };
  body.querySelectorAll('.pf-retest').forEach(b => b.addEventListener('click', () => { startFor(b.dataset.sess, 2); toast('Trial 2: re-position the patient, then capture.', 3500); }));
  $('#pfNew').onclick = () => {
    const f = $('#patientForm');
    $('#pName').value = p.name; $('#pId').value = p.id; f.trial.value = '1';
    f.session.value = p.sessions.Pre && !p.sessions.Post ? 'Post' : 'Pre';
    f.side.value = String(p.side).startsWith('R') ? 'R' : 'L';
    state.patient = null; resetAnalysis(); go('patient');
    toast('Check Session (Pre / Post), then tap Next.');
  };
  $('#pfRename').onclick = async () => {
    const ok = await dialog(`<h2>Edit name</h2><label>Patient name<input id="pfNameInp" maxlength="80" value="${esc(p.name)}"></label>`,
      [{ label: 'Cancel', value: false }, { label: 'Save', value: true, cls: 'primary' }]);
    if (!ok) return;
    const nn = $('#pfNameInp').value.trim();
    for (const r of p.records) await store.updateRecord(r.id, { Patient_Name: nn });
    toast('Name updated ✓'); renderProfile();
  };
  $('#pfCsv').onclick = () => openSheet('Save', [
    { icon: 'file', tone: 'coral', label: 'PDF report', sub: 'Result, graphs, photos and validity', onClick: async () => {
      try { ex.downloadBlob(await patientReportPDF(p.id), reportName(p)); } catch (err) { console.error(err); toast('Could not create the PDF: ' + err.message, 4000); }
    } },
    { icon: 'table', tone: 'mint', label: 'CSV data', sub: 'All analyses of this patient', onClick: () =>
      ex.downloadBlob(ex.csvBlob(p.records, { names: settings.csvNames }), `${String(p.id).replace(/[^A-Za-z0-9_-]+/g, '-')}_all_${ex.stamp()}.csv`) },
  ]);
  $('#pfDelete').onclick = async () => {
    if (!(await confirmDlg(`Delete patient <b>#${p.serial} ${esc(p.name || p.id)}</b> and all ${p.records.length} analyses? This cannot be undone.`, 'Delete', 'danger'))) return;
    for (const r of p.records) await store.deleteRecord(r.id);
    if (p.records.some(r => r.id === state.savedId)) state.savedId = null;
    toast('Patient deleted.'); go('records');
  };
}

async function openRecord(id) {
  const r = await store.getRecord(id);
  if (!r) return;
  const url = r.annotatedJpeg ? URL.createObjectURL(r.annotatedJpeg) : '';
  const isAlign = measureOf(r) !== 'APT', af = apecsField(r);
  const mainRows = isAlign
    ? `<tr><td>${esc(MEASURE_NAMES[measureOf(r)])}</td><td><b>${fmt2(Math.abs(num(r.Alignment_Deg)))}°</b> · ${esc(r.Higher_Side || '')} side higher</td></tr>
       <tr><td>Calibration</td><td>${fmt2(r.Calibration_Deg)}° (${esc(r.CalibrationMethod || '')})</td></tr>
       <tr><td>Detection_Status</td><td>${esc(r.Detection_Status)}</td></tr>`
    : '';
  const html = `<h2>${esc(r.Patient_Name || r.Patient_ID)} · ${esc(r.Session)}${trialOf(r) === 2 ? ' · Trial 2' : ''}${examinerOf(r) === 2 ? ' · Examiner 2' : ''}</h2>
    <p class="muted small">${esc(r.Patient_ID)} · ${esc(r.Side)}</p>
    <p class="muted small">${new Date(r.Timestamp).toLocaleString()}${r.Examiner ? ' · ' + esc(r.Examiner) : ''}</p>
    ${url ? `<img src="${url}" alt="Annotated image">` : ''}
    ${isAlign ? `<table class="kv">${mainRows}</table>` : `<table class="kv">
      <tr><td>Calibrated APT</td><td><b>${fmt2(r.Calibrated_APT_Deg)}°</b> (${esc(r.Interpretation || '')})</td></tr>
      <tr><td>Raw APT / calibration</td><td>${fmt2(r.Raw_APT_Deg)}° / ${fmt2(r.Calibration_Deg)}° (${esc(r.CalibrationMethod || '')})</td></tr>
      <tr><td>Femur inclination (AI)</td><td>${r.Femur_Incl_Deg === '' ? '—' : fmt2(r.Femur_Incl_Deg) + '°'}</td></tr>
      <tr><td>Detection_Status</td><td>${esc(r.Detection_Status)}</td></tr>
      <tr><td>Confidence ASIS/PSIS/GT</td><td>${['ASIS', 'PSIS', 'GT'].map(k => r[k + '_Conf'] === '' ? '—' : Math.round(r[k + '_Conf'] * 100) + '%').join(' / ')}</td></tr>
      <tr><td>AI model</td><td>${esc(r.AI_Model)} · ${esc(r.Delegate || '')} · ${r.Inference_ms} ms</td></tr>
      ${r.Notes ? `<tr><td>Notes</td><td>${esc(r.Notes)}</td></tr>` : ''}
    </table>`}
    <div class="grid2" style="margin-top:10px">
      <label>APECS (°)<input id="dApecs" type="number" step="0.01" inputmode="decimal" value="${r[af] === '' || r[af] == null ? '' : r[af]}"></label>
    </div>`;
  const act = await dialog(html, [
    { label: 'Delete', value: 'delete', cls: 'danger' },
    { label: 'JPG', value: 'jpg' },
    { label: 'CSV', value: 'csv' },
    { label: 'PDF', value: 'pdf' },
    { label: 'Save & close', value: 'save', cls: 'primary', onClick: async () => {
      await store.updateRecord(id, { [af]: numOrBlank($('#dApecs').value) });
      toast('Validation values saved.');
    } },
  ]);
  if (url) URL.revokeObjectURL(url);
  if (act === 'delete') {
    if (await confirmDlg(`Delete the record for ${esc(r.Patient_ID)} (${esc(r.Session)})? This cannot be undone.`, 'Delete', 'danger')) {
      await store.deleteRecord(id);
      if (state.savedId === id) state.savedId = null;
      toast('Record deleted.');
    }
  } else if (act === 'jpg' && r.annotatedJpeg) ex.downloadBlob(r.annotatedJpeg, ex.fileName(r, 'jpg'));
  else if (act === 'csv') ex.downloadBlob(ex.csvBlob([r], { names: settings.csvNames }), ex.fileName(r, 'csv'));
  else if (act === 'pdf') ex.downloadBlob(await patientReportPDF(r.Patient_ID), reportName({ name: r.Patient_Name, id: r.Patient_ID }));
  if (current === 'records') renderRecords(); else if (current === 'profile') renderProfile();
}

function initRecords() {
  $('#recSearch').addEventListener('input', renderRecords);
  $('#recFilter').addEventListener('change', renderRecords);
  $$('input[name="recTab"]').forEach(r => r.addEventListener('change', renderRecords));
  $('#csvNames').addEventListener('change', () => { settings.csvNames = $('#csvNames').checked; store.saveSettings(settings); });
  $('#recExportAll').onclick = () => openSheet('Export', [
    { icon: 'table', tone: 'mint', label: 'All patients (CSV)', sub: 'For SPSS / Excel', onClick: exportAllCSV },
    { icon: 'file', tone: 'coral', label: 'Validity summary (PDF)', sub: 'Study statistics', onClick: () => $('#valPdf').click() },
  ]);
  $('#backupBtn').onclick = async () => {
    const all = await store.listRecords();
    if (!all.length) { toast('Nothing to back up yet.'); return; }
    toast('Preparing backup…');
    const blob = await makeBackupBlob(all, { includeImages: $('#backupImages').checked, appVersion: ex.APP_VERSION });
    ex.downloadBlob(blob, `AlignAI_Backup_${all.length}records_${ex.stamp()}.json`);
  };
  $('#restoreBtn').onclick = () => $('#restoreInput').click();
  $('#restoreInput').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try {
      const text = await f.text();
      const isJSON = /\.json$/i.test(f.name) || text.trim().startsWith('{');
      const incoming = isJSON ? recordsFromBackupJSON(text) : recordsFromCSV(text);
      const plan = mergePlan(await store.listRecords(), incoming);
      const ok = await confirmDlg(`<b>${esc(f.name)}</b><br>${incoming.length} analyses in the file: <b>${plan.add.length} new</b>, ${plan.skipped.length} already on this device (skipped).${isJSON ? '' : '<br><span class="small muted">CSV files contain the measurements but no images.</span>'}<br>Import now?`, 'Import');
      if (!ok) return;
      for (const r of plan.add) await store.saveRecord(await hydrateImages({ ...r }));
      toast(`Imported ${plan.add.length} analyses ✓`, 3500);
      renderRecords();
    } catch (err) {
      console.error(err);
      dialog(`<h2>Could not import</h2><p>${esc(err.message)}</p>`);
    }
  });
  $('#recClearAll').onclick = async () => {
    if (!(await confirmDlg('Delete ALL saved records and images from this device?', 'Continue', 'danger'))) return;
    const typed = await dialog('<p><b>This cannot be undone.</b> Type <code>DELETE</code> to confirm.</p><input id="delConfirm" autocomplete="off">',
      [{ label: 'Cancel', value: false }, { label: 'Delete everything', value: 'go', cls: 'danger' }]);
    if (typed !== 'go' || $('#delConfirm').value.trim() !== 'DELETE') { toast('Not deleted.'); return; }
    await store.clearAll();
    state.savedId = null;
    toast('All records deleted.');
    renderRecords();
  };
}

/* ======================================================================= */
/* Screen 8 — Validation                                                    */
/* ======================================================================= */

/** Build the validation report from all saved records (+ Bland–Altman plots). */
async function validationSummary(forPrint = false) {
  const all = await store.listRecords();
  const v = buildValidation(all, { loaLimit: settings.valLoaLimit, target: settings.valTarget, iccMin: settings.valIccMin });
  for (const p of [...v.pairs, v.reliability]) {
    p.plot = null;
    if (p.stats.n >= 3) {
      const c = document.createElement('canvas');
      c.width = 720; c.height = 360;
      if (forPrint) c.dataset.print = '1';
      ex.drawBlandAltman(c, p.stats.ba, p.nA, p.nB, v.loaLimit);
      p.plot = forPrint ? c.toDataURL('image/png') : c;
    }
  }
  return v;
}

const pFmt = p => (!Number.isFinite(p) ? '—' : p < 0.001 ? '< 0.001' : p.toFixed(3));
const VERDICT_CLASS = { valid: 'ok', ontrack: 'warn', notok: 'bad', collecting: '' };

/** Traffic-light badge. */
function lightBadge(verdict, small = false) {
  return `<div class="light ${verdict.light}${small ? ' small' : ''}"><span class="dot" aria-hidden="true"></span>
    <div><div class="light-title">${esc(verdict.title)}</div>${small ? '' : `<div class="light-text">${esc(verdict.text)}</div>`}</div></div>`;
}

/** Colour dot on the bottom-bar Validity button. */
function updateNavLight(v) {
  const b = document.querySelector('.appnav [data-goto="validation"]');
  if (b) b.dataset.light = v.pairs[0].verdict.light;
}

function statCard(p, loaLimit) {
  const s = p.stats;
  const card = document.createElement('div');
  card.className = 'card val-card';
  const need = '<span class="muted">needs ≥ 3 patients</span>';
  const full = s.n >= 3;
  const deg = v => (Number.isFinite(v) ? fmt2(v) + '°' : '—');
  card.innerHTML = `<div class="val-head"><h2>${esc(p.label)}</h2>
      <button class="icon-btn soft" data-more aria-label="Details"><svg><use href="#i-info"/></svg></button></div>
    ${lightBadge(p.verdict, true)}
    <div class="val-key">
      <div><small>Patients</small><b>${s.n}</b></div>
      <div><small>ICC</small><b>${full ? fmt2(s.icc) : '—'}</b></div>
      <div><small>Mean diff.</small><b>${deg(s.bias)}</b></div>
    </div>
    <div class="val-more" hidden>
      <p class="small muted">${esc(p.stage.text)}</p>
      <table class="kv">
      <tr><td>Mean absolute difference</td><td>${deg(s.meanAbsDiff)}${Number.isFinite(s.maxAbsDiff) ? ` (max ${fmt2(s.maxAbsDiff)}°)` : ''}</td></tr>
      <tr><td>Within ±${fmt2(loaLimit)}°</td><td>${s.n ? `${s.withinN} of ${s.n} (${fmt2(s.withinPct)}%)` : '—'}</td></tr>
      <tr><td>ICC(2,1) 95% CI</td><td>${full ? `${fmt2(s.iccLo)} – ${fmt2(s.iccHi)} · ${esc(s.iccLabel)}` : need}</td></tr>
      <tr><td>95% limits of agreement</td><td>${full ? `${fmt2(s.loaLow)}° to ${fmt2(s.loaHigh)}°` : need}</td></tr>
      <tr><td>Pearson r</td><td>${full ? `${fmt2(s.r)}${Number.isFinite(s.rLo) ? ` (${fmt2(s.rLo)} – ${fmt2(s.rHi)}), p ${pFmt(s.rP)}` : ''}` : need}</td></tr>
      <tr><td>SEM / MDC95</td><td>${full ? `${fmt2(s.sem)}° / ${fmt2(s.mdc95)}°` : need}</td></tr>
      <tr><td>${esc(p.nA)} mean${full ? ' ± SD' : ''}</td><td>${deg(s.meanA)}${full ? ` ± ${fmt2(s.sdA)}°` : ''}</td></tr>
      <tr><td>${esc(p.nB)} mean${full ? ' ± SD' : ''}</td><td>${deg(s.meanB)}${full ? ` ± ${fmt2(s.sdB)}°` : ''}</td></tr>
      </table></div>`;
  const more = card.querySelector('.val-more');
  if (p.plot) more.appendChild(p.plot);
  card.querySelector('[data-more]').onclick = () => { more.hidden = !more.hidden; };
  return card;
}

/** One-line validity summary used on the Patients and Results screens. */
function validityLine(v) {
  const s = v.pairs[0].stats;
  if (!s.n) return `No APECS values yet (0 of ${v.target}). Enter the APECS value on the Results screen or in a patient's profile.`;
  const base = `n = ${s.n} of ${v.target} · mean difference ${fmt2(s.bias)}° · within ±${fmt2(v.loaLimit)}°: ${s.withinN}/${s.n} (${fmt2(s.withinPct)}%)`;
  return s.n >= 3 ? `${base} · ICC ${fmt2(s.icc)} (${s.iccLabel}) · LoA ${fmt2(s.loaLow)}° to ${fmt2(s.loaHigh)}°` : `${base} · ICC from 3 patients`;
}

/** Statistics part of the Validation screen (re-rendered live after every entry). */
async function renderValidationStats() {
  const v = await validationSummary(false);
  const box = $('#valStats');
  box.innerHTML = '';
  $('#valStatusTop').innerHTML = '';
  const sum = document.createElement('div');
  sum.className = 'card';
  updateNavLight(v);
  const vs0 = v.pairs[0].stats;
  sum.innerHTML = `<div class="val-head"><h2>Validity status</h2>
      <button class="icon-btn soft" id="valInfo" aria-label="Details"><svg><use href="#i-info"/></svg></button></div>
    ${lightBadge(v.pairs[0].verdict, true)}
    <div class="progress-n"><div style="width:${Math.min(100, (100 * vs0.n) / v.target)}%"></div></div>
    <div class="small muted">${vs0.n} of ${v.target} patients with APECS · Trial 2: ${esc(v.reliability.verdict.title)}</div>
    <div class="val-more" id="valInfoBody" hidden>
      <p class="small">${esc(v.pairs[0].verdict.text)}</p>
      <p class="small muted">Criteria: ICC(2,1) ≥ ${fmt2(v.iccMin)} with its lower 95% CI ≥ ${fmt2(v.iccMin)}, 95% limits of agreement within ±${fmt2(v.loaLimit)}°, at least 10 patients.</p>
      <div class="field-label small">Results text</div>
      <textarea id="valReport" rows="9" readonly>${esc(v.report.join('\n\n'))}</textarea>
      <button class="btn small" id="valCopy">Copy text</button>
    </div>`;
  $('#valStatusTop').appendChild(sum);
  $('#valInfo').onclick = () => {
    const m = sum.querySelector('.val-more');
    m.hidden = false;
    openSub('Validity details', [m, $('#valCriteria')]);
  };
  $('#valCopy').onclick = async () => {
    try { await navigator.clipboard.writeText($('#valReport').value); toast('Copied.'); }
    catch { $('#valReport').select(); toast('Select and copy the text manually.'); }
  };
  const agreeCards = v.pairs.filter(p => p.id === 'apecs' || p.stats.n > 0).map(p => statCard(p, v.loaLimit));
  const relCard = statCard(v.reliability, v.loaLimit);
  for (const c of [...agreeCards, relCard]) { box.appendChild(c); const mm = c.querySelector('.val-more'); if (mm) mm.hidden = false; c.querySelector('[data-more]').hidden = true; }
  const d = v.detection;
  const a0 = v.pairs[0].stats, rl = v.reliability.stats;
  const tiles = $('#valTiles');
  const nEntered = $('#valEntryCount').textContent.match(/(\d+) with/);
  tiles.innerHTML = `
    <button class="tile mint" data-sp="agree"><span class="tile-ic"><svg><use href="#i-check"/></svg></span><span class="tile-num">${a0.n >= 3 ? fmt2(a0.icc) : a0.n}</span><span class="tile-label">${a0.n >= 3 ? 'ICC · APECS' : 'With APECS'}</span></button>
    <button class="tile purple" data-sp="rel"><span class="tile-ic"><svg><use href="#i-repeat"/></svg></span><span class="tile-num">${rl.n >= 3 ? fmt2(rl.icc) : rl.n}</span><span class="tile-label">${rl.n >= 3 ? 'ICC · Trial 2' : 'With Trial 2'}</span></button>
    <button class="tile sky" data-sp="apecs"><span class="tile-ic"><svg><use href="#i-table"/></svg></span><span class="tile-num">${nEntered ? nEntered[1] : a0.n}</span><span class="tile-label">Enter APECS</span></button>
    <button class="tile coral" data-sp="det"><span class="tile-ic"><svg><use href="#i-target"/></svg></span><span class="tile-num">${d.n ? Math.round(d.autoPct) + '%' : '—'}</span><span class="tile-label">Auto-detected</span></button>`;
  tiles.querySelector('[data-sp=agree]').onclick = () => openSub('Agreement with APECS', agreeCards);
  const moreCards = (v.moreRel || []).filter(m => m.stats.n > 0).map(m => statCard(m, v.loaLimit));
  for (const c of moreCards) { box.appendChild(c); const mm = c.querySelector('.val-more'); if (mm) mm.hidden = false; c.querySelector('[data-more]').hidden = true; }
  tiles.querySelector('[data-sp=rel]').onclick = () => openSub('Reliability', [relCard, ...moreCards]);
  tiles.querySelector('[data-sp=apecs]').onclick = () => openSub('APECS values', [$('#valEntryCard')]);
  const dc = tiles.querySelector('[data-sp=det]');
  dc.onclick = () => dialog(`<h2>Sticker detection</h2><table class="kv">
    <tr><td>Photos analysed</td><td>${d.n}</td></tr>
    <tr><td>Found automatically</td><td><b>${d.auto}</b> (${fmt2(d.autoPct)}%)</td></tr>
    <tr><td>Adjusted by hand</td><td>${d.adjusted}</td></tr>
    <tr><td>Placed by hand</td><td>${d.manual}</td></tr>
    <tr><td>Mean confidence ASIS / PSIS / GT</td><td>${['ASIS', 'PSIS', 'GT'].map(k => Number.isFinite(d.conf[k]) ? Math.round(100 * d.conf[k]) + '%' : '—').join(' / ')}</td></tr></table>`);
}

/** Data-entry table: one row per participant (Trial 1), APECS input saved instantly. */
async function renderValidationEntry() {
  const all = await store.listRecords();
  const latest = new Map();
  for (const r of all) {
    if (trialOf(r) !== 1 || examinerOf(r) !== 1) continue;
    const k = `${String(r.Patient_ID).trim().toLowerCase()}|${r.Session}|${measureOf(r)}`;
    if (!latest.has(k) || latest.get(k).Timestamp < r.Timestamp) latest.set(k, r);
  }
  const reg = new Map(buildPatients(all).map(p => [p.key, p]));
  const mOrder = { APT: 0, ASIS: 1, PSIS: 2 };
  let rows = [...latest.values()].sort((a, b) => ((reg.get(patientKey(a.Patient_ID)) || {}).serial || 0) - ((reg.get(patientKey(b.Patient_ID)) || {}).serial || 0)
    || a.Session.localeCompare(b.Session) * -1 || mOrder[measureOf(a)] - mOrder[measureOf(b)]);
  const missingOnly = $('#valMissingOnly').checked;
  if (missingOnly) rows = rows.filter(r => !Number.isFinite(num(r[apecsField(r)])));
  const val = v => (v === '' || v === null || v === undefined ? '' : v);
  const vals = [...latest.values()];
  $('#valEntryCount').textContent = `${vals.length} measurement(s) · ${vals.filter(r => Number.isFinite(num(r[apecsField(r)]))).length} with APECS value`;
  const appTxt = r => (measureOf(r) === 'APT' ? `${fmt2(appAPT(r))}°` : `${fmt2(appValue(r))}°<br><span class="muted small">${esc(r.Higher_Side || '')}</span>`);
  $('#valEntry').innerHTML = rows.length ? `<table class="entry">
    <tr><th>#</th><th>Patient · Session</th><th>App</th><th>APECS °</th></tr>
    ${rows.map(r => `<tr data-id="${r.id}">
      <td class="muted">${(reg.get(patientKey(r.Patient_ID)) || {}).serial || ''}</td>
      <td><b>${esc((reg.get(patientKey(r.Patient_ID)) || {}).name || r.Patient_ID)}</b><br><span class="muted small">${esc(r.Session)} · ${esc(measureOf(r) === 'APT' ? 'APT' : measureOf(r) + ' align.')}</span></td>
      <td>${appTxt(r)}</td>
      <td><input type="number" step="0.01" inputmode="decimal" data-f="${apecsField(r)}" value="${val(r[apecsField(r)])}" aria-label="APECS for ${esc(r.Patient_ID)} ${esc(measureOf(r))}"></td>
    </tr>`).join('')}</table>`
    : `<p class="muted small">${missingOnly ? 'All measurements have an APECS value ✓' : 'No saved records yet. Analyse and save participants first.'}</p>`;
}

async function renderValidation() {
  $('#valLoa').value = settings.valLoaLimit;
  $('#valTarget').value = settings.valTarget;
  $('#valIccMin').value = String(settings.valIccMin);
  await renderValidationEntry();
  await renderValidationStats();
}

function initValidation() {
  $('#spBack').onclick = closeSub;
  $('#valEntry').addEventListener('change', async (e) => {
    const inp = e.target.closest('input[data-f]');
    if (!inp) return;
    const id = +inp.closest('tr').dataset.id;
    await store.updateRecord(id, { [inp.dataset.f]: numOrBlank(inp.value) });
    inp.classList.add('saved'); setTimeout(() => inp.classList.remove('saved'), 900);
    $('#valEntryCount').textContent = 'Saved ✓ — statistics updated';
    renderValidationStats();
  });
  $('#valMissingOnly').addEventListener('change', renderValidationEntry);
  const opt = (id, key, min, max) => $(id).addEventListener('change', () => {
    const v = parseFloat($(id).value);
    if (Number.isFinite(v)) { settings[key] = Math.max(min, Math.min(max, v)); store.saveSettings(settings); renderValidationStats(); }
  });
  opt('#valLoa', 'valLoaLimit', 0.5, 20);
  opt('#valTarget', 'valTarget', 3, 100000);
  $('#valIccMin').addEventListener('change', () => { settings.valIccMin = +$('#valIccMin').value; store.saveSettings(settings); renderValidationStats(); });
  $('#valExport').onclick = () => openSheet('Export', [
    { icon: 'table', tone: 'mint', label: 'Summary (CSV)', onClick: () => $('#valCsv').click() },
    { icon: 'file', tone: 'coral', label: 'Summary (PDF)', onClick: () => $('#valPdf').click() },
  ]);
  $('#valCsv').onclick = async () => ex.downloadBlob(ex.validationCSV(await validationSummary(true)), `ValidationSummary_${ex.stamp()}.csv`);
  $('#valPdf').onclick = async () => { toast('Building PDF…'); ex.downloadBlob(ex.buildValidationPDF(await validationSummary(true)), `ValidationSummary_${ex.stamp()}.pdf`); };
}

/* ======================================================================= */
/* Settings                                                                 */
/* ======================================================================= */

function enterSettings() {
  $('#csvNames').checked = !!settings.csvNames;
  renderAbout();
}

async function renderAbout() {
  $('#aboutBox').innerHTML = `<img src="icons/logo.svg" alt="">
    <div class="an">Align AI</div>
    <div class="ab">by ${esc(ex.APP_AUTHOR)}</div>
    <div class="av">Version ${ex.APP_VERSION}</div>`;
}

function initSettings() { $('#updCheckBtn').onclick = checkForUpdate; $('#repairBtn').onclick = repairApp; }

/* ======================================================================= */
/* Service worker, offline readiness                                        */
/* ======================================================================= */

let swReg = null, swShowUpdate = null;

/** Settings → Check for updates. */
async function checkForUpdate() {
  if (!swReg) { toast('Updates need an internet connection and https.'); return; }
  toast('Checking for a new version…');
  try { await swReg.update(); } catch { toast('Could not reach the server — check the internet connection.'); return; }
  const w = swReg.installing || swReg.waiting;
  if (swReg.waiting) { swShowUpdate(swReg.waiting); toast('New version ready — tap Update.'); return; }
  if (w) {
    toast('Downloading the new version…', 4000);
    w.addEventListener('statechange', () => { if (w.state === 'installed') { swShowUpdate(w); toast('New version ready — tap Update.'); } });
    return;
  }
  toast(`You have the latest version (${ex.APP_VERSION}).`);
}

/** Settings → Repair: reload every app file from the internet. Patient data (IndexedDB) is NOT touched. */
async function repairApp() {
  const ok = await confirmDlg('Reload all app files from the internet? Your patients and results stay on the phone (they are not deleted). Use this only if the app does not update.', 'Reload app files');
  if (!ok) return;
  try {
    for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister();
    for (const k of await caches.keys()) if (k.startsWith('alignai-') && k !== 'alignai-optional') await caches.delete(k);
  } catch (e) { console.error(e); }
  location.reload();
}

async function initSW() {
  const badge = $('#offlineBadge');
  // installed Android app: every file is inside the app, updates come with a new app version
  if (ex.isNative()) {
    badge.textContent = 'Offline ready ✓';
    $('#updCheckBtn').hidden = true; $('#repairBtn').hidden = true;
    return;
  }
  if (!('serviceWorker' in navigator)) { badge.textContent = 'No offline support'; badge.classList.add('err'); return; }
  if (location.protocol === 'file:') { badge.textContent = 'Use http(s)'; badge.classList.add('err'); return; }
  // Reload only when the user accepted an update (first-install clients.claim() also fires controllerchange).
  let userAcceptedUpdate = false, reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!userAcceptedUpdate || reloading) { checkOffline(); return; }
    reloading = true; location.reload();
  });
  try {
    const reg = await navigator.serviceWorker.register('service-worker.js');
    const showUpdate = (w) => {
      $('#updateBanner').hidden = false;
      $('#reloadBtn').onclick = () => { userAcceptedUpdate = true; w.postMessage({ type: 'SKIP_WAITING' }); };
    };
    swReg = reg; swShowUpdate = showUpdate;
    if (reg.waiting && navigator.serviceWorker.controller) showUpdate(reg.waiting);
    // iPhone home-screen apps are usually resumed, not restarted → look for a new version every time
    // the app comes back to the screen, when the connection returns, and every 30 minutes.
    const check = () => { if (navigator.onLine !== false) reg.update().catch(() => {}); };
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') check(); });
    window.addEventListener('online', check);
    setInterval(check, 30 * 60 * 1000);
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w && w.addEventListener('statechange', () => {
        if (w.state === 'installed' && navigator.serviceWorker.controller) showUpdate(w);
        if (w.state === 'activated') checkOffline();
      });
    });
    await navigator.serviceWorker.ready;
    checkOffline();
  } catch (e) {
    console.error(e);
    badge.textContent = 'Offline unavailable'; badge.classList.add('err');
  }
}

async function checkOffline() {
  const badge = $('#offlineBadge');
  const sw = navigator.serviceWorker.controller || (await navigator.serviceWorker.ready).active;
  if (!sw) return;
  const ch = new MessageChannel();
  ch.port1.onmessage = (e) => {
    const { total, cached, missing } = e.data;
    if (cached === total) { badge.textContent = 'Offline ready ✓'; badge.className = 'badge ok'; }
    else { badge.textContent = `Caching ${cached}/${total}`; badge.className = 'badge'; console.warn('Not cached yet:', missing); setTimeout(checkOffline, 2500); }
  };
  sw.postMessage({ type: 'STATUS' }, [ch.port2]);
}

/* ======================================================================= */
/* Boot                                                                     */
/* ======================================================================= */

function init() {
  $$('[data-goto]').forEach(b => b.addEventListener('click', () => go(b.dataset.goto)));
  initPatient(); initCapture(); initReview(); initCalibrate(); initResults(); initRecords(); initValidation(); initSettings();
  $('#startBtn').onclick = () => go('records');
  $('#newSessionBtn').onclick = startNewSession;
  $('#topBack').onclick = () => go(current === 'profile' ? 'records' : (prevScreen || 'home'));
  $('#sheetClose').onclick = closeSheet;
  $('#sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet') closeSheet(); });
  go('home');
  // splash: logo, name and author, then the home page
  setTimeout(() => { const sp = $('#splash'); sp.classList.add('hide'); setTimeout(() => sp.remove(), 600); }, 1700);
  store.requestPersistence();
  store.listRecords().then(all => updateNavLight(buildValidation(all, { loaLimit: settings.valLoaLimit, target: settings.valTarget, iccMin: settings.valIccMin }))).catch(() => {});
  initSW();
  // keyboard shortcuts for desktop use
  document.addEventListener('keydown', (e) => {
    if (current !== 'review' || e.target.matches('input, textarea')) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
  });
  // test hook (used by the automated end-to-end test only)
  window.__pa = { state, settings, go, analyze, buildRecord, detectionStatus, get reviewViewer() { return reviewViewer; } };
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
