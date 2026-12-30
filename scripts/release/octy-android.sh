#!/usr/bin/env bash
# Builds the Octy test app for Android (channel `preview`, apps/mobile/src/channels.ts) as one APK a
# person can install without a store: octy-android.sh <new-dir>. Uploads nothing.
#
# With OCTY_ANDROID_KEYSTORE and its three companions set, it is a release build signed with that
# key, and it installs over an earlier one. Without them it is a debug build signed with a key made
# on this machine, so an app from another machine has to be removed first.
set -euo pipefail

out="${1:?usage: octy-android.sh <new-dir>}"
: "${ANDROID_HOME:?set ANDROID_HOME to the Android SDK folder}"
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root/apps/mobile"
mkdir -p "$out"

# Gradle downloads missing SDK packages only for a licence that was accepted. This script never
# accepts one.
if [ ! -s "$ANDROID_HOME/licenses/android-sdk-license" ]; then
  echo "The Android SDK licence is not accepted on this machine; nothing was built"
  exit 1
fi

export OCTY_CHANNEL=preview
version="$(node -p 'require("./package.json").version')"

if [ -n "${OCTY_ANDROID_KEYSTORE:-}" ]; then
  : "${OCTY_ANDROID_KEYSTORE_PASSWORD:?}" "${OCTY_ANDROID_KEY_ALIAS:?}" "${OCTY_ANDROID_KEY_PASSWORD:?}"
  signing=release
  bun run android:apk
else
  signing=debug
  echo "No signing key: building with a key made on this machine"
  bun run android:debug
fi

apk="$out/octy-preview-$version.apk"
cp "android/app/build/outputs/apk/$signing/app-$signing.apk" "$apk"

# Android refuses an app whose signature does not verify, so check the file itself, and say in the
# log which app, version and signer it is.
tools="$(find "$ANDROID_HOME/build-tools" -mindepth 1 -maxdepth 1 -type d | sort -V | tail -1)"
"$tools/apksigner" verify --verbose --print-certs "$apk"
badging="$("$tools/aapt2" dump badging "$apk")"
grep -E '^(package|application-label|minSdkVersion|sdkVersion|targetSdkVersion):' <<<"$badging"
grep -q "^package: name='dev.adea.octy.preview' .*versionName='$version'" <<<"$badging" ||
  { echo "The APK is not Octy Preview $version"; exit 1; }
(cd "$out" && sha256sum "$(basename "$apk")" | tee SHA256SUMS)

# A merge request also runs the app's tests, which draw the widget and the notification from sample
# counts, and keeps the pictures beside the APK. A release does not wait for them again.
if [ -n "${CI_MERGE_REQUEST_IID:-}" ]; then
  cd "$root/apps/mobile"
  bun run android:test
  cp -R android/app/build/previews "$out/previews"
fi
