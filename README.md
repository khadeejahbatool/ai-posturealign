# Align AI – Pelvic Tilt Analyzer

**By Dr. Syeda Khadija Batool.**

An offline Progressive Web App (PWA) for the research project **"AI-Based Postural Alignment Assessment."**
It analyses a **lateral (side-view) photo** of a patient wearing green sticker markers on the palpated
**ASIS**, **PSIS** and **greater trochanter (GT)** and reports the calibrated **Anterior Pelvic Tilt (APT)**.
It also calculates its own **validity** (agreement with APECS) and **test–retest reliability** live
as data are entered.

* **100 % on-device.** Photos and data never leave the phone. There is no analytics, no external API and no CDN.
  A Content-Security-Policy blocks every non-same-origin connection.
* **Works offline** after the first load, and **installs to the Android home screen** like a native app.
* **Mobile-first**, touch-optimised, tested on Chrome (Android) and Safari (iPhone).
* **v2.5.0:** three measurements per session — APT (side photo), **ASIS alignment** (front photo, right + left ASIS) and **PSIS alignment** (back photo, right + left PSIS), chosen per patient; Examiner 1 / 2 for inter-rater reliability; photo checklist confirmation before the first photo; photo-guide icon on every screen; finer camera grid; results cannot be saved while a marker is only estimated.
* **v2.4.0:** patient PDF report (result cards, scale graph, App vs APECS chart, marked photos, validity status) from the Result screen and each patient profile.
* **v2.3.0:** fixed app shell — the page never scrolls or bounces; every screen fits the phone; details open in sub-pages.
* **v2.2.0:** minimal layout, green-only fixed detection, Settings = Backup / Import / Export.

---

## 1. Quick start

```bash
bash scripts/fetch-vendor.sh            # once: downloads MediaPipe, WASM, model, jsPDF, idb
```

```bash
python3 -m http.server 8080             # or: npx serve .
```

Open <http://localhost:8080>. The badge in the top bar turns **"Offline ready ✓"** once everything is cached.

```bash
node scripts/run-tests.mjs              # unit tests in Node (also: tests.html, or Settings → Run unit tests)
```

> **Why not open `index.html` directly?** Service workers, camera access and "Install app" only work over
> **HTTPS or `localhost`**, never from a `file://` path. A single HTML file also cannot hold the WASM runtime and the
> neural-network model, so the app is a small static folder.

`scripts/fetch-vendor.sh --heavy` also downloads `pose_landmarker_heavy.task` (≈30 MB) for the "Heavy (accurate)" model
option in Settings.

### Pinned third-party files (all vendored locally)

| File | Source | Version |
|---|---|---|
| `vendor/vision_bundle.mjs`, `vendor/wasm/vision_wasm_internal.js` + `.wasm.gz` (gzip, decompressed in the browser) | `@mediapipe/tasks-vision` (npm) | 1.2.3 |
| `models/pose_landmarker_full.task` (+ optional heavy) | Google MediaPipe model storage | float16 / latest at fetch time |
| `vendor/jspdf.umd.min.js` | `jspdf` (npm) | 4.2.1 |
| `vendor/idb.umd.js` | `idb` (npm) | 8.0.4 |
| `vendor/fonts/plus-jakarta-sans-latin-wght-normal.woff2` | `@fontsource-variable/plus-jakarta-sans` (npm, SIL OFL 1.1) | 5.3.0 |

**Privacy patch.** `@mediapipe/tasks-vision` contains a usage logger that would POST to
`odml.pa.googleapis.com`. `fetch-vendor.sh` disables it (its `flush()` becomes a no-op) and stops with an error if
the patch cannot be applied. The CSP in `index.html` blocks the request anyway, as defence in depth.

---

## 2. Deploy for free (static hosting)

The host only serves files. **All processing still happens on the phone; photos are never uploaded.**

### GitHub Pages
1. Run `bash scripts/fetch-vendor.sh` and commit **everything**, including `vendor/` and `models/`. Each file is
   below GitHub's 100 MB limit.
