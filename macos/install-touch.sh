#!/bin/bash
# Installs the Touch edition that build.sh made over the installed one, with
# nobody at the Mac: the saved unlock password goes from the old version to the
# new one (UnlockHandover.swift), and the old version comes back if the new one
# isn't up in time. A viewer that is connected drops and connects again.
#
#   macos/install-touch.sh [new app] [installed app]
set -u
here=$(cd "$(dirname "$0")" && pwd)
new=${1:-"$here/.build/TailRemote Touch.app"}
app=${2:-"$HOME/Applications/TailRemote Touch.app"}
old_apps="$here/.build/previous"
wait_seconds=${TAILREMOTE_INSTALL_WAIT:-60}
program=Contents/MacOS/TailRemote

version() { /usr/libexec/PlistBuddy -c "Print CFBundleShortVersionString" "$1/Contents/Info.plist" 2>/dev/null; }
status() { "$app/$program" status 2>/dev/null; }
is_up() { status | grep -q "^Status:   Ready"; }
pids() { pgrep -f "^$app/$program\$"; }
die() { echo "$1" >&2; exit 1; }
until_true() { local left=$(($1 * 2)); shift; while ! "$@"; do ((left-- > 0)) || return 1; sleep 0.5; done; }
is_gone() { [[ -z "$(pids)" ]]; }
came_back() { ! is_gone; }

# Its menu bar icon or the watcher for crashes may open the app again.
quit_app() {
    local try
    for try in 1 2 3 4; do
        if ! is_gone; then "$app/$program" stop >/dev/null 2>&1; until_true 15 is_gone; fi
        until_true 5 came_back || return 0
    done
    return 1
}

# The folder of the app stays: the login item follows it.
put_in_place() { ditto "$1/Contents" "$app/Contents" && touch "$app" && codesign --verify --deep --strict "$app"; }

go_back() {
    echo "$1. Putting $old_version back." >&2
    "$new/$program" unlock-handover "$backup" >/dev/null 2>&1
    quit_app || pids | xargs kill -9
    rm -rf "$app/Contents"
    put_in_place "$backup" || die "That failed too. The old version is in $backup"
    open -g "$app"
    until_true 30 is_up && echo "$old_version is running again." >&2
    exit 1
}

[[ -d "$app/Contents" ]] || die "Not installed yet: $app"
codesign --verify --deep --strict "$new" || die "Build it first: macos/build.sh --release --touch-experiment"
requirement=$(codesign -d -r- "$app" 2>/dev/null | sed -n 's/^designated => //p')
codesign --verify -R "=$requirement" "$new" || die "The new version isn't signed like the installed one."
[[ "$(ls -A "$app")" == Contents ]] || die "There is more than the app in $app"
new_version=$(version "$new")
old_version=$(version "$app")
backup="$old_apps/TailRemote Touch $old_version.app"

rm -rf "$backup"
mkdir -p "$old_apps"
ditto "$app" "$backup" && codesign --verify --deep --strict "$backup" || die "No backup, nothing changed."
# A version from before 2.5.22 doesn't know this yet, and prints its help.
if ! said=$("$app/$program" unlock-handover "$new" 2>&1); then
    grep -q "^Usage:" <<<"$said" || echo "$said"
    echo "The Mac will ask for its login password once. TailRemote is reachable meanwhile."
fi
if ! quit_app; then
    "$new/$program" unlock-handover "$app" >/dev/null 2>&1
    die "$old_version doesn't close, nothing changed."
fi
rm -rf "$app/Contents"
put_in_place "$new" || go_back "Copying failed"
open -g "$app"
until_true "$wait_seconds" is_up || go_back "$new_version isn't up after $wait_seconds s"
[[ "$(status | sed -n 's/^Version:  //p')" == "$new_version" ]] || go_back "Another version is running"
# One old version is enough.
for old in "$old_apps/TailRemote Touch "*.app; do
    [[ "$old" == "$backup" ]] || rm -rf "$old"
done
echo "$new_version is running (was $old_version, kept in $backup)"
