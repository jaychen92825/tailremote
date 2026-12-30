#!/bin/bash
set -eu
cd "$(dirname "$0")"

configuration=${CONFIGURATION:-release}
ui_test=${TAILREMOTE_UI_TEST:-0}
touch_experiment=0
for arg in "$@"; do
    case "$arg" in
        --release) configuration=release ;;
        --debug) configuration=debug ;;
        --ui-test) ui_test=1 ;;
        --touch-experiment) touch_experiment=1 ;;
        *)
            echo "Unknown argument: $arg" >&2
            exit 2
            ;;
    esac
done
sdk_version=$(xcrun --show-sdk-version)
arch=${ARCH:-$(uname -m)}
build_flags=(
  -Xlinker -platform_version -Xlinker macos -Xlinker 13.0 -Xlinker "$sdk_version"
)
if [[ "$configuration" == "release" ]]; then
    export TAILRTC_DTLS_SERVER_ONLY=1
    build_flags+=(-Xswiftc -DTAILREMOTE_RELEASE_APP -Xswiftc -Osize -Xswiftc -whole-module-optimization -Xswiftc -Xfrontend -Xswiftc -enable-single-module-llvm-emission -Xswiftc -Xfrontend -Xswiftc -disable-reflection-metadata -Xswiftc -Xfrontend -Xswiftc -disable-async-frame-push-pop-metadata -Xswiftc -enforce-exclusivity=unchecked -Xcc -Oz -Xcc -flto=thin -Xcc -ffunction-sections -Xcc -fdata-sections -Xcc -fno-unwind-tables -Xcc -fno-asynchronous-unwind-tables -Xlinker -dead_strip -Xlinker -dead_strip_dylibs -Xlinker -no_exported_symbols -Xlinker -no_function_starts -Xlinker -no_compact_unwind -Xlinker -merge_zero_fill_sections)
    if [[ "$ui_test" == "1" ]]; then
        build_flags+=(-Xswiftc -DTAILREMOTE_UI_TEST)
    fi
    swift_frontend_help="$(swiftc -frontend -help-hidden 2>/dev/null || true)"
    for flag in \
        -internalize-at-link \
        -disable-concrete-type-metadata-mangled-name-accessors \
        -disable-reflection-names \
        -disable-generic-metadata-prespecialization \
        -experimental-hermetic-seal-at-link \
        -disable-preallocated-instantiation-caches \
        -disable-cond-fail-message-annotation \
        -mergeable-traps \
        -disable-async-frame-pointer-all; do
        if grep -Eq -- "(^|[[:space:]])${flag}([[:space:]]|$)" <<< "$swift_frontend_help"; then
            build_flags+=(-Xswiftc -Xfrontend -Xswiftc "$flag")
        fi
    done
    if grep -Eq -- '(^|[[:space:]])-sil-inline-caller-benefit-reduction-factor([[:space:]]|$)' <<< "$swift_frontend_help"; then
        build_flags+=(-Xswiftc -Xfrontend -Xswiftc -sil-inline-caller-benefit-reduction-factor -Xswiftc -Xfrontend -Xswiftc 4)
    fi
    swift_llvm_help="$(swiftc -frontend -Xllvm -help-hidden -parse-stdlib -c - </dev/null 2>&1 || true)"
    if grep -Eq -- '(^|[[:space:]])-{1,2}enable-machine-outliner=' <<< "$swift_llvm_help"; then
        build_flags+=(-Xswiftc -Xllvm -Xswiftc -enable-machine-outliner=never)
    fi
    ld_probe_dir=$(mktemp -d)
    if printf 'int main(void){return 0;}\n' > "$ld_probe_dir/p.c" \
        && xcrun clang -arch "$arch" -flto=thin -c "$ld_probe_dir/p.c" -o "$ld_probe_dir/p.o" 2>/dev/null; then
        if xcrun clang -arch "$arch" -mllvm -enable-machine-outliner=never -c "$ld_probe_dir/p.c" -o "$ld_probe_dir/p_c.o" 2>/dev/null; then
            build_flags+=(-Xcc -mllvm -Xcc -enable-machine-outliner=never)
        fi
        for ld_flag in -objc_relative_method_lists -no_eh_labels; do
            if xcrun clang -arch "$arch" -flto=thin -Wl,"$ld_flag" "$ld_probe_dir/p.o" -o "$ld_probe_dir/p" 2>/dev/null; then
                build_flags+=(-Xlinker "$ld_flag")
            fi
        done
        for mllvm_flag in -enable-machine-outliner=never -inline-threshold=5; do
            if xcrun clang -arch "$arch" -flto=thin -Wl,-mllvm,"$mllvm_flag" "$ld_probe_dir/p.o" -o "$ld_probe_dir/p" 2>/dev/null; then
                build_flags+=(-Xlinker -mllvm -Xlinker "$mllvm_flag")
            fi
        done
    fi
    rm -rf "$ld_probe_dir"
fi
swift build -c "$configuration" --arch "$arch" --product TailRemote "${build_flags[@]}"
products=$(swift build -c "$configuration" --arch "$arch" --show-bin-path)
app="$PWD/.build/TailRemote.app"
if [[ "$touch_experiment" == "1" ]]; then app="$PWD/.build/TailRemote Touch.app"; fi