2. Push to a GitHub repository → **Settings → Pages → Deploy from a branch** → `main` / root.
3. Open `https://<user>.github.io/<repo>/`. HTTPS is automatic. `.nojekyll` is included.

### Netlify
1. Run `bash scripts/fetch-vendor.sh`.
2. Drag the **unzipped** `ai-posturealign/` folder onto <https://app.netlify.com/drop> (every file is < 10 MB, Netlify's per-file limit), or connect the repo with no build command
   and publish directory `.`.
3. The `_headers` file sets the `.wasm` MIME type and stops the service worker from being cached by the browser.

### Updating
Change `VERSION` in `service-worker.js` (and `APP_VERSION` in `js/export.js`) on every release. Installed apps then
show **"New version available — reload"**.

---

## 3. Install on Android (step by step)

1. Open the app URL in **Chrome** on the phone.
2. Wait until the top bar shows **"Offline ready ✓"**. On first load about 25 MB is cached.
3. Tap Chrome's **⋮ menu → "Add to Home screen" / "Install app"** → Install.
4. Open **AI PostureAlign** from the home-screen icon. It runs full-screen, like a native app.
5. On the Capture screen tap **Open camera** and **allow camera permission**.
6. **Test offline:** switch on **Airplane mode**, reopen the app from the icon, and run a full analysis. It works
   without any network.

### iPhone (Safari)
1. Open the app link in **Safari** (on iPhone, only Safari can install web apps).
2. Wait for **"Offline ready ✓"**.
3. Tap the **Share** button (square with arrow) → **Add to Home Screen** → Add.
4. Open it from the home-screen icon and allow camera access (and motion access for the level guide).

### Giving the app to someone else
Send them the same link (WhatsApp, e-mail…). They open it in Chrome (Android) or Safari (iPhone) and install it the
same way. If WhatsApp opens the link in its own browser, tap ⋮ / the compass icon → **Open in Chrome / Safari** first.
Every phone keeps **its own** records; nothing is shared between phones. To combine data, export the CSV.

### Moving data between devices (laptop ↔ phone)
Data is stored only on the device (and per web address) where it was saved. To move it: **Patients → 💾 Backup all
data (file)** on the old device, send the file (AirDrop, Files, e-mail, WhatsApp as *Document*), then on the new device
**Patients → 📥 Restore / import data**. CSV exports from older versions can be imported the same way (measurements
only, no images). Duplicates are skipped. On iPhone every download opens the Share sheet (*Save to Files*, WhatsApp,
Mail …), because home-screen web apps cannot download files directly.

Saved records live in the phone's IndexedDB. The app asks Chrome for **persistent storage** so Android does not clear
it; the Records screen shows whether this was granted. Export CSV/PDF regularly as a backup.

---

## 4. Workflow

| # | Screen | What happens |
|---|---|---|
| 1 | **Patient** | Patient name and Patient ID (both required; existing patients are suggested and the next free ID is pre-filled), Session Pre/Post, Side, Trial 1 / Trial 2 (retest), optional examiner & notes. |
| 2 | **Capture** | Rear camera at the highest resolution, with a **level guide** that turns green within ±0.5°; the roll at capture is saved as a suggested calibration. Or **gallery upload**, with EXIF orientation corrected. |
| 3 | **AI analysis** | Runs automatically: pose model → person segmentation → pelvic ROI → marker detection → labelling. |
| 4 | **Review** | **✕ (top-left)** discards a wrong photo and returns to Capture. Opens zoomed onto the pelvic ROI. Pinch / two-finger pan / double-tap / + − ⤢. Drag markers (≥44 px targets) with a **magnifier loupe**. **Long-press** to place a marker. Undo/Redo, Re-run AI, colour sampling, ROI/skeleton/mask toggles, AI-pipeline panel. Angles update live. |
| 5 | **Calibrate** | Image horizontal (default), draggable **horizontal** or **plumb** reference line, **device level** (if captured in-app), or **manual °**. |
| 6 | **Results** | Calibrated APT (2 dp) with interpretation, raw APT, offset, femur inclination, coordinates, confidences, Detection_Status. Save, JPG/PNG, CSV (patient / all), PDF, Share, **Retest this patient (Trial 2)**. |
| 7 | **Patients** | Every analysis is **saved automatically**. Patients are numbered 1, 2, 3… (order of first visit) and listed by name with Pre / Post / APECS / Retest tags; search by name or ID and filter (e.g. APECS missing). Tapping a patient opens the **profile**: app APT, APECS value (editable), app − APECS difference vs. the acceptable limit, Trial 2 retest value vs. MDC95, detection status and confidence, photos, Pre→Post change (real change if > MDC95) and the study's current validity. Tab *All analyses* lists every single analysis. Export all (CSV), clear all (double confirmation). |
| 8 | **Validation** (📊 Validity button in the bottom bar) | Visible from the first patient: per-patient difference, mean (absolute) difference and % within the acceptable limit; ICC, r, LoA, SEM and MDC95 are added automatically from 3 patients. Data-entry table (numbered, by name): type the APECS value for each participant; saved instantly. Live statistics: ICC(2,1) with 95 % CI, Bland–Altman bias & LoA (vs. your acceptable limit), Pearson r with 95 % CI and p, SEM, MDC95, test–retest reliability (Trial 1 vs 2), AI detection rate, plain-language verdict and ready-to-copy results text. CSV + PDF export. |

