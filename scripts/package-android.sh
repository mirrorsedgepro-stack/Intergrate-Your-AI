#!/usr/bin/env bash
# Build the Android app into dist/Nexus-<version>-android.apk: one APK for phones and tablets (arm64-v8a and
# armeabi-v7a) and for emulators and Chromebooks (x86_64). Android 8.0 or newer. The same build is also packed as an
# app bundle (.aab), the format Google Play takes: it lands in dist/ when it is signed with the project's key and
# stays in target/android/ otherwise (a bundle signed with a throwaway key must never reach Play: the first upload
# fixes the app's upload key).
#
# Needs the Android SDK (build-tools and one platform) and NDK, found through ANDROID_HOME / ANDROID_SDK_ROOT and
# ANDROID_NDK_HOME / ANDROID_NDK_LATEST_HOME (GitHub's Linux and macOS runners have all of it), plus a JDK for the
# signing tools and javac. No Gradle: the app is a shared library and one small Java class (packaging/android/java),
# packaged with javac, d8, aapt2, zipalign and apksigner. The
# bundle is made by Google's bundletool: BUNDLETOOL names its jar, otherwise the pinned release is downloaded from
# github.com/google/bundletool and checked against its SHA-256.
#
# Signing: with ANDROID_KEYSTORE (path to a keystore), ANDROID_KEYSTORE_PASSWORD and ANDROID_KEY_ALIAS (and
# ANDROID_KEY_PASSWORD if the key has its own) the APK is signed with that key. Android only installs an update over
# an app signed with the same key, so keep it. Without them the APK is signed with a throwaway key made for this
# build: it installs, but the next build won't update it in place (uninstall first).
set -euo pipefail
cd "$(dirname "$0")/.."
version="$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -n1)"
# 2.1.3 -> 20103: Android compares this number, not the name, to tell an update from a downgrade.
IFS=. read -r major minor patch <<< "${version%%-*}"
version_code=$(( major * 10000 + minor * 100 + ${patch:-0} ))
min_sdk=26      # Android 8.0
target_sdk=36   # Android 16: what Google Play requires of new apps. The window is edge to edge; src/android.rs reads the insets.
bundletool_version=1.18.3
bundletool_sha256=a099cfa1543f55593bc2ed16a70a7c67fe54b1747bb7301f37fdfd6d91028e29

sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
[ -d "$sdk" ] || { echo "Set ANDROID_HOME to the Android SDK" >&2; exit 1; }
ndk="${ANDROID_NDK_HOME:-${ANDROID_NDK_LATEST_HOME:-}}"
[ -d "$ndk" ] || ndk="$(ls -d "$sdk"/ndk/* 2>/dev/null | sort -V | tail -n1)"
[ -d "$ndk" ] || { echo "Set ANDROID_NDK_HOME to the Android NDK" >&2; exit 1; }
tools="$(ls -d "$sdk"/build-tools/* 2>/dev/null | sort -V | tail -n1)"
[ -x "$tools/aapt2" ] || { echo "No build-tools in $sdk (sdkmanager 'build-tools;35.0.0')" >&2; exit 1; }
# The platform the app targets (or a newer one), installed if the SDK has its manager and lacks it.
platform_jar="$sdk/platforms/android-$target_sdk/android.jar"
if [ ! -f "$platform_jar" ]; then
  newest="$(ls -d "$sdk"/platforms/android-[0-9]* 2>/dev/null | sed 's|.*/android-||' | sort -V | tail -n1)"
  if [ -n "$newest" ] && [ "${newest%%[!0-9]*}" -ge "$target_sdk" ]; then platform_jar="$sdk/platforms/android-$newest/android.jar"
  else
    manager="$(ls "$sdk"/cmdline-tools/*/bin/sdkmanager 2>/dev/null | sort -V | tail -n1)"
    [ -x "$manager" ] || { echo "No Android $target_sdk platform in $sdk (sdkmanager 'platforms;android-$target_sdk')" >&2; exit 1; }
    yes 2>/dev/null | "$manager" "platforms;android-$target_sdk" >/dev/null || true
  fi