rm -rf "$app/Contents/Frameworks"
mkdir -p "$app/Contents/"{MacOS,Resources,Library/LaunchDaemons}
cp Packaging/Info.plist "$app/Contents/Info.plist"
rm -f "$app/Contents/Resources/Assets.car"
cp Packaging/TailRemote.icns "$app/Contents/Resources/"
if [[ "$touch_experiment" == "1" ]]; then
    plist="$app/Contents/Info.plist"
    /usr/libexec/PlistBuddy -c 'Set :CFBundleIdentifier io.github.jaychen92825.tailremote.touch' "$plist"
    /usr/libexec/PlistBuddy -c 'Set :CFBundleName TailRemote Touch' "$plist"
    /usr/libexec/PlistBuddy -c 'Set :CFBundleDisplayName TailRemote Touch' "$plist"
    /usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString ${TOUCH_EXPERIMENT_VERSION:-2.5.27}" "$plist"
    /usr/libexec/PlistBuddy -c "Set :CFBundleVersion ${TOUCH_EXPERIMENT_VERSION:-2.5.27}" "$plist"
    # Texts macOS adds itself (errors, dialog buttons) follow the Mac's
    # language only for the languages named here.
    /usr/libexec/PlistBuddy -c 'Add :CFBundleAllowMixedLocalizations bool true' -c 'Add :CFBundleLocalizations array' "$plist"
    for language in en zh-Hans zh-Hant ja ko de fr es pt; do
        /usr/libexec/PlistBuddy -c "Add :CFBundleLocalizations: string $language" "$plist"
    done
    rm -f "$app/Contents/Library/LaunchDaemons/com.reddawn.tailremote.daemon.plist"
else
    cp Packaging/com.reddawn.tailremote.daemon.plist "$app/Contents/Library/LaunchDaemons/"
fi
cp "$products/TailRemote" "$app/Contents/MacOS/"
rsync -a --delete ../web/ "$app/Contents/Resources/Web/"
# The signaling server, for the user to deploy to their own Cloudflare account
# (see SignalServerSetup.swift).
rm -rf "$app/Contents/Resources/SignalServer"
python3 -B ../scripts/pack-signal-server.py "$app/Contents/Resources/SignalServer"

if [[ "$configuration" == "release" ]]; then
    # Served dynamically (180x180 PNG cached from TailRemote.icns) by Server.swift.
    rm -f "$app/Contents/Resources/Web/icon-180.png"
    python3 ../scripts/minify-web.py "$app/Contents/Resources/Web"
    # The minifier leaves the language packs out (other hosts load them from
    # the web); this app serves its own, so its own texts are in them and no
    # other server is asked.
    python3 ../scripts/minify-web.py --export-i18n "$app/Contents/Resources/Web/i18n" ../web
    strip -N "$app/Contents/MacOS/TailRemote"
fi

# TailRemote Microphone: a Core Audio plug-in bundled in the app and installed
# into /Library/Audio/Plug-Ins/HAL only when the user turns it on.
driver="$app/Contents/PlugIns/TailRemoteMic.driver"
rm -rf "$driver"
mkdir -p "$driver/Contents/MacOS"
cp MicDriver/Info.plist "$driver/Contents/Info.plist"
driver_build=$(mktemp -d)
for src in ThirdParty/libASPL/src/*.cpp MicDriver/TailRemoteMic.cpp; do
    xcrun clang++ -std=c++17 -O2 -fPIC -fvisibility=hidden -arch arm64 -arch x86_64 -mmacosx-version-min=13.0 \
        -Wno-unused-parameter -Wno-reorder-init-list -Wno-c99-designator \
        -IThirdParty/libASPL/include -IThirdParty/libASPL/src \
        -c "$src" -o "$driver_build/$(basename "$src" .cpp).o"
done
xcrun clang++ -bundle -arch arm64 -arch x86_64 -mmacosx-version-min=13.0 \
    -framework CoreFoundation -framework CoreAudio \
    -Wl,-exported_symbol,_TailRemoteMicEntryPoint \
    "$driver_build"/*.o -o "$driver/Contents/MacOS/TailRemoteMic"
rm -rf "$driver_build"

# shellcheck source=sign-identity.sh
source ./sign-identity.sh  # build.sh has cd'd into macos/
if [[ "$touch_experiment" == "1" ]]; then
    installed_apps=("$HOME/Applications/TailRemote Touch.app" "/Applications/TailRemote Touch.app")
else
    installed_apps=("$HOME/Applications/TailRemote.app" "/Applications/TailRemote.app")
fi
identity=$(choose_sign_identity "$touch_experiment" "${installed_apps[@]}") || exit 1
echo "Signing with: $identity" >&2
sign_flags=(--force --sign "$identity")
if [[ "${HARDENED_RUNTIME:-0}" == "1" ]]; then
    sign_flags+=(--options runtime --timestamp)
elif [[ "$identity" == "Developer ID Application:"* ]]; then
    sign_flags+=(--options runtime --timestamp=none)
else
    sign_flags+=(--timestamp=none)
fi
# The plug-in runs inside coreaudiod, which loads plug-ins signed this way
# (ad hoc included); no hardened runtime for it.
codesign --force --sign "$identity" --timestamp=none "$driver"
codesign "${sign_flags[@]}" "$app"
installed_app=""
for candidate in "${installed_apps[@]}"; do
    if [[ -d "$candidate" ]]; then installed_app=$candidate; break; fi
done
verify_app_identity "$app" "$installed_app" || exit 1
# Finder tracks the bundle's modification time when refreshing its icon.
touch "$app"
printf '%s\n' "$app"