**Detection_Status**
* `Auto-Detected`: all markers unchanged from the AI output.
* `Manually Adjusted (ASIS,GT)`: lists the markers that were moved.
* `Manual (PSIS)`: a marker was placed by hand because the AI did not find it.

A marker the AI could not find is put at an anatomically estimated position and shown as `Manual (estimated)` with a
dashed ring. The clinician must drag it onto the sticker or tap **Confirm estimated markers**.

---

## 5. Green sticker detection

The app uses **green stickers only**, with one fixed, validated colour range: hue **70°–180°** (= OpenCV "H 35–90"),
saturation ≥ 0.35 and value ≥ 0.35. There are no colour sliders or presets, so every photo is measured with the same
setting (v2.2.0 resets any older saved colour settings to this standard on first start).

* **Body outline.** The AI body outline is used only when it agrees with the body points (shoulders and hips) the
  pose model found. If the outline is unreliable, or using it would lose stickers, detection automatically runs
  without it. Photos are never altered (no background removal).
* **One difficult photo:** on the Markers screen open **Tools → Sample sticker colour** and tap a sticker. The
  measured colour is used **for that photo only**; the next photo starts from the standard setting again.
* **Clothing in the marker colour** (e.g. a green or olive kurta): the app recognises it (> 4 % of the pelvic area
  in the marker colour), warns, and never presents an anatomically implausible set of points (or an APT beyond
  ±40°) as auto-detected. Drag the markers into place by hand in that case.
* **Use the original camera photo.** Photos sent via WhatsApp or taken as screenshots are reduced to ~500–1600 px.
  The app warns when the long side is below 2000 px and runs an extra small-photo pass (always flagged for checking).

---

## 5b. Frontal alignment (ASIS / PSIS)

* **Front photo** (patient faces the camera): green stickers on the right and left ASIS. **Back photo** (back to the camera): right and left PSIS.
* The app finds the two stickers inside a pelvic box centred between both AI hip landmarks, labels the patient's right / left
  (front photo: right on the image left; back photo: right on the image right) and checks the pair is plausible
  (pelvis height, width, centred, tilt ≤ 15°).
* Angle after the same level correction as APT: `deg = atan2(y'_L − y'_R, |x'_R − x'_L|)`; **positive = right side higher**.
  The magnitude is compared with APECS (which shows the angle without a side). CSV columns: `Measure`, `Alignment_Deg`,
  `Alignment_Abs_Deg`, `Higher_Side`, `R_X/R_Y/L_X/L_Y`, `R_Conf/L_Conf`, `APECS_Align_Deg`, `Examiner_No`.
* Validity page: app vs APECS for APT, ASIS and PSIS; test–retest (Trial 1 vs 2) and inter-rater (Examiner 1 vs 2, Trial 1).

## 6. Methods (text for the thesis)

