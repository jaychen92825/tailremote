#!/bin/bash
# Builds out/peer from peer.c and the engine in tailrtc/. Only writes to out/;
# the app and its build are not touched. Needs Xcode's command line tools and
# the same mbedTLS 3 the app is built with.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
rtc="$(cd "$here/../../tailrtc" && pwd)"
mkdir -p "$here/out"
flags=(-O2 -std=gnu11 -Wall -I "$rtc/include" -I "$rtc/src")
sources=()
for f in "$rtc"/src/*.c; do
  case "$(basename "$f")" in
    dtls.c|dtls_openssl.c|apple_alt.c|cng_alt.c) ;;
    *) sources+=("$f") ;;
  esac
done

if [[ "$(uname)" == Darwin ]]; then
  prefix=""
  for p in "${TAILRTC_MBEDTLS_PREFIX:-}" "$rtc/.deps/mbedtls-min" \
           /opt/homebrew/opt/mbedtls@3 /usr/local/opt/mbedtls@3 \
           /opt/homebrew/opt/mbedtls /usr/local/opt/mbedtls; do
    if [[ -n "$p" && -f "$p/lib/libmbedtls.a" ]] &&
       grep -Eq '^#define[[:space:]]+MBEDTLS_VERSION_MAJOR[[:space:]]+3([^0-9]|$)' "$p/include/mbedtls/build_info.h" 2>/dev/null; then
      prefix="$p"; break
    fi
  done
  if [[ -z "$prefix" ]]; then
    echo "mbedTLS 3 not found. Run tailrtc/scripts/build_mbedtls_min.sh once (the app build does the same)" >&2
    exit 1
  fi
  # The same files and libraries as in macos/Package.swift.
  sources+=("$rtc/src/dtls.c" "$rtc/src/apple_alt.c" "$rtc/src/crypto/ecp_p256_alt.c")
  flags+=(-I "$prefix/include")
  libs=("$prefix/lib/libmbedtls.a" "$prefix/lib/libmbedx509.a" "$prefix/lib/libmbedcrypto.a"
        -framework Security -framework CoreFoundation)
else
  # Linux, for the tests here: OpenSSL.
  sources+=("$rtc/src/dtls_openssl.c")
  flags+=(-D_GNU_SOURCE -DTAILRTC_CRYPTO_OPENSSL=1)
  libs=(-lssl -lcrypto -lpthread -lm)
fi
cc "${flags[@]}" -o "$here/out/peer" "$here/peer.c" "${sources[@]}" "${libs[@]}"
echo "Built $here/out/peer"
