# Development, Packaging & Testing

This document covers building TailRemote from source, signing/notarizing macOS releases, and running end-to-end tests.

---

## Build from Source

### macOS
Requires Xcode Command Line Tools (Swift 5.10+) on Apple Silicon (macOS 13.0+):

```sh
./macos/install.sh
open ~/Applications/TailRemote.app
```

This builds `TailRemote.app`, installs it to `~/Applications/TailRemote.app`, and symlinks the CLI to `/opt/homebrew/bin/tailremote`.

Settings are persisted in `~/Library/Application Support/TailRemote/settings.json`.

### Windows
Requires CMake 3.24+ and Visual Studio 2022 Build Tools. See [windows/README.md](../windows/README.md) for full Windows setup and build instructions:

```powershell
.\windows\build.ps1 -Architecture x64
```

### Omarchy / Arch Linux
Requires CMake, Ninja, GCC, `wayland`, `wayland-protocols`, `libpipewire`, `wl-clipboard`, and `curl`:

```sh
./tailrtc/scripts/build_mbedtls_min.sh
cmake -S linux -B linux/build -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build linux/build
ctest --test-dir linux/build --output-on-failure
```

### Slim WebRTC Source Build (macOS Benchmark / Receiver Harness Only)
Production macOS, Windows, and Linux builds use the in-tree C `tailrtc/` engine. If you want to run the macOS head-to-head `MediaTransport` benchmark against libwebrtc M158 as a reference receiver:

```sh
# macOS: build slim WebRTC.xcframework for the reference receiver / benchmark harness
./scripts/webrtc/build-macos.sh
TAILREMOTE_WEBRTC_LOCAL_PATH=/path/to/WebRTC.xcframework swift test --package-path macos
```

---

## Packaging & Notarization (macOS Release)

To build a signed `.dmg` and `.zip` for distribution (requires a `Developer ID Application` certificate):

```sh
# One-time setup for Apple notarization credentials
xcrun notarytool store-credentials tailremote \
  --apple-id <your-apple-id> \
  --team-id <YOUR_TEAM_ID> \
  --password <app-specific-password>

# Build, sign with hardened runtime, notarize, and staple
NOTARY_PROFILE=tailremote ./macos/release.sh
```

Output artifacts are written to `macos/dist/`.

---

## End-to-End Tests

With a virtual display active on macOS, run the visual input fixture on the host:

```sh
swift tests/e2e/input-fixture.swift
```

On the viewer machine (Chrome + Node.js 22+):

```sh
HEADED=1 node tests/e2e/viewer.mjs "$HOST_URL/display/virtual" --fixture
```

## Experimental touchscreen interaction (fork)

In the web viewer on a phone or tablet, tap the input mode button to cycle
**Mouse → Touch → Direct → Mouse**. This is opt-in; existing saved Mouse and
Direct preferences retain their behavior. No host protocol changes are needed.

| Gesture in Touch mode | Behavior |
| --- | --- |
| Tap | Absolute click, without waiting for the legacy double-tap zoom timer |
| One-finger swipe | Scroll the remote control under the initial touch point, even when the viewer is zoomed |
| Fast swipe / touch again | Inertial scrolling / immediately stop local inertia |
| Hold without moving, then release | Right-click (context menu) |
| Hold, then move | Left-button drag until lift/cancel |
| Two-finger pinch (macOS host) | Remote magnify using the existing host event; app support varies |
| Two-finger pinch (other hosts) | Local viewer zoom |
| Two-finger parallel drag while zoomed | Local viewer pan |
| Three-finger drag or pinch | Local viewer pan or zoom, including on macOS |

The hold delay is 420 ms and the swipe threshold is 8 CSS pixels. macOS wheel
deltas use an approximate display-to-viewer scale; scroll behavior is application-dependent.
The mode is **touch gesture emulation**, not raw multi-contact touchscreen
injection. In particular, the macOS magnify path reuses the upstream event
implementation; it is not a newly implemented digitizer or accessibility driver.

Unit tests exercise actual touch handlers with a deterministic clock and the
existing binary input encoder:

```sh
node --test tests/*.test.mjs
```

Before using in production, verify on a physical phone and real host: Chrome/
Safari scrolling and inertia, Finder file drag, text selection through
hold-and-drag, right-click, zoom in/out, screen switching, connection loss,
and mode switching. Compare both legacy modes as a regression check.

### macOS Touch experimental bundle

For a local build that can be installed alongside the official application without
sharing its macOS privacy identity, use:

```sh
SIGN_IDENTITY=- TOUCH_EXPERIMENT_VERSION=2.4.1 ./macos/build.sh --touch-experiment
```

The output is `macos/.build/TailRemote Touch.app` (bundle ID
`io.github.jaychen92825.tailremote.touch`). Install and open this bundle, then
grant its own Screen Recording and Accessibility permissions in System Settings.
An ad-hoc signed rebuild may require renewed consent. Do not reset or alter the
official app's privacy grants. Official updates and the privileged Remote Unlock
daemon are disabled for the experiment: that service only trusts the officially
signed app. **Unlock From Your Phone** in the main window turns on passkey unlock
instead (see below), which needs no service. **Launch at login** is off until it is
clicked (`SMAppService.mainApp`); macOS may want it allowed under System
Settings, General, Login Items. Both editions can remain installed, but only one
can run: they share the host port and existing network configuration. When the
port is taken, the window and the menu say by whom, and the app goes on by
itself once it is free (`LocalPort`, `AppDelegate.waitForPort`). When replacing
an installed build, keep the app's folder and swap what is in it, so that the
login item doesn't follow the old one to its backup.