> **Image analysis pipeline.** Lateral photographs were analysed with a custom offline progressive web application
> (Align AI v2.0.0) running entirely on the examiner's smartphone. First, a deep convolutional neural network
> for human pose estimation, BlazePose GHUM (MediaPipe Pose Landmarker, *pose_landmarker_full*, MediaPipe Tasks Vision
> 1.2.3, executed on-device via WebAssembly with a GPU/WebGL2 delegate and automatic CPU fallback), estimated 33
> body landmarks and a per-pixel person-segmentation probability map. The segmentation map was thresholded at 0.5 and
> morphologically dilated to form a binary person mask, which removed background objects from further analysis.
> Using the ipsilateral hip landmark, a pelvic region of interest was defined (1.6 L × 1.4 L, shifted 0.25 L
> superiorly, where L is the hip–knee landmark distance). The model's landmarks were also used to check the
> patient's facing direction against the recorded side. Within the region of interest, and restricted to the person
> mask, green adhesive markers placed on the palpated ASIS, PSIS and greater trochanter were segmented in HSV colour
> space. The binary image was cleaned by morphological opening (3 × 3) and closing (5 × 5), and connected components
> were extracted. For each component we computed area, contour perimeter (Vossepoel–Smeulders estimator), circularity
> (4πA/P²), bounding-box aspect ratio and an intensity-weighted sub-pixel centroid. Components with circularity
> < 0.5, aspect ratio outside 0.4–2.5 (stickers on the curved pelvis appear as ovals in a lateral view) an
> implausible size, or weak colour strength (< 0.25; green glitter stickers measured 0.30–0.53 on clinic photos) were rejected; if fewer than three remained, the most plausible rejected blob was used as a
> flagged second choice. Each remaining candidate received an
> AI-guided confidence score (0–1) combining shape, size relative to the expected sticker size, colour purity and an
> anatomical-plausibility prior: a Gaussian likelihood of the candidate's position relative to the pose-estimated hip
> for each landmark role. The most plausible triplet was labelled by rule: GT as the most inferior marker, and ASIS and
> PSIS as the more anterior and the more posterior of the remaining two. The pose model was never used to move or
> replace a detected marker; final coordinates were the sticker centroids. An examiner reviewed every image and could
> correct marker positions with a magnified touch interface. The type of correction was logged
> (Detection_Status). Image roll was corrected with a calibration offset from a reference line (true horizontal or
> plumb line in the scene), the device inclination sensor, or manual entry, by rotating marker coordinates about the
> image centre by −offset. Anterior pelvic tilt was calculated as
> θ = atan2(y′ASIS − y′PSIS, |x′ASIS − x′PSIS|), where positive values indicate anterior tilt. This is the
> definition of the APECS lateral pelvis angle. Concurrent validity against APECS (the same photograph
> analysed in APECS with manually placed points) and test–retest reliability (two photographs after re-positioning), were assessed with ICC(2,1)
> (two-way random effects, absolute agreement, single measures; 95 % CI after McGraw & Wong), Bland–Altman bias and
> 95 % limits of agreement, Pearson's r, SEM and MDC95.

---

## 7. Angle definitions (image coordinates: origin top-left, +x right, +y down)

* **Calibration:** `Calibration_Deg` is the image angle of the reference line (positive = rotated clockwise in the
  photo). All points are rotated about the image centre by **−Calibration_Deg**.
* **APT:** `θ = atan2(y′ASIS − y′PSIS, |x′ASIS − x′PSIS|) · 180/π`. Positive = ASIS lower than PSIS = anterior tilt.
  Using the absolute horizontal distance makes the sign independent of Left/Right Lateral. `APT_Deg_Integer` is the
  rounded value, for direct comparison with APECS, which shows whole degrees.
* **GT** does not enter the APT formula. It is used to label the markers automatically (GT = most inferior) and as
  the top of the thigh segment.
* **Femur inclination (AI-estimated):** the angle of GT → MediaPipe knee (25 or 26) from true vertical, after
  calibration. Positive = knee anterior to GT.
* **AI_Hip_to_GT_px:** the distance from the MediaPipe hip landmark to the GT sticker. It quantifies how far
  pose-only estimation is from palpated landmarks.