fi
[ -f "$platform_jar" ] || { echo "No Android $target_sdk platform in $sdk (sdkmanager 'platforms;android-$target_sdk')" >&2; exit 1; }
case "$(uname -s)" in Linux) host=linux-x86_64 ;; Darwin) host=darwin-x86_64 ;; *) echo "unsupported platform: $(uname -s)" >&2; exit 1 ;; esac
bin="$ndk/toolchains/llvm/prebuilt/$host/bin"
[ -x "$bin/llvm-ar" ] || { echo "No toolchain at $bin" >&2; exit 1; }

out=target/android
rm -rf "$out"; mkdir -p "$out/apk" dist
# Rust target : Android ABI folder : the NDK's compiler prefix
for triple in aarch64-linux-android:arm64-v8a:aarch64-linux-android armv7-linux-androideabi:armeabi-v7a:armv7a-linux-androideabi x86_64-linux-android:x86_64:x86_64-linux-android; do
  IFS=: read -r target abi clang <<< "$triple"
  rustup target add "$target" >/dev/null
  var="$(printf '%s' "$target" | tr 'a-z-' 'A-Z_')"
  export "CARGO_TARGET_${var}_LINKER=$bin/$clang$min_sdk-clang"
  export "CC_${target//-/_}=$bin/$clang$min_sdk-clang" "CXX_${target//-/_}=$bin/$clang$min_sdk-clang++" "AR_${target//-/_}=$bin/llvm-ar"
  # 16 KB pages: newer devices refuse a library aligned for 4 KB ones.
  export "CARGO_TARGET_${var}_RUSTFLAGS=-C link-arg=-Wl,-z,max-page-size=16384"
  # Only Android loads the app as a shared library, so that is asked for here rather than in Cargo.toml.
  cargo rustc --release --locked --lib --target "$target" --crate-type cdylib
  mkdir -p "$out/apk/lib/$abi"
  cp "target/$target/release/libnexus_app.so" "$out/apk/lib/$abi/"
done

"$tools/aapt2" compile --dir packaging/android/res -o "$out/res.zip"
"$tools/aapt2" link -o "$out/unaligned.apk" -I "$platform_jar" --manifest packaging/android/AndroidManifest.xml \
  --version-code "$version_code" --version-name "$version" --min-sdk-version "$min_sdk" --target-sdk-version "$target_sdk" "$out/res.zip"
# The app's one Java class (typing from the on-screen keyboard), compiled against the platform and turned into dex.
mkdir -p "$out/classes" "$out/dex"
javac -Xlint:-options -source 8 -target 8 -bootclasspath "$platform_jar" -d "$out/classes" $(find packaging/android/java -name '*.java')
"$tools/d8" --release --lib "$platform_jar" --min-api "$min_sdk" --output "$out/dex" $(find "$out/classes" -name '*.class')
[ -f "$out/dex/classes.dex" ] || { echo "d8 made no classes.dex" >&2; exit 1; }
cp "$out/dex/classes.dex" "$out/apk/classes.dex"
(cd "$out/apk" && zip -q -r -9 ../unaligned.apk lib classes.dex)
"$tools/zipalign" -f 4 "$out/unaligned.apk" "$out/aligned.apk"

apk="dist/Nexus-$version-android.apk"
if [ -n "${ANDROID_KEYSTORE:-}" ]; then
  [ -f "$ANDROID_KEYSTORE" ] || { echo "ANDROID_KEYSTORE is set but $ANDROID_KEYSTORE is not a file" >&2; exit 1; }
  [ -n "${ANDROID_KEYSTORE_PASSWORD:-}" ] && [ -n "${ANDROID_KEY_ALIAS:-}" ] || { echo "ANDROID_KEYSTORE needs ANDROID_KEYSTORE_PASSWORD and ANDROID_KEY_ALIAS" >&2; exit 1; }
  export ANDROID_KEY_PASSWORD="${ANDROID_KEY_PASSWORD:-$ANDROID_KEYSTORE_PASSWORD}"
  "$tools/apksigner" sign --ks "$ANDROID_KEYSTORE" --ks-key-alias "$ANDROID_KEY_ALIAS" --ks-pass env:ANDROID_KEYSTORE_PASSWORD --key-pass env:ANDROID_KEY_PASSWORD --out "$apk" "$out/aligned.apk"
  echo "Signed with $ANDROID_KEY_ALIAS from $ANDROID_KEYSTORE"
