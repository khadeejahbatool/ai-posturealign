#!/usr/bin/env bash
# -----------------------------------------------------------------------------
# AI PostureAlign – one-time build step.
# Downloads the exact, pinned third-party files the app needs and places them in
# vendor/ and models/ so that the app NEVER calls a CDN at runtime.
#
#   @mediapipe/tasks-vision  (JS bundle + WASM)   -> vendor/
#   jsPDF (UMD build)                              -> vendor/jspdf.umd.min.js
#   idb   (IndexedDB promise wrapper, UMD)         -> vendor/idb.umd.js
#   pose_landmarker_full.task  (BlazePose GHUM)    -> models/
#   pose_landmarker_heavy.task (optional, --heavy) -> models/
#
# Usage:  bash scripts/fetch-vendor.sh            (full model only)
#         bash scripts/fetch-vendor.sh --heavy    (also the heavy model, ~30 MB)
# Requires: curl, tar.  Run from anywhere.
# -----------------------------------------------------------------------------
set -euo pipefail

TASKS_VISION_VERSION="1.2.3"
JSPDF_VERSION="4.2.1"
IDB_VERSION="8.0.4"
JAKARTA_VERSION="5.3.0"  # @fontsource-variable/plus-jakarta-sans (SIL Open Font License 1.1)
MODEL_BASE="https://storage.googleapis.com/mediapipe-models/pose_landmarker"
REGISTRY="https://registry.npmjs.org"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VENDOR="$ROOT/vendor"
MODELS="$ROOT/models"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

WANT_HEAVY=0
for arg in "$@"; do [[ "$arg" == "--heavy" ]] && WANT_HEAVY=1; done

mkdir -p "$VENDOR/wasm" "$MODELS"

fetch() { # url dest
  echo "  ↓ $1"
  curl -fL --retry 4 --retry-delay 2 -o "$2" "$1"
}

npm_tarball() { # scoped-or-plain-name version outdir
  local name="$1" ver="$2" out="$3"
  local base="${name##*/}"
  mkdir -p "$out"
  fetch "$REGISTRY/$name/-/$base-$ver.tgz" "$TMP/$base.tgz"
  tar -xzf "$TMP/$base.tgz" -C "$out"
}

echo "▶ @mediapipe/tasks-vision@$TASKS_VISION_VERSION"
npm_tarball "@mediapipe/tasks-vision" "$TASKS_VISION_VERSION" "$TMP/tv"
cp "$TMP/tv/package/vision_bundle.mjs"            "$VENDOR/vision_bundle.mjs"
cp "$TMP/tv/package/wasm/vision_wasm_internal.js"   "$VENDOR/wasm/"
# The 14 MB engine is stored gzip-compressed (≈ 4 MB): static hosts such as Netlify reject
# files larger than 10 MB. The app decompresses it in the browser (js/pose.js → loadFileset).
gzip -9 -c "$TMP/tv/package/wasm/vision_wasm_internal.wasm" > "$VENDOR/wasm/vision_wasm_internal.wasm.gz"
rm -f "$VENDOR/wasm/vision_wasm_internal.wasm"
cp "$TMP/tv/package/README.md" "$VENDOR/tasks-vision.README.md" 2>/dev/null || true

# PRIVACY PATCH: tasks-vision contains a usage logger that POSTs to
# https://odml.pa.googleapis.com/v1/log. This app must make no external calls, so the
# logger's flush() is turned into a no-op that just drops queued events.
# (index.html also has a Content-Security-Policy that blocks any non-same-origin connection.)
LOG_FLUSH='flush(t,e){if(this.error)'
if grep -qF "$LOG_FLUSH" "$VENDOR/vision_bundle.mjs"; then
  sed -i.bak "s/flush(t,e){if(this.error)/flush(t,e){this.i=[];t?.();return;if(this.error)/" "$VENDOR/vision_bundle.mjs"
  rm -f "$VENDOR/vision_bundle.mjs.bak"
  grep -qF 'flush(t,e){this.i=[];t?.();return;' "$VENDOR/vision_bundle.mjs" || { echo "✘ telemetry patch failed"; exit 1; }
  echo "  ✔ MediaPipe usage logging disabled"
else
  echo "✘ Could not find the MediaPipe logger in vision_bundle.mjs (version changed?)."
  echo "  Update the privacy patch in scripts/fetch-vendor.sh before deploying."; exit 1
fi

echo "▶ jspdf@$JSPDF_VERSION"
npm_tarball "jspdf" "$JSPDF_VERSION" "$TMP/jspdf"
cp "$TMP/jspdf/package/dist/jspdf.umd.min.js" "$VENDOR/jspdf.umd.min.js"

echo "▶ idb@$IDB_VERSION"
npm_tarball "idb" "$IDB_VERSION" "$TMP/idb"
cp "$TMP/idb/package/build/umd.js" "$VENDOR/idb.umd.js"

echo "▶ Plus Jakarta Sans font (@fontsource-variable/plus-jakarta-sans@$JAKARTA_VERSION)"
npm_tarball "@fontsource-variable/plus-jakarta-sans" "$JAKARTA_VERSION" "$TMP/jakarta"
mkdir -p "$VENDOR/fonts"
rm -f "$VENDOR/fonts/"nunito* "$VENDOR/fonts/Nunito-OFL-LICENSE.txt"
cp "$TMP/jakarta/package/files/plus-jakarta-sans-latin-wght-normal.woff2" "$VENDOR/fonts/plus-jakarta-sans-latin-wght-normal.woff2"
cp "$TMP/jakarta/package/LICENSE" "$VENDOR/fonts/PlusJakartaSans-OFL-LICENSE.txt" 2>/dev/null || true

echo "▶ pose_landmarker_full.task"
fetch "$MODEL_BASE/pose_landmarker_full/float16/latest/pose_landmarker_full.task" "$MODELS/pose_landmarker_full.task"
if [[ $WANT_HEAVY -eq 1 ]]; then
  echo "▶ pose_landmarker_heavy.task"
  fetch "$MODEL_BASE/pose_landmarker_heavy/float16/latest/pose_landmarker_heavy.task" "$MODELS/pose_landmarker_heavy.task"
fi

cat > "$VENDOR/VERSIONS.txt" <<TXT
@mediapipe/tasks-vision $TASKS_VISION_VERSION
jspdf $JSPDF_VERSION
idb $IDB_VERSION
Plus Jakarta Sans font (@fontsource-variable/plus-jakarta-sans) $JAKARTA_VERSION
pose_landmarker_full.task (float16, latest at fetch time $(date -u +%Y-%m-%d))
TXT

echo "✔ Vendor files ready:"
ls -lh "$VENDOR" "$VENDOR/wasm" "$MODELS"