All formulas are in `js/geometry.js` (`computeAPT()` etc.). Displayed and exported values are rounded to 2 decimals;
internal values keep full precision.

---

## 8. Exports

* **CSV** (UTF-8 with BOM, opens correctly in Excel). Columns in this exact order:
  `Patient_ID, Session, Side, ASIS_X, ASIS_Y, PSIS_X, PSIS_Y, GT_X, GT_Y, Calibration_Deg, Calibrated_APT_Deg, Detection_Status, Timestamp, Raw_APT_Deg, APT_Deg_Integer, Femur_Incl_Deg, ASIS_Conf, PSIS_Conf, GT_Conf, AI_Model, Inference_ms, Image_Width, Image_Height, APECS_APT_Deg, AI_Hip_to_GT_px, Trial`.
  Optionally a `Patient_Name` column is appended (Patients screen → *Include patient names in CSV exports*; off by
  default so research files stay de-identified).
  Coordinates are in original-image pixels; Timestamp is ISO 8601 local time with UTC offset.
* **Annotated image** (JPG/PNG, full resolution, APECS-like style): horizontal through ASIS with an orange APT wedge,
  ASIS–PSIS line, grey pelvic triangle, optional GT–knee femur line, calibrated horizontal, angle labels, patient
  info, Detection_Status, and an "AI-assisted (MediaPipe Pose)" footer. Grid and ROI box are optional.
* **PDF** (A4, 1 page): header, patient/session, capture details, annotated image, results, marker coordinates and
  confidences, Detection_Status, AI model, disclaimer. An optional "Validation summary" page can be added.
* **File names:** `PatientID_Session_Side_YYYYMMDD-HHMM.ext`. **Share…** uses the Web Share API
  (WhatsApp/Drive/e-mail) where the browser supports it.

---

## 9. Project structure

```
ai-posturealign/
├── index.html            app shell (all screens), CSP
├── styles.css            mobile-first UI, dark mode
├── manifest.webmanifest  PWA manifest (standalone, portrait, icons incl. maskable)
├── service-worker.js     precache everything, cache-first, versioned, update prompt
├── tests.html            browser unit-test runner
├── icons/                logo.svg (original logo), icon-192.png, icon-512.png, maskable-512.png
├── js/
│   ├── app.js            state, navigation, screens, AI pipeline orchestration
│   ├── camera.js         getUserMedia capture, level guide, EXIF orientation
│   ├── pose.js           MediaPipe Pose Landmarker, segmentation mask, ROI, facing check
│   ├── markers.js        HSV, morphology, components, contour features, scoring, labelling
│   ├── geometry.js       calibration rotation, computeAPT, femur angle
│   ├── stats.js          mean/SD, Pearson r ± CI, Bland–Altman, ICC(2,1) ± CI, SEM, MDC95, F/t distributions
│   ├── backup.js         backup / restore between devices (JSON, CSV import)
│   ├── validation.js     validity / reliability / detection report from saved records
│   ├── viewer.js         zoom/pan, drag handles, loupe, long-press
│   ├── storage.js        IndexedDB (idb) records, localStorage settings, persist()
│   ├── export.js         annotated image, CSV, PDF, validation export, share/download
│   └── tests.js          unit tests (geometry, stats, computer vision)
├── vendor/               tasks-vision bundle + wasm/, jspdf.umd.min.js, idb.umd.js
├── models/               pose_landmarker_full.task (+ optional heavy)
├── scripts/fetch-vendor.sh   one-time download of pinned vendor files and model
├── scripts/run-tests.mjs     Node test runner
├── _headers, .nojekyll       static-host helpers (Netlify / GitHub Pages)
└── README.md
```

---

## 10. Validation workflow (for the thesis)

1. On the Validation screen set the **acceptable limits of agreement** (e.g. ±3°) and **planned n** (e.g. 30) before
   data collection, and report them in your methods.
2. For every participant: tripod photo → analyse → **Save** (Trial 1). Open the **same photo in APECS**, place the
   points on the sticker centres, and type the APECS value in the Validation table (or on the Results screen).
