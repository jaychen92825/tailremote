# Signing identity selection and checks for build.sh (sourced, bash).
#
# macOS ties Screen Recording and Accessibility permissions to the app's
# designated requirement. An app re-signed with a different identity (or ad
# hoc) keeps showing "on" in System Settings while macOS refuses it, so every
# build that replaces an installed app must use the same identity.
#
# Rules:
# - SIGN_IDENTITY=<name>: use it; it must be a valid codesigning identity.
# - TailRemote Touch builds: use LOCAL_SIGN_IDENTITY (default "TailRemote
#   Touch Local Signing"), or the identity of the installed app. If neither
#   is available, stop with an error instead of falling back to ad hoc.
# - Ad hoc ("-") only when asked for (SIGN_IDENTITY=-) and, for Touch builds,
#   only with ALLOW_ADHOC=1, because it drops the app's permissions.
# - After signing, verify_app_identity checks the signature and compares the
#   designated requirement with the installed app's (ALLOW_IDENTITY_CHANGE=1
#   to accept a change on purpose).

sign_identities() { security find-identity -v -p codesigning 2>/dev/null; }

has_sign_identity() {
    grep -Fq "\"$1\"" <<< "$(sign_identities)"
}

installed_app_authority() {
    local installed=$1
    [[ -d "$installed" ]] || return 0
    codesign -dvv "$installed" 2>&1 | awk -F= '/^Authority=/{print $2; exit}'
}

designated_requirement() {
    codesign -d -r- "$1" 2>&1 | sed -n 's/^designated => //p'
}

# choose_sign_identity <touch_experiment 0|1> <installed app path...>
# Prints the identity, or prints an error to stderr and returns 1.
choose_sign_identity() {
    local touch=$1
    shift
    local local_identity=${LOCAL_SIGN_IDENTITY:-TailRemote Touch Local Signing}
    if [[ -n "${SIGN_IDENTITY:-}" && "$SIGN_IDENTITY" != "-" ]]; then
        if ! has_sign_identity "$SIGN_IDENTITY"; then
            echo "error: signing identity \"$SIGN_IDENTITY\" is not in the keychain (security find-identity -v -p codesigning)." >&2
            return 1
        fi
        printf '%s\n' "$SIGN_IDENTITY"
        return 0
    fi
    if [[ "${SIGN_IDENTITY:-}" == "-" ]]; then
        if [[ "$touch" == "1" && "${ALLOW_ADHOC:-0}" != "1" ]]; then
            echo "error: SIGN_IDENTITY=- would sign TailRemote Touch ad hoc, and macOS would stop honoring its Screen Recording and Accessibility permissions." >&2
            if has_sign_identity "$local_identity"; then
                echo "       Leave SIGN_IDENTITY out to sign with \"$local_identity\", or set ALLOW_ADHOC=1 if you really want ad hoc." >&2
            else
                echo "       Set ALLOW_ADHOC=1 if you really want ad hoc." >&2
            fi
            return 1
        fi
        echo "warning: signing ad hoc; macOS permissions granted to an earlier build will not apply." >&2
        printf '%s\n' "-"
        return 0
    fi
    local installed auth
    for installed in "$@"; do
        auth=$(installed_app_authority "$installed")
        if [[ -n "$auth" ]] && has_sign_identity "$auth"; then
            printf '%s\n' "$auth"
            return 0
        fi
    done
    if [[ "$touch" == "1" ]]; then
        if has_sign_identity "$local_identity"; then
            printf '%s\n' "$local_identity"
            return 0
        fi
        echo "error: the signing identity \"$local_identity\" is not in the keychain, and the installed app's identity isn't either." >&2
        echo "       Import or create it (it must be the certificate the installed app was signed with), or set SIGN_IDENTITY." >&2
        echo "       Not falling back to ad hoc: that would drop Screen Recording and Accessibility permissions." >&2
        return 1
    fi
    local identity
    identity=$(awk -F'"' '/"Developer ID Application:/ {print $2; exit}' <<< "$(sign_identities)")
    [[ -z "$identity" ]] && identity=$(awk -F'"' '/"Apple Development:/ {print $2; exit}' <<< "$(sign_identities)")
    printf '%s\n' "${identity:--}"
}

# verify_app_identity <built app> [installed app]
verify_app_identity() {
    local app=$1 installed=${2:-}
    if ! codesign --verify --deep --strict "$app"; then
        echo "error: codesign verification failed for $app" >&2
        return 1
    fi
    local built_dr installed_dr
    built_dr=$(designated_requirement "$app")
    echo "Designated requirement: ${built_dr:-<none>}" >&2
    if [[ -n "${EXPECTED_REQUIREMENT:-}" && "$built_dr" != "$EXPECTED_REQUIREMENT" ]]; then
        echo "error: designated requirement differs from EXPECTED_REQUIREMENT." >&2
        echo "       expected: $EXPECTED_REQUIREMENT" >&2
        return 1
    fi
    if [[ -n "$installed" && -d "$installed" ]]; then
        installed_dr=$(designated_requirement "$installed")
        if [[ -n "$installed_dr" && "$built_dr" != "$installed_dr" ]]; then
            if [[ "${ALLOW_IDENTITY_CHANGE:-0}" == "1" ]]; then
                echo "warning: signing identity changed from the installed app (ALLOW_IDENTITY_CHANGE=1)." >&2
            else
                echo "error: this build's designated requirement differs from the installed app's:" >&2
                echo "       installed: $installed_dr" >&2
                echo "       built:     $built_dr" >&2
                echo "       Installing it would drop the app's Screen Recording and Accessibility permissions." >&2
                echo "       Sign with the installed app's identity, or set ALLOW_IDENTITY_CHANGE=1 on purpose." >&2
                return 1
            fi
        else
            echo "Same identity as the installed app: $installed" >&2
        fi
    fi
}