### Touch screen fit and app manager (fork)

In touchscreen mode on a phone or tablet, the viewer resizes the host's virtual display to the visible stage (`web/touch-fit.js`): 540 points wide for a portrait phone, the narrowest 2x size for landscape, tablet width divided by 1.24. It refits on rotation and when switching into touchscreen mode, and skips while the soft keyboard is open. Physical displays are never resized.

The **Apps** button (macOS hosts; at the bottom on phones and tablets, in the toolbar's More menu on a computer) opens an app manager (`web/app-manager.js`):

- **Running:** apps ordered by recent use, each with its windows and where they are. **Move here** puts a window on the display being viewed (filling it in touchscreen mode), **Put back** returns it to where it was.
- **All:** installed apps; tapping one opens it and moves its new window (or its front window) to the display being viewed.

Host routes (`macos/Sources/TailRemote/HostControllerWindows.swift`, `Platform/PlatformWindows.swift`): `GET /api/windows`, `GET /api/apps`, `GET /api/apps/icon?bundle=`, `POST /api/windows/move`, `POST /api/windows/focus`, `POST /api/windows/restore`, `POST /api/apps/open`. Windows are moved with the Accessibility API, which TailRemote already needs for input. The original frame of each moved window is kept in `placed-windows.json` next to `settings.json`; removing the virtual display puts its windows back first.

Search matches app names, window titles and, for Chinese names, full pinyin or initials (the host adds a `pinyin` field, e.g. `beiwanglu bwl`). Windows in other desktops (Spaces) and full-screen Spaces are listed from the window server and reached by remote token when moved; this is best effort. Apps also keep windows they closed or never showed, and the window server lists those the same way (Claude had one titled "Claude", so it was in the list twice, and tapping that one failed). `WindowSpaces` leaves out a window that is on no desktop, or on one that is on show without it, and `ReachableWindows` one that the app itself says it doesn't have (asked once per window, again after a minute). A window that is gone when tapped leaves the list at once, with a message in the viewer's language.

**New windows follow to this screen** (a switch in the panel, `POST /api/windows/follow`): while on, a window the front app opens from a window that sits on the target display is moved there too, such as a picture or a link opened on the phone. Only never-seen windows of the same app follow. It turns off when the last viewer disconnects or the virtual display is removed.

**Make this the main display while connected** (a switch shown when viewing the virtual display, `POST /api/main-display/auto`, stored as `autoMainDisplay` in `settings.json`, off by default): while a viewer streams the virtual display, the host shifts the display arrangement so the virtual display sits at the origin and becomes the main display (menu bar, Dock, new windows and the login window move there, and macOS swaps the windows of the old and new main display). 15 seconds after the last viewer leaves, on quit, when the switch is turned off and when the virtual display is removed, the saved arrangement is put back. The change is for the current login only; if TailRemote crashes, the virtual display disappears and macOS falls back to the Mac's own screen. Windows moved by the app manager remember the shift so **Put back** lands in the right place.

**Cover the Mac's screen while connected** (a switch in the panel, `POST /api/host-blank`, stored as `blankHostScreen` in `settings.json`, off by default): while at least one viewer is connected, a borderless window at the shielding level (above the menu bar, Dock and notifications, on every Space, letting clicks through) covers each physical display with black or a picture uploaded from the panel (`POST /api/host-blank/picture`, shrunk on the phone and kept as `blank-cover.jpg` next to `settings.json`). The cover windows are left out of every capture stream through the ScreenCaptureKit filter (`CaptureExclusions`), so a display that is being streamed is covered too and the stream shows what is underneath; a new cover on a display that is being streamed stays transparent until the streams skip it, so it never flashes in the stream; covers on screens nobody is streaming (an external monitor) go dark at once, and if a stream doesn't confirm within 3 seconds the streamed displays fall back to black gamma, so a stuck stream can't leave any screen uncovered. If a stream can't take the new filter, streamed displays get an all-black gamma table instead (applied after capture, so the stream is unchanged). The built-in panel's brightness goes to zero (its backlight turns off on recent MacBooks), or to 15% when a picture is set so the picture stays visible, and the built-in keyboard's backlight goes to zero with automatic keyboard brightness paused. Displays are not put to sleep, since a sleeping display stops being captured, and the virtual display is left alone. The host re-checks every two seconds and on display changes. Everything is put back 5 seconds after the last viewer leaves, when the switch is turned off and on quit; if TailRemote crashes, the windows go and macOS restores gamma by itself, and the old brightness and keyboard levels are kept in `settings.json` (`blankHostRestore`) and put back on the next launch. It hides the screen but does not lock the Mac; the pointer and the lock screen still draw above the cover. Brightness and the keyboard light use the private DisplayServices and CoreBrightness frameworks, looked up at run time, and do nothing where they are missing.

**When you're away** (`PlatformAway.swift`): three switches in the main window, in the menu of the menu bar icon and in the viewer's app manager Settings (`POST /api/away` `{stayAwake?, lockAfter?, mute?}`; their state is `away` in `GET /api/windows`), all off by default and kept in `settings.json`.

- **Stay awake while plugged in** (`stayAwakeOnPower`): a `PreventUserIdleSystemSleep` assertion, held only on the power adapter (macOS tells when that changes). The display still turns off, and closing the lid or choosing Sleep still puts the Mac to sleep. `pmset -g assertions` shows it as "TailRemote stays reachable while plugged in".
- **Lock when remote use ends** (`lockAfterRemote`): once the last viewer is gone the Mac locks, whichever side ended it. At once after Disconnect, after taking the Mac back from its own keyboard and when the time for a backgrounded phone is over; 15 seconds after the page was closed; about a minute after a connection was lost (15 seconds as for the windows, and 45 more). A viewer that comes back calls it off, and quitting TailRemote doesn't lock. `lockAfterRemoteDue` is set during a session, so a crash doesn't skip the lock. It uses `SACLockScreenImmediate` from the private login framework, looked up at run time, and presses ⌃⌘Q if that is missing or did nothing. While no approved device can unlock the Mac, the window and the viewer say so.
- **Mute this Mac during remote use** (`muteWhileRemote`): the outputs in use (sound and alerts) are muted while a viewer is connected, by their mute switch or, without one, by their volume. They come back at once after Disconnect and 5 seconds after a lost connection. An output that was already silent, or that someone turns on meanwhile, is left alone; another output that takes over during the session is muted as well. What has to be turned back on is in `muteWhileRemoteRestore`, for a crash and for headphones that were unplugged in between. Outputs with neither a mute switch nor a volume (some screens) can't be muted, and the switch says so.

Tests: `PlatformAwayTests.swift` (with made-up power, sound and Lock Screen), `tests/e2e/computer-more.test.mjs`.

**Brightness while covered** (`PanelBrightness`): a viewer connecting often wakes the Mac's screen, and macOS brings the brightness back only after the cover has started, so the first reading can be 0. The built-in screen is therefore dimmed only once its brightness has held still for a second (the black cover is up meanwhile), and never without a level to put back. When the cover ends, the brightness is set, looked at again over the next seconds, and set again if macOS dropped the change (displays being rearranged, screen asleep, lid closed; then it is done when the screen wakes). `blankHostRestore` in `settings.json` stays until the screen is seen lit. **Disconnect** pressed while the viewer is reconnecting names the last session, so the Mac doesn't wait out the hold for a page that is gone.

**Never trapping the Mac:** the cover, the dimmed panel and the main display switch all last while a session is open, so a session that went away unnoticed kept them. A viewer can vanish without a goodbye when its network goes (the Mac leaves a phone's hotspot, the phone closes the app), and the transport may then report not connected without its disconnect callback. The liveness check now closes a session that was connected and reports not connected for 7.5 seconds, and one that never sent RTCP reports and has been silent for 45 seconds, besides the existing 7.5 seconds of silence after RTCP was seen. Everything is then put back as usual (cover 5 s, main display 15 s after the last viewer). At the Mac itself, Control-Option-Command-Escape turns the cover off and gives the main display back at once, until the next viewer connects. Quitting or force quitting TailRemote also removes the virtual display, so the Mac's own screen becomes main again, and the next launch restores brightness and the keyboard light. The system password dialog check asks the window server first and only looks into SecurityAgent through Accessibility while it shows a window, so the viewer's polling can't keep the app busy.

**Text size and fixed screen size (phones and tablets):** the app manager's Settings tab has **Text size** (Large, Medium, Small) and **Keep the screen size while connected** (on by default), kept in the viewer (`tailremote.fitPrefs` in local storage). Medium and Small make the virtual display 1.2 and 1.45 times wider than the plain fit, so everything on it is drawn smaller. With the size kept, the viewer fits the virtual display once and then leaves it alone until the orientation or the text size changes (toolbars, the keyboard and coming back from another app no longer refit it), and it sends `lock: true` with `POST /api/windows/autofit`. The host still uses the wider modes below for an app that won't get as narrow as the display (for example Claude): that app's window gets a mode just wide enough while it is in front, and the display goes back to the base size when another app comes forward, as Snug does. The viewer ignores those host-side mode switches (it only refits on rotation or a text size change), so they don't fight each other.

**Opened again after a crash:** at launch TailRemote starts a small shell watcher outside the app (`AppRelaunch`). When the app's process ends without the "quit on purpose" mark that `applicationWillTerminate` writes (Quit, logout, restart), the watcher opens the app again two seconds later, which also puts back the cover, the brightness and the main display. At most three relaunches in ten minutes. Quitting from the menu bar is never undone; a force quit or a kill is treated as a crash.

**Wider modes:** when an app will not shrink to the virtual display (its minimum size is larger), the host switches the virtual display to a wider mode of the same shape (steps of 10 points, at most twice the base width), so the window still fits whole and the picture gets smaller instead of running off the edge. It goes back to the base width when that window is put back or another window is moved in. A size set directly (the phone refitting after rotation) clears it. While filled windows are on the virtual display, the host watches the front window every half second: when it changes to another filled window (from **Switch**, Command-Tab, the Dock or a click), the display goes back to that window's width and the window is filled again, so a window that fit the narrow screen never sits small inside a display widened for a wide app (Snug re-selects a window's width each time it shows it). The width belongs to the app: the display stays wide through its other windows and dialogs, and goes back about a second after another app comes to the front. Widths found this way are remembered while TailRemote runs.

**Dialogs, panels and mouse mode (`OverflowWatch`):** the same watcher also looks at the window list for something larger than the virtual display that isn't a normal window of the front app: that app's own dialogs and panels, and panels of other processes floating in the middle of the display, such as the system's Apps launcher (on macOS 27 a window 844 points wide at layer 23, drawn by the Siri process, so it is never the front app and has no window to fit). Once its size is the same on two looks (the launcher is drawn twice as tall while it opens), the display is made just wide enough. For a panel of another process it goes back a second after the panel closes, or after 8 seconds if the panel closed within 2.5 seconds of the change, because then the change itself most likely closed it and it needs to be opened again; for a dialog it goes back when its app leaves the front. Panels that cover a whole screen by design (Dock, Notification Center, screenshots) are left out. In mouse mode the viewer sends `widenOnly: true` with `POST /api/windows/autofit`: windows keep their size and place, and only one larger than the display is made to fit.

**Widen for this app:** some apps take the narrow size but cut off their own content, which can't be seen from outside. The button in the More menu (phones and tablets, virtual display only; `POST /api/windows/widen`) makes the display 1.25, 1.5 and 2 times as wide for the app in front, one step per tap, then normal again. The choice is kept per app (`WidenedApps` in the defaults) and used whenever that app is in front.

**Screen stays on (phones and tablets):** while a session is connected and the page is visible, the viewer holds a Screen Wake Lock (Chrome on Android, Safari 16.4 and later), so the phone doesn't lock and drop the connection while you only watch. It is asked for again when the page comes back to the front, and released when the session ends.

**Passkey unlock (opt-in):** off until the Mac password is saved, either on the Mac (**Unlock From Your Phone** in the main window, or the switch of that name in the menu bar icon's menu) or from the viewing device (phone, tablet or computer) while setting it up (sent once over the Tailscale HTTPS connection). Either way the password is checked against the account with OpenDirectory and kept in the login Keychain, plus a `unlockPasswordSaved` flag in `settings.json`; the host keeps a copy in memory, read while the Mac is unlocked (at launch and on every screen unlock), because an ad-hoc signed rebuild must be allowed again to read its Keychain item and nobody can answer that prompt at the Lock Screen; viewer polls never trigger the prompt. A device registers a passkey (WebAuthn, platform authenticator, user verification required, P-256) with the page's HTTPS name as relying party ID, so it doesn't work over the direct IP address or locally. That name is the Tailscale name, or, on the remote page (access without Tailscale), the host of the signaling server address set on the Mac (`RemoteSettings.passkeyParty`; never a name the phone sends). Each name has its own passkeys, so a phone that uses both sets up once on each. The remote page never asks for the Mac password and the host refuses one sent from it, because that page is handed out by a server outside the tailnet: save the password on the Mac, then set the phone up. Adding a device needs the Mac password in the same request when the password isn't saved yet or the Mac is locked; an unlocked Mac with the password saved needs none. A paired phone on the remote page needs none at the Lock Screen either: it can do nothing with its passkey before someone unlocks the Mac and clicks Allow, and refusing it left the Unlock button, which shows only while the Mac is locked, a dead end. Only public keys are kept, in `unlock-devices.json`. A newly registered device is kept as waiting (`approved: false`) and can't unlock until someone at the Mac allows it: the Mac shows a prompt (Deny is the default button; closing it keeps the device waiting and asks again after the next unlock), and the card in the main window lists every device with Allow (while waiting) and Remove. Devices saved before the allow list count as allowed. `GET /api/unlock` marks waiting devices with `pending`, `POST /api/unlock/options` refuses when only waiting devices exist, and the assertion check accepts allowed devices only. To unlock, the viewing device signs a one-time challenge (2 minutes, single use); the host checks origin, relying party hash, user-present and user-verified flags, signature and counter, allows 5 failures (signatures or passwords) per 5 minutes, checks that the Lock Screen is really up right before and while typing, then types the password and Return. The viewer checks the lock state every 3 seconds (every second for 12 seconds after an unlock) and shows a neutral Unlock button over the remote picture whenever the Mac is locked; after a successful unlock it hides at once and stays hidden for 5 seconds while the Mac opens the desktop: on a device that is set up it unlocks, otherwise it sets the device up (asking for the password). A Home Screen web app keeps its own storage apart from Safari but shares the passkey, so it can unlock with a passkey registered in Safari. The toolbar's Set up unlock button shows until the device is set up. `GET /api/unlock` also says whether this address can have passkeys (`available`; no buttons if not), whether the password may be typed there (`passwordHere`) and which run of the host answers (`epoch`, so challenges from before a restart are dropped). Routes: `GET /api/unlock`, `POST /api/unlock/register/options`, `/api/unlock/register`, `/api/unlock/options`, `/api/unlock`, `/api/unlock/remove`. Turning it off forgets the password and keeps the devices. Safari only shows the Face ID sheet when the call comes straight from a tap, so challenges are fetched ahead of time. A tap without a fresh one (the page was in the background, or the host restarted) fetches it then and goes on; only if the browser wants a new tap for that does the page say "Ready now. Tap once more.", and a refusal by the host is shown as it is.

The same button shows over macOS's own password dialogs while the Mac is unlocked (`PlatformAuthPrompt`): windows of SecurityAgent, the system process behind installing software, unlocking System Settings and Keychain access prompts. A dialog qualifies only with exactly one password field and, if it has a user name field, that field showing the logged-in account or full name; otherwise nothing is typed. The host brings the dialog forward and focuses its password field, checks before every key that the keyboard focus is still that SecurityAgent password field in the same window, then presses the default button through Accessibility. Terminal `sudo` and password fields in apps or web pages are never filled. On a Mac with Touch ID these dialogs first show a fingerprint view: the button shows there too, and after the passkey check the host presses the dialog's "Use Password…" button (matched by title, only in a SecurityAgent window without a password field) and fills the password view once it passes the same checks. Touch ID sheets that LocalAuthentication draws for apps and for `sudo` are not covered.

**Lid closed:** with a MacBook's lid closed and the Mac kept awake by another tool, the built-in panel is dark (turned off, or nominally on but asleep), and with no screen at all macOS adds a stand-in display that shows nothing. While `AppleClamshellState` is set, the host leaves the built-in panel and stand-in displays (no `IODisplayLocation`) out of `/api/displays` and reports `lidClosed: true` in `/api/status`; real monitors and TailRemote's virtual display stay. A viewer that then finds no display adds the virtual display by itself (once per page), which keeps working with the lid closed, like a dummy display plug. If the Mac locked when the lid closed, the login window shows on the virtual display.

**Own windows are off limits to window moves:** every accessibility helper that moves, reads or fills windows (`WindowAX`, run on a background queue) refuses TailRemote's own process, and the front-window watcher skips TailRemote when it is the front app. An accessibility call into our own process is served on the calling thread, so it would lay out or move our own windows off the main thread; AppKit then throws, the exception is swallowed, and the main thread later waits forever on the view hierarchy lock (seen as a hang after a virtual display change). Debug builds assert this. The hub window measures its height on the next run-loop turn, so a render during a layout pass doesn't call `layoutSubtreeIfNeeded` inside it.

**Keeping windows fitted:** a window is placed the way Snug's mover does it: size, move, size again, read back, repeated up to 10 times 0.25 s apart until the frame matches, stopping early when the window is in place and its size stopped changing (the app's minimum size). A window that doesn't land on the display (some apps ignore a jump to a far display) is put on the main display first and moved again. After a mode change the host waits until AppKit reports the new size before measuring the usable area, instead of a fixed delay. The half-second watcher also refits the front filled window when the virtual display's usable area changed since it was fitted (the phone refit after a rotation or toolbar change, a wider mode being dropped), and up to two more times when, right after a fit, the window didn't take the size or runs off the display. In touch mode the viewer also asks the host to fill the front window on the virtual display even when it was never moved with the app manager (`POST /api/windows/autofit`), so a window left wider than the screen, for example after switching from mouse mode, is taken over and fitted; Put back returns it to where it was. Some apps (Electron ones such as the Claude app) take the smaller size and grow back past the display a moment later; the watcher sees the window running off the display, remembers that size for the app (by bundle ID, for this run) and refits with a wider mode, and next time that app's window is fitted the display is widened first, so it is placed once at a size it keeps. The phone skips mode changes where only the height moves by 4% or less, which phone browsers do as their toolbars slide.

**Home Screen app on iOS:** after switching back from another app, WebKit sometimes keeps a Home Screen web app's viewport shorter than the screen (by about the status bar's height), so the whole picture gets smaller ([WebKit bug 313800](https://bugs.webkit.org/show_bug.cgi?id=313800)). `web/pwa-viewport.js` remembers the tallest height seen per width (and, for a page as wide as the screen, expects the screen's height, since the page is drawn edge to edge); when the page comes back, rotates or shrinks with no keyboard open and is short of that, it hides and shows `#viewer` once to make WebKit measure the viewport again, then refits the virtual display. On Android (an installed app) only the tallest height seen counts, since the system bars are outside the page. It checks again 150 ms, 0.7 s and 1.5 s after the page shows, and sends a resize afterwards so the picture and the key bar measure again. For 1.8 s after the page comes back the viewer doesn't refit the virtual display, so a passing size doesn't shrink the Mac's display, and a key bar left from a keyboard iOS closed while the page was away is dropped. Where WebKit doesn't recover this way, rotating the device and back does.

**Direct Network link that survives a new IP:** the share card's address list starts with the Mac's Bonjour name (`SCDynamicStoreCopyLocalHostName` plus `.local`, label "Bonjour · name.local"), chosen by default, before each interface's IP. A link, QR code or Home Screen icon made with it keeps working when the Mac joins another network; the phone looks the name up by multicast DNS on the same network. The host picks the address for WebRTC from the phone's subnet when the Host header is a name. Phones that can't resolve `.local` names can still use an IP address from the list.

**Long press in touch mode:** a long press without moving selects the word under the finger (a double click: the Mac counts quick clicks at one spot), as on a phone; a long press and drag still selects a range; a two-finger tap is the right click that long press used to be.

**Temporary mouse (phones and tablets):** in touch or direct mode, drag a finger out of the keyboard button at the bottom to use the mouse for a moment: the finger keeps moving the pointer, the mouse buttons and wheel show, and gestures on the picture work as in mouse mode. The button shows a mouse while this lasts; tap it to go back. A tap that doesn't drag still opens the keyboard. Only input sees mouse mode (`mode()` in `installInput`); the saved mode stays, so the display isn't refitted and autofit keeps running.

**App manager entry and layout:** an Apps button sits left of the keyboard button at the bottom (left of the mouse buttons in mouse mode), and the toolbar's Apps button comes first. **Running** lists apps with windows, one card each; apps with no window are one line ("N more running in the background") that opens a compact grid, and a search shows them right away. **Put all windows back** ends the list. The switches (new windows follow, main display, cover the Mac's screen and its picture) moved to a **Settings** tab, so they no longer cover the list, in groups by what they act on, and each has an ⓘ that opens its explanation under it (a phone shows no tooltips); on a phone the panel takes the height under the toolbar. Window actions (Switch, Move here, Put back, Open) are icon buttons, 44 points wide, with their name as the accessible label and tooltip, and shown on a long press; tabs, Put all windows back and the cover picture buttons keep a short name next to the icon. With the toolbar hidden it also takes the top of the screen, and moves down to make room (animated) when the toolbar is shown; tapping the bar that shows the toolbar keeps the panel open. It closes with the × in its top-right corner, the Close button at its bottom, the Apps button at the bottom of the screen, a tap outside it or Escape.

**Send files from the toolbar:** a Send files button in the toolbar opens the device's file picker; the picked files go to the Mac's Downloads folder through the same transfer queue as a drop on Downloads (progress and errors in the transfer toast). On mobile data (where the browser tells) it asks first from 20 MB on.

**Send files from the Mac:** **Send Files to …** in the menu bar menu, or files dropped on the menu bar icon, go to the connected viewer (`PlatformSentFiles.swift`, `HostControllerFiles.swift`). They are offers: the viewer shows them in its transfer list with a Save button (`web/transfer-incoming.js`), because a browser may not put a file on a device by itself, and the menu shows "waiting for Save", the progress and Cancel Sending. The Mac says `files-offer` on the data channel; the viewer reads `GET /api/files/offers` then and whenever it connects, and answers with `POST {id, state: "saved" | "declined"}`. An offer is only for the viewer it was made to, stays 24 hours, and is gone when TailRemote quits. Up to 50 files at once; no folders. On an iPhone or iPad the file goes to the share sheet, which needs a second tap.

**Files over P2P** (direct or relayed; `web/transfer-pieces.js`, `PlatformFilePieces.swift`): every request there is one message held in memory, and the link can drop, so files go in pieces of 16 to 512 KB, up to 8 at once. To the Mac: `POST /api/files/begin?id=` (answers how much is there already), `part?id=&offset=`, `finish?id=`, `cancel?id=`; the pieces wait in a private folder in the temporary directory, up to an hour, and the whole file is moved to its place at the end. From the Mac: `GET /api/files/part?token=&offset=&length=`, up to 500 MB per file, as the page holds it until it is saved; a file that changed meanwhile is refused. After a lost connection the page around the viewer loads it anew; what is needed to go on is kept over there (`keptTransfers`), so nothing starts over. A page that was closed or reloaded by the user has lost it. The picture and the input use the same line and go first: a piece may take only a little longer than on an empty line, else fewer go at once (`createPace`). Over Tailscale and the local network files go as before (`/api/files/upload`, `/api/files/download`). Tests: `tests/transfer-pace.test.mjs`, `tests/e2e/files.test.mjs`, `PlatformFilePiecesTests.swift`, and the menu in `--ui-snapshot`.

**Pointer speed in mouse mode:** a slow finger moves the pointer exactly as far as it goes; from 0.35 CSS pixels per millisecond the pointer goes farther, up to 4.5 times at 1.3 (`mouseGain`). The speed is smoothed over the last few moves and falls faster than it rises (`smoothSpeed`), so slowing down near the target brings the fine movement back at once. On a phone's height that is two quick swipes or three ordinary ones from the bottom to the top (it was five to seven with the old limit of 1.6), and the same 1 to 1 as before for slow ones; `tests/input-touch.test.mjs` counts them. libinput's default works the same way: 1 to 1 at normal speed, then rising to at most 3.5.

**Magnifier in mouse mode:** on touch screens, while the pointer moves, a round window shows what is under its tip, enlarged 2 to 5 times with the tip in the middle (`web/mouse-lens.js`). It is drawn from the picture on the page. It has one fixed place, so the eye always knows where to look: in the middle of a black border around the picture where there is room, otherwise the top right corner (`placeLens`). Following the pointer it covered the menu the pointer was in, and picking the best corner all the time it flew about while one was reading it. Now it steps aside to the top left only when the pointer runs into it, or when a click opens something under it (`menuArea`); it doesn't go back while it shows, and is in its place again the next time it appears. It stays while a button is held and goes 1.6 seconds after the last move. Not shown when the picture is already zoomed in to 1.8 CSS pixels per Mac point. On by default; **Magnifier in mouse mode** in the app manager's Settings turns it off for that browser (`tailremote.mouseLens` in local storage).

**Shortcuts (bottom bar):** any number of buttons (up to 12) for Mac keys of your choice, one key or a combination (`web/shortcuts.js`, kept in localStorage `tailremote.shortcuts`). They are set at the top of the app manager's Settings (`web/shortcut-settings.js`; More menu, **Shortcuts**, goes straight there): add one of the common ones or your own (any of fn ⌃ ⌥ ⇧ ⌘ plus one key), tap a row to change it, move it forward, remove it. The default is Mission Control (⌃↑, the same keys as the three-finger swipe up). The single **Key mapping** button of earlier versions becomes the first shortcut, keeping its place if it was dragged onto the screen.

A shortcut lasts exactly as long as the finger (`web/hold-key.js`, `chordPress` in `web/input.js`): keys go down in order on finger down and up in reverse on finger up, cancel, page hide or app switch, and the Mac releases held keys when the session drops. Held, a key repeats as on a keyboard, except modifiers and F keys (push-to-talk) and the Mac's own screens. ⌘C, ⌘X and ⌘V go through the same clipboard exchange as in the special-key row. With **Switch apps** (⌘⇥) a tap goes to the last app; held, the Mac's app switcher stays open, sliding left or right picks an app and letting go switches to it.

The buttons sit after keyboard and Apps, in the room between the bar's two ends; when they don't fit, their row scrolls sideways and fades at the edge where more wait. In a row that scrolls a finger has 90 ms to show what it does: moving first scrolls and presses nothing, staying presses, lifting is a tap. While keys are down the row doesn't scroll.  fn is posted as a modifier change with the fn flag at the HID event tap, which voice input apps that watch fn by an event tap receive; macOS's own Dictation may only react to the physical key, so for it choose a key it can use as its shortcut (Keyboard settings, Dictation, Shortcut, Customize). Use it with the remote microphone on.

**Arrange buttons (bottom bar):** in the More menu (`web/dock-layout.js`). Drag a button sideways to change the order; a gap shows where it lands. Keyboard, Apps and the shortcuts can stand in any order; the two ends of the bar (input mode and display, More and hide) stay where they are. Drag a button up to put it on the picture, and back down to return it. When the row is full, a quick sideways swipe scrolls it and a finger that rests 160 ms picks the button up; holding it at the row's edge scrolls on. The order is kept in `tailremote.dockLayout` (`order`), and the shortcut list in Settings follows it.

**More on a computer:** the toolbar's **More** (`web/more-menu.js`, macOS hosts) holds Apps, Microphone and the shortcuts, with **Edit shortcuts…** going to their list in the app manager's Settings. A shortcut lasts as long as the mouse button is down, as under a finger (held, **Switch apps** stays open and moving sideways picks an app); afterwards the menu closes and the picture has the keyboard again. The first list has the keys that the viewing computer acts on itself, so they never reach the Mac when typed: ⌃↑, ⌘⇥, ⌃←, ⌃→ and ⌘Space (`readShortcuts({ touch: false })`). In the app manager a window keeps its size and place on a computer: one on the display being viewed only comes to the front (`/api/windows/focus`), one from elsewhere is moved with `fill: false`, and the host leaves a window alone that is on the display already. Settings leaves out what only a phone or tablet has: text size, fixed screen size, magnifier and keeping the layout in the background. Test: `tests/e2e/computer-more.test.mjs`.

**Arrange buttons (on a computer):** at the end of **More** (`web/toolbar-layout.js`, macOS hosts). The menu stays open; buttons are dragged within the toolbar, between it and the menu, or onto the picture, where they stay when the toolbar hides. A click moves one between toolbar and menu, and the left and right arrow keys move the focused one along the toolbar. Escape puts a dragged button back, then ends arranging, as Done and a click on the picture do. Stream, Sound, Send files, Mini window, Apps, Microphone and every shortcut can be moved; the ends (pin and displays, More, Disconnect, Full screen) stay. On the picture a button is only its icon or keys. Its place is kept as a part of the way from edge to edge (`screenPlace`), so one at an edge or in a corner is there in a window of any size; near an edge, or nearly in line with another one, it is drawn there. They are hidden while the connection screen shows. A shortcut in the toolbar shows its icon, or its keys when it has none, with its name as the tooltip, and works as in the menu. When the window is too narrow the words go first (`tight`), then the last buttons move into More until there is room again. The order is kept in `tailremote.toolbarLayout` (`bar`, `menu`, `screen`) in local storage, so per browser and per address of the Mac; a button that was never moved is where it starts, and the shortcut list in Settings follows the order. Tests: `tests/toolbar-layout.test.mjs`, `tests/e2e/computer-more.test.mjs`.

**Why a connection ended:** the Mac logs it, at a level that is kept: `/usr/bin/log show --last 1d --predicate 'subsystem == "io.github.jaychen92825.tailremote.touch" AND category == "NativeP2P"' --style compact`. `control session` is the remote page's connection: connected and over which path, ended after how long and why (closed by the phone, nothing heard for so many seconds, removed, access stopped). `the phone says` is a note from the page two seconds after connecting: the path as the browser sees it, for the relay also how the device reaches it (udp, tcp or tls), the round trip, and after a change of connection how long it had been silent. The note comes with a ping (`0x20`) and is cut to 160 plain characters. `picture session` is the viewer's own connection.

**Paused picture:** while nobody looks at the picture the Mac captures and encodes nothing, and the connection, sound, microphone, clipboard and files go on (`web/picture-sleep.js`; `asleep` in `MediaEngine.swift`). It pauses 15 seconds after the page went to the background, and after 10 minutes without input in front (**Idle pause** in the stream panel: off, 5, 10 or 30 minutes; kept in `tailremote.sleepAfter`). It doesn't while the mini window is open, nor for want of input while the Mac plays sound: the last minute has to be silent. The viewer sends text on the `input` data channel: `video-sleep`, `video-sleep:<seconds>` (the Mac counts, because a phone freezes a page in the background) and `video-wake`. The host announces that it knows them with `pictureSleep` in `/api/status`; others aren't asked. The last picture stays on show, darkened, with a note and its time. A mouse move, click, tap or key wakes it and isn't passed on to the Mac, and nothing else is until a new picture has been decoded. `TailRemote status` says "picture paused" for such a session. Tests: `tests/picture-sleep.test.mjs`, `tests/e2e/picture-sleep.test.mjs`.

**Remote microphone:** the Microphone item in the More menu sends this device's microphone to the Mac, where apps can choose "TailRemote Microphone" as their microphone. The browser allows the microphone only on a secure page, so it works over the Tailscale address (https), not a Direct Network IP address. The page records with echo cancellation and noise suppression, converts to 24 kHz mono 16-bit in an AudioWorklet (`web/mic-worklet.js`) and sends 10 ms blocks over the unordered `mouse` data channel (`[0x40, seq lo, seq hi, samples]`, `[0x41]` to stop; blocks are dropped rather than queued when the link is slow). On the Mac, `PlatformRemoteMic` plays them into TailRemote's own Core Audio plug-in. On the phone the microphone goes idle → starting → active → idle, and each start carries a token: stopping (or a second tap) while it is still starting cancels the start, and whatever it already opened is released. It belongs to the session it was turned on in: it sends to that session only and turns itself off as soon as that session ends or a reconnect replaces it, so it never carries over to a new session.

The plug-in (`macos/MicDriver/TailRemoteMic.cpp`, built by `build.sh` with [libASPL](https://github.com/gavv/libASPL), MIT, vendored unchanged in `macos/ThirdParty/libASPL`) is bundled at `Contents/PlugIns/TailRemoteMic.driver`. It publishes two devices that share one buffer: "TailRemote Microphone" (input, visible) and "TailRemote Microphone Feed" (output, hidden, found by its UID `TailRemoteMic_Feed`); neither can become a default device. macOS loads plug-ins only from `/Library/Audio/Plug-Ins/HAL`, so the first time the microphone is turned on the page asks, then `PlatformMicDriver` copies the bundle there through the Mac's password dialog, removes the download mark, and restarts the sound service (the Mac's sound stops for a second or two). It is signed like the app (ad hoc is enough for coreaudiod); no Developer ID or notarization is needed. Settings in the app manager shows its state and has Install / Remove. While the remote microphone is on, TailRemote Microphone is also made the Mac's default input (a Settings switch, on by default, kept in the user defaults as `remoteMicAutoDefault`); the input that was the default before is kept in the user defaults and put back when the microphone stops (the viewer turns it off, the session ends, 3 seconds without sound, uninstall, quit) or on the next launch after a crash, if TailRemote Microphone is still the default then. Apps that picked a microphone themselves keep their choice. Plug-in version 2 lets the input device be a default device (never a default output or system-sound device). Routes: `GET /api/mic` `{bundled, installed, ready, needsUpdate, autoDefault}`, `POST /api/mic/install`, `POST /api/mic/uninstall`, `POST /api/mic/auto-default` `{enabled}`. To remove it by hand: `sudo rm -rf /Library/Audio/Plug-Ins/HAL/TailRemoteMic.driver && sudo killall coreaudiod`. TailRemote's own sound capture excludes its process, so the microphone does not echo back to the phone.

**Toolbar on phones and tablets:** Sound, Special keys and Set up unlock move into a **More** menu at the end of the toolbar. The special-key row gains ⌘⇥ (Alt⇥ on Windows and Linux): one tap goes back to the last app, and with ⌘ latched, Tab steps through the apps.

**Text size:** on a phone, windows of Ghostty, Terminal, iTerm2, VS Code, Cursor and Zed get two Command-plus steps when moved, undone on **Put back**. Other apps are left alone, because Command-plus can mean something else there, and browsers lay pages out for a narrow screen by themselves (the same list and default as Snug).

The sizing rules and the app manager follow the approach of [Snug](https://github.com/zephyr4123/snug) (MIT License); no Snug code is copied. Only windows in the current Space are listed.

Manual test: connect from a phone in touchscreen mode to the virtual display, open **Apps**, move a window from the Mac's own display, check it fills the phone, tap **Put back**, then open an app from **All** and check its window lands on the phone.