3. For reliability: tap **Retest this patient (Trial 2)**, let the participant step away and back, take a second photo,
   save it.
4. The Validation screen updates after every entry: ICC(2,1) [95 % CI], Bland–Altman, r, SEM, MDC95, detection rate,
   with a verdict and ready-to-copy results text. Export the **Summary CSV/PDF** and the **All records CSV** for your
   statistics software.

**Validity traffic light** (Validity screen, Patients screen, Results screen and a dot on the 📊 Validity button):

| Light | Meaning |
|---|---|
| ⚪ grey — *Collecting data* | fewer than 3 patients with an APECS value |
| 🟠 amber — *On track* | ICC ≥ minimum and 95 % LoA within ±limit, but fewer than 10 patients or the lower 95 % CI of the ICC is still below the minimum |
| 🔴 red — *Not valid yet* | ICC below the minimum or LoA outside ±limit |
| 🟢 green — *VALID ✓* | at least 10 patients, ICC **and its lower 95 % CI** ≥ minimum (default 0.75 = "good", Koo & Li 2016; 0.90 selectable), LoA within ±limit |

The planned n is only a target; any number of patients can be added and all are included.

Validity uses the latest Trial 1 record of each Patient ID + Session; reliability pairs Trial 1 with Trial 2 of the
same Patient ID + Session.

## 11. Tests

`node scripts/run-tests.mjs` (or `tests.html`, or Settings → Run unit tests) checks 44 cases:

* horizontal ASIS–PSIS → 0.00°; ASIS 10 px lower over 100 px → +5.71°; ASIS higher → negative;
* Left vs Right Lateral give the same sign; calibration removes a known 3° tripod tilt; reference-line and
  device-roll offsets;
* APECS screenshot cases: 27.92° (APECS 27°), 18.25° (APECS 18°), 15.41°, each within ±0.5°;
* Bland–Altman (known bias/LoA), Pearson r (0.7746), ICC(2,1) on the Shrout & Fleiss (1979) dataset (0.29);
* ICC(2,1) 95 % CI, Pearson r 95 % CI and p-value, F quantile — all identical to R `irr` / Python `pingouin` / `scipy`;
  validation report pairing (Trial 1 vs APECS, Trial 1 vs Trial 2, detection rate); patient registry
  (numbering, names, APECS and retest differences, Pre→Post change);
* computer vision: circularity, sub-pixel centroids (< 0.15 px error), background/non-circular rejection,
  mirrored side labelling, missing-marker estimation, ROI-crop equivalence, colour sampling, dark/dim stickers
  (low-light pass) and rejection of yellow-green clothing prints.

---

## 12. Known limitations

* **2-D measurement of a 3-D structure.** Pelvic rotation in the transverse plane, the camera not being perpendicular
  to the sagittal plane, and perspective (camera height ≠ pelvis height) all change the projected angle. Follow the
  protocol: level tripod, 3 m, lens at pelvis height.
* **Palpation accuracy.** Results can only be as accurate as sticker placement; the app measures the stickers, not
  the bones. Soft tissue, adiposity and skin movement affect palpation.
* **Clothing.** Loose clothing can hide or shift stickers and degrades the AI person mask. Use tight or minimal
  clothing over the pelvis.
* **Lighting and colour.** Strong shadows, coloured light or glare change sticker colour; re-sample the colour if
  needed. Green clothing on the patient can produce false candidates, which are rejected by shape and anatomical
  scoring but may need review.
* **Pose model.** BlazePose may fail with unusual postures, heavy occlusion or several people in the frame. The app
  then falls back to colour-only detection on the whole image and warns the user. Femur inclination depends on the
  model's knee landmark and is reported as AI-estimated.
* **GPU variability.** On some GPUs/drivers the WebGL delegate returns an empty segmentation mask or fails. The app
  detects this and switches to the CPU delegate automatically; the AI-pipeline panel shows the reason.
* **Very large photos** (> 25 MP) are downscaled once on import to avoid running out of memory on phones. This is
  noted in the AI-pipeline panel.
* For research use only. Clinical interpretation by a qualified professional is required.