else
  keytool -genkeypair -keystore "$out/throwaway.jks" -storepass android -keypass android -alias nexus -keyalg RSA -keysize 2048 -validity 10000 \
    -dname "CN=Nexus (unsigned build), O=mirrorsedgepro-stack" >/dev/null 2>&1
  "$tools/apksigner" sign --ks "$out/throwaway.jks" --ks-key-alias nexus --ks-pass pass:android --key-pass pass:android --out "$apk" "$out/aligned.apk"
  rm -f "$out/throwaway.jks"
  echo "No ANDROID_KEYSTORE: signed with a throwaway key (installs, but a later build won't update it in place)"
fi
rm -f "$apk.idsig"
"$tools/apksigner" verify --min-sdk-version "$min_sdk" "$apk"

# --- The app bundle for Google Play: the same manifest, resources and libraries as one "base" module.
bundletool="${BUNDLETOOL:-}"
if [ -z "$bundletool" ]; then
  bundletool="$out/bundletool.jar"
  curl -fsSL --retry 3 -o "$bundletool" "https://github.com/google/bundletool/releases/download/$bundletool_version/bundletool-all-$bundletool_version.jar"
  got="$( (sha256sum "$bundletool" 2>/dev/null || shasum -a 256 "$bundletool") | cut -d' ' -f1)"
  [ "$got" = "$bundletool_sha256" ] || { echo "bundletool $bundletool_version has SHA-256 $got, expected $bundletool_sha256" >&2; exit 1; }
fi
"$tools/aapt2" link --proto-format -o "$out/proto.apk" -I "$platform_jar" --manifest packaging/android/AndroidManifest.xml \
  --version-code "$version_code" --version-name "$version" --min-sdk-version "$min_sdk" --target-sdk-version "$target_sdk" "$out/res.zip"
mkdir -p "$out/base/manifest"
unzip -q "$out/proto.apk" -d "$out/base"
mv "$out/base/AndroidManifest.xml" "$out/base/manifest/AndroidManifest.xml"
cp -R "$out/apk/lib" "$out/base/lib"
mkdir -p "$out/base/dex" && cp "$out/dex/classes.dex" "$out/base/dex/classes.dex"
(cd "$out/base" && zip -q -r ../base.zip .)
# The libraries stay compressed and are unpacked at install, as in the APK (the manifest asks for that).
printf '%s\n' '{"optimizations":{"uncompressNativeLibraries":{"enabled":false}}}' > "$out/BundleConfig.json"
aab="$out/Nexus-$version-android.aab"
java -jar "$bundletool" build-bundle --modules="$out/base.zip" --config="$out/BundleConfig.json" --output="$aab"
java -jar "$bundletool" validate --bundle="$aab" >/dev/null
if [ -n "${ANDROID_KEYSTORE:-}" ]; then
  jarsigner -keystore "$ANDROID_KEYSTORE" -storepass:env ANDROID_KEYSTORE_PASSWORD -keypass:env ANDROID_KEY_PASSWORD "$aab" "$ANDROID_KEY_ALIAS" >/dev/null
  jarsigner -verify "$aab" >/dev/null
  mv "$aab" dist/
  echo "App bundle for Google Play: dist/$(basename "$aab"), signed with $ANDROID_KEY_ALIAS"
else
  echo "App bundle built and valid, but unsigned: $aab (set ANDROID_KEYSTORE to make one for Google Play)"
fi
ls -la dist
