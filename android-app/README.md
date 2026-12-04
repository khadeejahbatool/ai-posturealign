# Align AI – Android app (Capacitor)

Wraps the web app (repository root) as a native Android app. All files are inside the app (offline).

Build (Linux/Mac, JDK 21, Android SDK platform 36 + build-tools 36):

```bash
cd android-app
npm install
rm -rf www && mkdir www && (cd .. && tar --exclude=node_modules --exclude=.git --exclude=scripts --exclude=android-app --exclude=README.md --exclude=package.json -cf - .) | tar -xf - -C www
npx cap sync android
cd android && ./gradlew assembleRelease
```

Signing: create `android/keystore.properties` (storeFile, storePassword, keyAlias, keyPassword) pointing to the
**alignai-release.jks** key kept by the app owner. Use the SAME key for every update, otherwise Android refuses to
install the update over the old version. Never commit the key or the properties file.

Notes: Android unpacks `.gz` assets at build time, so the AI engine ships as `vendor/wasm/vision_wasm_internal.wasm`
(js/pose.js loads either). Files are saved to Documents/AlignAI and offered in the share sheet (@capacitor/filesystem, @capacitor/share).
