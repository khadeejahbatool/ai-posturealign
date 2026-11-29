/**
 * storage.js — on-device persistence only.
 *   records (+ annotated JPEG + thumbnail blobs) → IndexedDB via vendored `idb`
 *   settings / last-used Session & Side         → localStorage
 */

const DB_NAME = 'ai-posturealign';
const DB_VERSION = 1;
const STORE = 'records';
let dbp = null;

function db() {
  if (!dbp) {
    const idb = window.idb;
    if (!idb) throw new Error('IndexedDB helper (vendor/idb.umd.js) not loaded');
    dbp = idb.openDB(DB_NAME, DB_VERSION, {
      upgrade(d) {
        const s = d.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
        s.createIndex('patientId', 'Patient_ID');
        s.createIndex('timestamp', 'Timestamp');
      },
    });
  }
  return dbp;
}

/** Ask the browser not to evict our data under storage pressure (Android). */
export async function requestPersistence() {
  try {
    if (navigator.storage && navigator.storage.persist) {
      const already = await navigator.storage.persisted();
      return already || (await navigator.storage.persist());
    }
  } catch { /* ignore */ }
  return false;
}

export async function storageEstimate() {
  try { return navigator.storage && navigator.storage.estimate ? await navigator.storage.estimate() : null; } catch { return null; }
}

export async function saveRecord(rec) {
  const d = await db();
  const id = await d.put(STORE, rec);
  return id;
}
export async function getRecord(id) { return (await db()).get(STORE, id); }
export async function deleteRecord(id) { return (await db()).delete(STORE, id); }
export async function clearAll() { return (await db()).clear(STORE); }

/** All records, newest first. */
export async function listRecords() {
  const all = await (await db()).getAll(STORE);
  return all.sort((a, b) => (b.Timestamp || '').localeCompare(a.Timestamp || ''));
}

/** Update a subset of fields (e.g. APECS / inclinometer values). */
export async function updateRecord(id, patch) {
  const d = await db();
  const r = await d.get(STORE, id);
  if (!r) throw new Error('Record not found');
  Object.assign(r, patch);
  await d.put(STORE, r);
  return r;
}

/* ---------------- settings ---------------- */

const SETTINGS_KEY = 'pa.settings.v1';
export const DEFAULT_SETTINGS = {
  hMin: 70, hMax: 180, sMin: 0.35, vMin: 0.35,
  stickerPct: 5,
  maskThreshold: 0.5,
  maskDilatePx: 12,
  model: 'full',
  showROI: false, showSkeleton: false, showMask: false, uiVersion: 3, whiteBg: false, showGrid: false, showFemur: true,
  exportROI: false, exportGrid: false,
  lastSession: 'Pre', lastSide: 'L', lastExaminer: '',
  valLoaLimit: 3, valTarget: 30, valIccMin: 0.75, csvNames: false,
};

export function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    const merged = { ...DEFAULT_SETTINGS, ...s };
    if ((s.uiVersion || 1) < 2) Object.assign(merged, { showROI: false, showSkeleton: false, showMask: false, uiVersion: 2 });
    // v3: restore the validated sticker-detection defaults (colour presets / sliders / tuning were removed)
    if ((merged.uiVersion || 1) < 3) {
      const d = DEFAULT_SETTINGS;
      Object.assign(merged, { hMin: d.hMin, hMax: d.hMax, sMin: d.sMin, vMin: d.vMin, stickerPct: d.stickerPct,
        maskThreshold: d.maskThreshold, maskDilatePx: d.maskDilatePx, model: 'full', whiteBg: false, uiVersion: 3 });
    }
    return merged;
  } catch { return { ...DEFAULT_SETTINGS }; }
}

export function saveSettings(s) {
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(s)); } catch { /* private mode etc. */ }
}
