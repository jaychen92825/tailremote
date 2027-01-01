export const I18N_VERSION = 'baef33a24b12';

export const SUPPORTED_LOCALES = [
  'en',
  'zh-Hans',
  'zh-Hant',
  'ja',
  'ko',
  'de',
  'fr',
  'es',
  'pt',
];

const SUPPORTED_SET = new Set(SUPPORTED_LOCALES);
const DEFAULT_CDN_BASE = 'https://dl.tailremote.com/i18n';
const DEFAULT_FETCH_TIMEOUT_MS = 4000;
const STORAGE_PREFIX = 'tailremote.i18n.';

const EN_DICT = {
  "stage.aria": "Remote desktop",
  "hud.connecting": "Connecting…",
  "conn.stalled": "Connection stalled. Clicks are paused.",
  "hud.waiting": "Waiting…",
  "hud.loss": "{pct}% loss",
  "net.slowHint": "Slow connection",
  "net.slowHintCheckRelay": "Slow connection · Check relay in Stream",
  "net.switchedH264": "Switched to H.264 for smoother playback.",
  "toast.dismiss": "Dismiss",
  "drop.downloads.title": "Downloads",
  "drop.desktop.title": "Desktop",
  "drop.clipboard.title": "Clipboard",
  "drop.default": "Default",
  "drop.copyToDesktop": "Copy to Desktop",
  "drop.copyToFolder": "Copy to {name}",
  "drop.copyToDownloads": "Copy to Downloads",
  "drop.pasteInto": "Drop to paste into {name}",
  "mouse.controls": "Mouse controls",
  "mouse.left.aria": "Left click or hold to drag",
  "mouse.mid.aria": "Middle click or hold to drag",
  "mouse.right.aria": "Right click or hold to drag",
  "keys.special": "Special keys",
  "keys.hide": "Hide keyboard",
  "conn.connecting": "Connecting to your desktop…",
  "conn.connectingTo": "Connecting to {name}…",
  "conn.authPrompt": "Enter access code to connect",
  "conn.denied": "The host denied access.",
  "conn.authPlaceholder": "Access code",
  "conn.connect": "Connect",
  "conn.badToken": "Incorrect passcode.",
  "conn.switchDirection": "Disconnect and switch",
  "conn.disconnected": "Disconnected. The Mac has its screen back.",
  "conn.localTakeover": "Someone at the Mac took it back, so this session ended.",
  "conn.cancel": "Cancel",
  "conn.reconnect": "Reconnect",
  "conn.failed": "Couldn’t connect to the remote desktop.",
  "ai.copy": "Copy for AI",
  "ai.copied": "Copied · Paste to AI",
  "conn.enableDataSaver": "Enable Data Saver",
  "conn.tryH264": "Switch to H.264",
  "conn.diagIce": "Connecting to host…",
  "conn.diagNoVideo": "Connected · waiting for video…",
  "conn.diagDecode": "Connected · starting video…",
  "conn.resumeTitle": "Video paused by browser",
  "conn.resumeSub": "Tap anywhere to resume.",
  "conn.resumeButton": "Resume video",
  "conn.addVirtual": "Add virtual display",
  "conn.sameDevice": "This is your own desktop. Choose another desktop from the TailRemote menu.",
  "conn.displayGone": "This display is no longer connected.",
  "conn.needScreenPerm": "Enable Screen Recording on the host to view its desktop.",
  "conn.noDisplay": "No display connected on this device.",
  "conn.desktopUnavailable": "Sign in to your Linux desktop to start streaming.",
  "conn.desktopRoot": "Sign in to your Linux desktop and run TailRemote as your regular user instead of root.",
  "conn.activeOtherTab": "This display is active in another tab.",
  "conn.noWebRTC": "This browser cannot show the remote desktop. Try another browser.",
  "conn.directionSwitched": "Control switched to the other desktop.",
  "conn.lost": "Connection lost.",
  "conn.disconnecting": "Disconnecting…",
  "conn.disconnectedUntold": "Disconnected. The Mac couldn’t be told, so its screen comes back by itself in a few minutes.",
  "conn.replaced": "Opened on another device or in another browser. Reconnecting here disconnects that one.",
  "conn.displayGoneNow": "That screen is gone. Now showing {name}.",
  "mic.offReconnect": "The connection was interrupted, so the microphone is off. Turn it on again if you need it.",
  "transfer.toPlace": "To {name}",
  "transfer.fromMac": "From {name}",
  "transfer.save": "Save",
  "transfer.tryAgain": "Try again",
  "transfer.readyToSave": "{size} received. Tap Save.",
  "transfer.downloadStarted": "Download started",
  "transfer.savedHere": "Saved to this device",
  "transfer.tooBigHere": "Over 500 MB: too big for this connection. Use Tailscale or the same network.",
  "transfer.withdrawn": "Taken back on the Mac",
  "transfer.linkLost": "The connection was gone for too long. Send it again.",
  "transfer.cantRead": "The file can no longer be read on this device.",
  "transfer.cellular": "You're on mobile data. Send {size}?",
  "transfer.send": "Send",
  "unlock.title": "Unlock your desktop",
  "unlock.password": "Password",
  "unlock.submit": "Unlock",
  "unlock.incorrect": "Incorrect password. Try again.",
  "unlock.limited": "Too many attempts. Try again in a minute.",
  "unlock.failed": "Could not unlock. Try again.",
  "unlock.unavailable": "Unlock this desktop on the host.",
  "conn.sessionLocked": "The host is locked. Unlock it on the host, then reconnect.",
  "conn.reverseControl": "{name} is controlling this device. Switching will disconnect its remote desktop sessions with this device.",
  "conn.kept": "Existing connection kept.",
  "toolbar.aria": "Desktop controls",
  "toolbar.pin": "Pin toolbar",
  "dock.bar": "Buttons",
  "apps.quit": "Quit {name}",
  "apps.quitConfirm": "Press × again to quit {name}.",
  "apps.clipboardSync": "Sync the clipboard with the Mac",
  "apps.clipboardSyncHint": "What you copy on the Mac comes to this device, and what you paste on the Mac comes from this device's clipboard.",
  "apps.quitting": "Quitting {name}…",
  "apps.quitDone": "{name} has quit.",
  "apps.quitWaiting": "{name} hasn't quit yet. It may be asking something on the Mac, like whether to save.",
  "apps.quitRefused": "{name} didn't take the request to quit.",
  "apps.quitPending": "Waiting on the Mac",
  "pip.playing": "The Mac is showing in the mini window.",
  "pip.back": "Back to full screen",
  "loginWindow.note": "This Mac is at its login window. Type the password to log in: the connection drops for a moment, then comes back by itself.",
  "loginWindow.refused": "Available once you’re logged in to the Mac.",
  "disk.button": "Unlock another Mac's disk",
  "disk.waiting": "{name} is waiting for its disk password",
  "disk.enter": "Enter it",
  "disk.later": "Not now",
  "disk.title": "Unlock the disk of {name}",
  "disk.text": "Enter the login password of “{user}” on that Mac. {helper} passes it on over the network at home. It isn't saved.",
  "disk.password": "Password of that Mac",
  "disk.action": "Unlock",
  "disk.looking": "Looking for {name}…",
  "disk.sending": "Unlocking…",
  "disk.opening": "Password sent. {name} is opening its disk…",
  "disk.done": "Unlocked. {name} is starting; you can connect to it in about a minute.",
  "disk.doneNoLogin": "Unlocked. {name} is now at its login window. “Connect at the login window” is off there, so someone has to log in at that Mac before you can connect.",
  "disk.unsure": "The password was sent, but {name} hasn't answered since. Try to connect to it in a minute.",
  "disk.wrong": "That password is wrong. Try again.",
  "disk.failed": "It is still locked. Check the password and try again.",
  "disk.running": "{name} is already past its disk password.",
  "disk.missing": "{helper} can't find {name} on its network. It may be off, asleep or somewhere else.",
  "disk.unrecognized": "Something answers at the address of {name}, but it isn't that Mac. No password was sent.",
  "disk.again": "Look again",
  "disk.close": "Close",
  "full.refused": "This browser doesn't let a page go full screen. Chrome and Safari do.",
  "panel.fillWindow": "Fill window",
  "panel.removeSure": "Tap again to remove",
  "link.lan": "Local network",
  "link.tailscale": "Tailscale",
  "link.tailscaleRelay": "Tailscale relay",
  "link.direct": "Direct (P2P)",
  "link.relay": "Relay",
  "link.lost": "Not connected",
  "link.ms": "{n} ms",
  "toolbar.switchMac": "Switch Mac",
  "toolbar.switchMacTitle": "Go on with another of your Macs",
  "conn.disconnectedOthers": "Disconnected. Another device is still connected to the Mac.",
  "control.someone": "Another device",
  "control.watching": "{name} is operating. You're watching.",
  "control.ask": "Ask for control",
  "control.asked": "Asked. Waiting for an answer.",
  "control.seconds": "{n} s",
  "control.cancel": "Cancel",
  "control.free": "Nobody is operating the Mac.",
  "control.take": "Operate",
  "control.wanted": "{name} wants to operate. Without an answer it's handed over.",
  "control.yes": "Hand over",
  "control.no": "Decline",
  "control.give": "Hand over control",
  "control.giveTo": "Hand control to {name}",
  "control.giveTitle": "Let another connected device operate the Mac",
  "control.choose": "Hand over to which device?",
  "control.yours": "You're operating the Mac now.",
  "control.joined": "{name} is watching now.",
  "control.declined": "The other device declined.",
  "control.busy": "Another device has asked already. Try again in a moment.",
  "control.refused": "Another device is operating the Mac. Ask for control first.",
  "control.tooMany": "Three devices are using this Mac already. Disconnect one of them, then reconnect.",
  "control.dropped": "Another device connected. Three at a time is the most, and nobody was looking at this one.",
  "sleep.title": "Picture paused, still connected",
  "sleep.hint": "Move the mouse or press any key to go on.",
  "sleep.hintTouch": "Tap the screen to go on.",
  "sleep.since": "This is how it looked at {time}.",
  "sleep.waking": "Getting the picture back…",
  "sleep.after": "Idle pause",
  "sleep.minutes": "{n} min",
  "sleep.afterDesc": "Stops sending the picture after this long without input. The connection and sound stay on. In a background tab it always pauses after 15 seconds.",
  "kb.viewMode": "How the picture makes room for the keyboard",
  "kb.viewShrink": "Shrink",
  "kb.viewPush": "Push up",
  "dock.holdForName": "Press and hold a button in the bar to see what it does.",
  "gesture.title": "Gestures",
  "gesture.ok": "Got it",
  "gesture.help": "Gestures",
  "gesture.helpTitle": "What the fingers do on the picture",
  "gesture.tap": "Tap",
  "gesture.tap.does": "Click",
  "gesture.swipe": "Slide one finger",
  "gesture.swipe.does": "Scroll",
  "gesture.hold": "Press and hold",
  "gesture.hold.does": "Select the word",
  "gesture.holdDrag": "Hold, then drag",
  "gesture.holdDrag.does": "Drag, or select text",
  "gesture.twoTap": "Tap with two fingers",
  "gesture.twoTap.does": "Right-click where you last tapped",
  "gesture.pinchMac": "Pinch",
  "gesture.pinchMac.does": "Zoom in the Mac app",
  "gesture.three": "Three fingers",
  "gesture.three.does": "Left or right: switch desktop. Up: all windows",
  "gesture.move": "Slide one finger",
  "gesture.move.does": "Move the pointer",
  "gesture.tapCursor": "Tap",
  "gesture.tapCursor.does": "Click at the pointer",
  "gesture.twoTapCursor": "Tap with two fingers",
  "gesture.twoTapCursor.does": "Right-click at the pointer",
  "gesture.twoTapHere": "Tap with two fingers",
  "gesture.twoTapHere.does": "Right-click there",
  "gesture.twoSwipe": "Slide two fingers",
  "gesture.twoSwipe.does": "Scroll",
  "gesture.pinch": "Pinch",
  "gesture.pinch.does": "Zoom the picture",
  "gesture.pan": "Slide one finger",
  "gesture.pan.does": "Move the picture",
  "dock.done": "Done",
  "dock.arrange": "Arrange buttons",
  "dock.arrangeTitle": "Put the buttons in another order, or keep them on the screen",
  "dock.collapse": "Hide the button bar",
  "dock.open": "Show the button bar",
  "dock.arrangeHint": "Drag a button sideways to move it, or onto the screen to keep it there. Drag it back into the bar any time. Tap Done when you're finished.",
  "toolbar.group.view": "Picture and sound",
  "toolbar.group.input": "Input",
  "toolbar.group.mac": "Mac",
  "toolbar.pinTitle": "Pin toolbar (keep visible)",
  "toolbar.unpinTitle": "Unpin toolbar (auto-hide)",
  "toolbar.display": "Display",
  "toolbar.displayTitle": "Display & resolution",
  "toolbar.stream": "Stream",
  "toolbar.streamTitle": "Stream & connection",
  "toolbar.sound": "Sound",
  "toolbar.mute": "Mute remote sound",
  "toolbar.unmute": "Unmute remote sound",
  "toolbar.mouse": "Mouse",
  "toolbar.mouseAria": "Toggle mouse buttons",
  "toolbar.touchMode": "Touch",
  "toolbar.directMode": "Direct",
  "toolbar.inputModeAria": "Input mode: {mode}. Tap to switch.",
  "apps.button": "Apps",
  "apps.title": "Apps",
  "apps.running": "Running",
  "apps.all": "All",
  "apps.search": "Search apps and windows",
  "apps.thisScreen": "On this screen",
  "apps.elsewhere": "On another screen",
  "apps.minimized": "Minimized",
  "apps.otherSpace": "In another desktop",
  "apps.follow": "New windows follow to this screen",
  "apps.followHint": "When an app on this screen opens another window, such as a picture or a link, that window comes here too. Turns off when you disconnect.",
  "apps.about": "About “{name}”",
  "apps.group.view": "Picture",
  "apps.group.mac": "Mac screen and windows",
  "apps.group.link": "Clipboard and background",
  "apps.group.away": "When you're away from the Mac",
  "apps.stayAwake": "Stay awake while plugged in",
  "apps.stayAwakeHint": "The Mac doesn't fall asleep by itself, so you can always connect. Its screen still turns off, and closing the lid still puts it to sleep.",
  "apps.stayAwakeBattery": "The Mac is on battery now, so this waits until it is plugged in.",
  "apps.lockAfter": "Lock when remote use ends",
  "apps.lockAfterHint": "The Mac locks at once when you disconnect, or a minute after the connection is lost.",
  "apps.lockAfterNoKey": "The Mac locks when you disconnect. No device is set up to unlock it yet, so you will type the Mac password each time.",
  "apps.muteMac": "Mute the Mac during remote use",
  "apps.muteMacHint": "Sound plays only on this device while you're connected. The Mac's own sound comes back afterwards.",
  "apps.muteMacCant": "The Mac's sound output in use now can't be muted.",
  "apps.blankHost": "Cover the Mac's screen while connected",
  "apps.blankHostHint": "The Mac's own screens show black or your picture, at the lowest brightness, while you're connected; the stream stays normal. It hides the screen but doesn't lock the Mac.",
  "apps.blankHostHintKeyboard": "The Mac's own screens show black or your picture, at the lowest brightness, and the keyboard light turns off while you're connected; the stream stays normal. It hides the screen but doesn't lock the Mac.",
  "apps.blankPicturePick": "Cover picture…",
  "apps.blankPictureChange": "Change picture…",
  "apps.blankPictureClear": "Plain black",
  "apps.autoMain": "Make this the main display while connected",
  "apps.autoMainHint": "The menu bar, Dock and the Mac's windows move here while you are connected, and go back to the Mac 15 seconds after you disconnect.",
  "apps.backgroundHold": "Keep the Mac's layout while this phone is in the background",
  "apps.backgroundHoldHint": "When this page goes to the background and the connection goes quiet, the Mac keeps the cover, main display, screen size and windows as they are for a while, so nothing is re-laid out when you come back. If you don't come back in time, everything is put back.",
  "apps.backgroundHoldFor": "Keep for",
  "apps.backgroundHoldMinutes": "{n} min",
  "apps.noWindows": "No open windows",
  "apps.untitled": "Untitled window",
  "apps.moveHere": "Move here",
  "apps.switch": "Switch",
  "apps.restore": "Put back",
  "apps.restoreAll": "Put all windows back",
  "apps.open": "Open",
  "apps.empty": "Nothing found",
  "apps.loading": "Loading…",
  "apps.notResponding": "Not responding",
  "apps.needsAccess": "Turn on Accessibility for TailRemote on the Mac to move windows.",
  "toolbar.keys": "Keys",
  "toolbar.more": "More",
  "toolbar.arrangeHint": "Drag buttons into the toolbar, into this menu, or anywhere onto the picture to keep them there. A click moves one between the toolbar and this menu.",
  "toolbar.arrangeFull": "The toolbar is full. What doesn't fit is under More.",
  "toolbar.upload": "Send files",
  "toolbar.mic": "Microphone",
  "toolbar.micTitle": "Use this device's microphone as the Mac's microphone",
  "mic.on": "Your microphone goes to the Mac. In the app on the Mac, choose TailRemote Microphone as the microphone.",
  "mic.needsHttps": "The browser allows the microphone only over the Tailscale address (https), not over a Direct Network IP address.",
  "mic.installConfirm": "To use this microphone on the Mac, TailRemote installs TailRemote Microphone there. The Mac asks for its password once, and its sound stops for a second or two. Install it now?",
  "mic.updateConfirm": "TailRemote Microphone on the Mac is an older version. Update it now? The Mac asks for its password once, and its sound stops for a second or two.",
  "mic.passwordOnMac": "Enter the Mac's password in the dialog on the Mac's screen.",
  "mic.notBundled": "This build of TailRemote has no microphone plug-in.",
  "mic.notLoaded": "TailRemote Microphone is installed, but the Mac hasn't loaded it. Restarting the Mac usually fixes this.",
  "mic.settingsLabel": "Mac microphone",
  "mic.stateOn": "Installed",
  "mic.stateOff": "Not installed",
  "mic.stateLoading": "Installed, not loaded",
  "mic.stateUpdate": "Update available",
  "mic.install": "Install",
  "mic.autoDefault": "Make it the Mac's microphone while it's on",
  "mic.autoDefaultHint": "While the remote microphone is on, TailRemote Microphone is the Mac's default input; the old one comes back when it goes off. Apps where you picked a microphone yourself keep that choice.",
  "shortcut.title": "Shortcuts",
  "shortcut.menuTitle": "Choose the shortcut buttons in the bar",
  "shortcut.hint": "Buttons in the bar that press keys on the Mac for as long as your finger stays on them. When they don't all fit, slide the row sideways. To move them, tap Arrange buttons in the ⋯ menu and drag.",
  "shortcut.computerHint": "These are in the toolbar under More. Use them for keys that this computer or its browser keeps for itself, such as ⌘Tab. To put one in the toolbar itself, choose Arrange buttons there; it can also stay on the picture.",
  "shortcut.edit": "Edit shortcuts…",
  "shortcut.add": "Add",
  "shortcut.save": "Save",
  "shortcut.cancel": "Cancel",
  "shortcut.common": "Common",
  "shortcut.custom": "Your own keys",
  "shortcut.key": "Key",
  "shortcut.noKey": "No other key",
  "shortcut.pick": "Pick the keys",
  "shortcut.exists": "That shortcut is already in the list.",
  "shortcut.slideHint": "Hold the button to keep the app switcher open, slide left or right to an app, and let go.",
  "shortcut.change": "Change {name}",
  "shortcut.earlier": "Move {name} forward",
  "shortcut.remove": "Remove {name}",
  "shortcut.missionControl": "Mission Control",
  "shortcut.appSwitcher": "Switch apps",
  "shortcut.desktopLeft": "Desktop on the left",
  "shortcut.desktopRight": "Desktop on the right",
  "shortcut.spotlight": "Spotlight",
  "shortcut.fn": "fn (Globe)",
  "shortcut.controlRight": "Right Control",
  "shortcut.altRight": "Right Option",
  "shortcut.metaRight": "Right Command",
  "shortcut.shiftRight": "Right Shift",
  "apps.windowGone": "That window has been closed. The list is up to date again.",
  "lens.setting": "Magnifier in mouse mode",
  "lens.hint": "While the pointer moves, a round window at the top of the screen shows what is under its tip, enlarged.",
  "mic.uninstall": "Remove",
  "mic.denied": "Microphone access was turned down. Allow it in the browser's site settings.",
  "toolbar.uploadTitle": "Send files to the Mac's Downloads folder",
  "mouse.tempHint": "Keyboard. Drag out of this button to use the mouse for a moment.",
  "mouse.tempExit": "Back to touch",
  "mouse.tempOn": "Mouse for now. Tap the mouse button at the bottom to go back to touch.",
  "apps.settings": "Settings",
  "apps.close": "Close",
  "apps.textSize": "Text size",
  "apps.textSize.large": "Large",
  "apps.textSize.medium": "Medium",
  "apps.textSize.small": "Small",
  "apps.lockSize": "Keep the screen size while connected",
  "apps.lockSizeHint": "The virtual display keeps its size when you switch apps or come back from another app; only rotating or changing the text size changes it. An app or a dialog too wide for it (such as Claude or the Apps launcher) gets just enough extra width while it is open.",
  "apps.background": "{count} more running in the background",
  "toolbar.keyBar": "Special keys",
  "unlock.setupButton": "Set up unlock",
  "unlock.setupTitle": "Set up passkey unlock on this device (biometrics or the device password)",
  "unlock.overlay": "Unlock",
  "unlock.offOnMac": "Passkey unlock is off. Tap the unlock button to set it up, or on the Mac open the TailRemote window and turn on Unlock From Your Phone.",
  "unlock.setupDone": "This device can now unlock the Mac. When the Mac shows the Lock Screen, tap the unlock button over it.",
  "unlock.setupPending": "Set up. Click Allow on the Mac before this device can unlock it.",
  "unlock.setupPendingLocked": "Set up. This once, type the Mac password on its Lock Screen, then click Allow in the window that appears. After that, one tap unlocks it.",
  "unlock.waitingForMac": "This device is waiting to be allowed. Click Allow on the Mac, in the question it shows or in the TailRemote window.",
  "unlock.waitingLocked": "This device still has to be allowed. This once, type the Mac password on its Lock Screen, then click Allow in the window that appears.",
  "unlock.sent": "Password sent to the Lock Screen.",
  "unlock.sentPrompt": "Password entered in the system password dialog.",
  "unlock.cancelled": "Check cancelled.",
  "unlock.unsupported": "This browser can't set up a passkey for unlock.",
  "unlock.tapAgain": "Ready now. Tap once more.",
  "widen.button": "Widen for this app",
  "widen.title": "More room for the app in front, until you switch to another one",
  "widen.done": "{app} has more room now. Tap again for even more.",
  "widen.last": "{app} has the most room there is. Tap again for the normal width.",
  "widen.reset": "{app} is back to the normal width.",
  "widen.noApp": "Open an app window on the Mac first.",
  "unlock.refused": "The Mac didn't accept that check. Try again.",
  "unlock.already": "This device is already set up. When the Mac shows its Lock Screen, tap Unlock on the picture.",
  "unlock.savePasswordOnMac": "The Mac hasn't saved its password yet. On the Mac, open the TailRemote window and turn on Unlock From Your Phone, then set up this device.",
  "unlock.sheetTitle": "Set up passkey unlock",
  "unlock.sheetText": "Enter the password of your Mac account once. It goes over the encrypted Tailscale connection, the Mac checks it and keeps it in its Keychain; it isn't saved on this device.",
  "unlock.passwordPlaceholder": "Mac password",
  "unlock.cancel": "Cancel",
  "unlock.setupAction": "Set up",
  "unlock.notFound": "No unlock set up on this device. Tap Set up unlock in the toolbar while the Mac is unlocked.",
  "unlock.setupDoneLocked": "Set up. Tap the unlock button again to unlock.",
  "toolbar.keyBarTitle": "Show or hide the special keys above the keyboard",
  "toolbar.fullscreen": "Full screen",
  "toolbar.exitFullscreen": "Exit full screen",
  "toolbar.disconnect": "Disconnect",
  "toolbar.pip": "Mini window",
  "toolbar.pipTitle": "Keep watching the Mac in a small floating window while you use other apps",
  "toolbar.pipFailed": "This browser could not open the mini window.",
  "toolbar.disconnectTitle": "Disconnect and give the Mac its screen back",
  "toolbar.fullscreenAria": "Toggle full screen",
  "toolbar.showControls": "Show controls",
  "toolbar.remoteInput": "Remote text input",
  "panel.displays": "Displays",
  "panel.scale": "Scale",
  "panel.fit": "Fit",
  "panel.actual": "1:1",
  "panel.openNewTab": "Open in new tab",
  "panel.openNamedNewTab": "Open {name} in new tab",
  "panel.removeVirtual": "Remove virtual display",
  "panel.addVirtualRow": "+ Add virtual display",
  "panel.addingVirtualDriver": "Setting up virtual display… approve any Windows driver prompt if shown",
  "panel.addVirtualTitle": "Create a virtual display matched 1:1 to this screen",
  "panel.streamMode": "Mode",
  "panel.auto": "Maxxing",
  "panel.dataSaver": "Data Saver",
  "panel.streamModeDesc": "Sharp image with best smoothness when possible. Data Saver uses less bandwidth.",
  "panel.statsHud": "Stats HUD",
  "panel.off": "Off",
  "panel.on": "On",
  "panel.hudDetail": "Detailed",
  "panel.copyPerf": "Copy performance (last minute)",
  "panel.copiedPerf": "Performance numbers copied",
  "panel.copyFailed": "Could not copy",
  "panel.sendCad": "Send Ctrl+Alt+Del",
  "sas.requiresUnlock": "Enable Remote Unlock in the Windows TailRemote app to send Ctrl+Alt+Del.",
  "panel.advanced": "Advanced & diagnostics",
  "panel.swapCtrlCmd": "Swap Ctrl / Cmd",
  "panel.relayFixAction": "Copy AI fix prompt",
  "panel.relayFixCopied": "Copied",
  "panel.relayFixPrompt": "Read https://tailremote.com/SKILL.md and diagnose why TailRemote on {host} is relayed via {path}{detail}, then help me switch to a direct P2P connection.",
  "mode.retina": "Retina",
  "mode.retinaAria": "Retina scaling",
  "mode.retinaNote": "macOS uses 1× or 2× scaling.",
  "mode.match": "Match my screen",
  "mode.matchSize": "Match my screen ({size})",
  "mode.matchedSize": "Matched ({size})",
  "mode.matchVirtualTitle": "Apply this resolution to the virtual display",
  "mode.matchPhysicalTitle": "Change the resolution on the host Mac’s monitor",
  "mode.restore": "Restore",
  "mode.useVirtual": "Use a virtual display",
  "mode.noPhysicalMonitor": "No physical monitor detected. Add a virtual display to match this screen.",
  "mode.hostResolution": "Host resolution",
  "transfer.uploadFailed": "Upload failed.",
  "transfer.networkError": "Network error during upload.",
  "transfer.copiedOn": "Copied on {name}",
  "transfer.copy": "Copy",
  "transfer.pasteTo": "Paste to {name}",
  "transfer.paste": "Paste",
  "transfer.downloadLabel": "Download \"{name}\" ({size})",
  "transfer.download": "Download",
  "transfer.fileCount": "{count} files",
  "transfer.queueAria": "File transfers",
  "transfer.queueTitle": "Transfers ({active} active)",
  "transfer.queueDone": "Transfers",
  "transfer.collapse": "Collapse",
  "transfer.expand": "Expand",
  "transfer.cancel": "Cancel",
  "transfer.cancelled": "Cancelled",
  "transfer.emptyFolder": "No files found in dropped folder.",
  "transfer.savedToDownloads": "Saved to Downloads",
  "transfer.savedToDesktop": "Saved to Desktop",
  "transfer.copiedToClipboard": "Copied to remote clipboard",
  "transfer.toastSavedDownloads": "Saved to Downloads · {summary}",
  "transfer.toastSavedDesktop": "Saved to Desktop · {summary}",
  "transfer.toastCopiedClipboard": "Copied to remote clipboard · {summary}",
  "transfer.savedToFolder": "Saved to {name}",
  "transfer.toastSavedFolder": "Saved to {name} · {summary}",
  "transfer.toastPastedInto": "Pasted into {name} · {summary}",
  "transfer.toastPasteManual": "Copied to remote clipboard — press {shortcut}",
  "transfer.etaSeconds": "{s}s left",
  "transfer.etaMinutes": "{m}m {s}s left",
  "transfer.folderProgress": "{name}/ ({done}/{total} files)",
  "transfer.multiProgress": "{count} items ({done}/{total} files)",
  "update.buttonAria": "Update host",
  "update.buttonTitle": "Update host to v{version}",
  "update.panelTitle": "New Version",
  "update.action": "Update Host",
  "update.downloading": "Downloading v{version}… {pct}%",
  "update.verifying": "Verifying update…",
  "update.installing": "Installing & restarting…",
  "update.reconnectingTitle": "Updating host to v{version}…",
  "update.reconnectingSub": "Reconnecting automatically once the host restarts.",
  "update.completedToast": "Host updated to v{version}",
  "update.failed": "Host update failed.",
  "key.up": "Up arrow",
  "key.down": "Down arrow",
  "key.left": "Left arrow",
  "key.right": "Right arrow",
  "key.delete": "Delete",
  "key.copy": "Copy",
  "key.paste": "Paste",
  "key.lastApp": "Previous app",
  "nav.backAgain": "Go back once more to leave.",
  "error.vddMissing": "Virtual display isn't installed yet. Add it in TailRemote on Windows.",
  "error.reverseControl": "Another device is already controlling this host.",
  "error.request": "Request failed. Please try again.",
  "error.upload": "File upload failed.",
  "error.verify": "Could not verify the downloaded file. Please try again.",
  "error.host": "The host could not complete the request. Please try again.",
  "error.unexpected": "Host returned an unexpected response.",
};

// The upstream CDN doesn't yet carry these fork-only strings. Keep a small
// built-in fallback so the mode selector is localized even with a cached pack.
const TOUCH_MODE_DICT = {
  'zh-Hans': {
    'loginWindow.note': '这台 Mac 停在登录界面。输入密码登录后，连接会断开一下，然后自动连上。',
    'loginWindow.refused': '登录这台 Mac 之后才能用。',
    'disk.button': '解锁另一台 Mac 的硬盘',
    'disk.waiting': '「{name}」在等硬盘密码',
    'disk.enter': '输入密码',
    'disk.later': '先不用',
    'disk.title': '解锁「{name}」的硬盘',
    'disk.text': '输入「{user}」在那台 Mac 上的登录密码。密码由「{helper}」在家里的网络里交过去，不会保存。',
    'disk.password': '那台 Mac 的密码',
    'disk.action': '解锁',
    'disk.looking': '正在找「{name}」…',
    'disk.sending': '正在解锁…',
    'disk.opening': '密码已交过去，「{name}」正在打开硬盘…',
    'disk.done': '已解锁。「{name}」正在启动，大约一分钟后就能连上。',
    'disk.doneNoLogin': '已解锁，「{name}」现在停在登录界面。它没有打开「登录界面也能连接」，要有人在那台 Mac 前登录后才能连上。',
    'disk.unsure': '密码已交过去，但「{name}」之后还没有回应。过一分钟再连它试试。',
    'disk.wrong': '密码不对，请再输一次。',
    'disk.failed': '硬盘还没解开，检查一下密码再试。',
    'disk.running': '「{name}」已经过了硬盘密码这一步。',
    'disk.missing': '「{helper}」在它的网络里没找到「{name}」。那台可能关机、睡眠了，或者不在同一个网络。',
    'disk.unrecognized': '「{name}」的地址上有设备回应，但认不出是那台 Mac。密码没有发出去。',
    'disk.again': '再找一次',
    'disk.close': '关闭',
    'full.refused': '这个浏览器不让网页全屏。用 Chrome 或 Safari 打开就可以。',
    'panel.fillWindow': '填满窗口',
    'panel.removeSure': '再点一次移除',
    'link.lan': '局域网',
    'link.tailscale': 'Tailscale',
    'link.tailscaleRelay': 'Tailscale 中转',
    'link.direct': 'P2P 直连',
    'link.relay': '中转',
    'link.lost': '没有连上',
    'link.ms': '{n} 毫秒',
    'toolbar.switchMac': '切换 Mac',
    'toolbar.switchMacTitle': '改用你的另一台 Mac',
    'conn.disconnectedOthers': '已断开。还有别的设备连着这台 Mac。',
    'control.someone': '另一台设备',
    'control.watching': '「{name}」正在操作，你在观看。',
    'control.ask': '请求控制',
    'control.asked': '已请求，等对方回应。',
    'control.seconds': '{n} 秒',
    'control.cancel': '取消',
    'control.free': '现在没有人在操作。',
    'control.take': '开始操作',
    'control.wanted': '「{name}」想操作这台 Mac，不回应会自动交出。',
    'control.yes': '交出',
    'control.no': '拒绝',
    'control.give': '交出控制',
    'control.giveTo': '把控制交给「{name}」',
    'control.giveTitle': '让另一台连着的设备来操作',
    'control.choose': '交给哪台设备？',
    'control.yours': '现在由你操作。',
    'control.joined': '「{name}」正在观看。',
    'control.declined': '对方没有同意。',
    'control.busy': '已经有别的设备在请求，请稍后再试。',
    'control.refused': '另一台设备正在操作这台 Mac，先请求控制再试。',
    'control.tooMany': '已经有三台设备在用这台 Mac。先断开其中一台，再重新连接。',
    'control.dropped': '有新设备连上来了。最多同时连三台，这一台没人在看，所以断开了。',
    'key.up': '上方向键',
    'key.down': '下方向键',
    'key.left': '左方向键',
    'key.right': '右方向键',
    'key.delete': '向后删除',
    'key.copy': '拷贝',
    'key.paste': '粘贴',
    'key.lastApp': '上一个 App',
    'conn.disconnecting': '正在断开…', 'conn.replaced': '已在另一台设备或浏览器里打开。在这里重新连接，那边会断开。',
    'conn.disconnectedUntold': '已断开。没能通知到 Mac，它的屏幕过几分钟会自己恢复。',
    'conn.displayGoneNow': '刚才那个屏幕不在了，现在显示 {name}。',
    'mic.offReconnect': '连接中断过，麦克风已关闭。需要的话请重新打开。',
    'transfer.toPlace': '到「{name}」',
    'transfer.fromMac': '{name} 发来',
    'transfer.save': '保存',
    'transfer.tryAgain': '重试',
    'transfer.readyToSave': '已收到 {size}，点「保存」',
    'transfer.downloadStarted': '已开始下载',
    'transfer.savedHere': '已保存到这台设备',
    'transfer.tooBigHere': '超过 500 MB，这种连接方式传不了。请用 Tailscale 或连同一个网络再传。',
    'transfer.withdrawn': 'Mac 上已取消发送',
    'transfer.linkLost': '连接断开太久，没有传完。请重新发送。',
    'transfer.cantRead': '这台设备上读不到这个文件了。',
    'transfer.cellular': '现在用的是移动数据，要发送 {size} 吗？',
    'transfer.send': '发送',
    'nav.backAgain': "再返回一次就离开",
    'error.vddMissing': "还没有安装虚拟显示器，请在 Windows 上的 TailRemote 里添加。",
    'error.reverseControl': "另一台设备正在控制这台电脑。",
    'error.request': "请求没有成功，请再试一次。",
    'error.upload': "文件上传失败。",
    'error.verify': "下载的文件没有通过校验，请再试一次。",
    'error.host': "对方电脑没能完成这个操作，请再试一次。",
    'error.unexpected': "对方电脑返回了无法识别的内容。",
    'toolbar.touchMode': '触屏', 'toolbar.directMode': '直连', 'toolbar.inputModeAria': '输入模式：{mode}。轻点切换。',
    'apps.button': '应用', 'apps.title': '应用', 'apps.running': '运行中', 'apps.all': '全部',
    'toolbar.more': '更多', 'toolbar.arrangeHint': '拖到工具栏、这个菜单，或画面上任意位置固定。点一下，在工具栏和菜单之间移动。',
    'toolbar.arrangeFull': '工具栏放不下了，多出来的在“更多”里。', 'toolbar.upload': '传文件', 'toolbar.mic': '麦克风', 'toolbar.micTitle': '把这台设备的麦克风当作 Mac 的麦克风',
    'mic.on': '麦克风已接到 Mac。在 Mac 的 App 里把麦克风选成「TailRemote Microphone」。',
    'mic.needsHttps': '浏览器只在 Tailscale 地址（https）下允许用麦克风，直连的 IP 地址用不了。',
    'mic.installConfirm': '要在 Mac 上用这个麦克风，需要给 Mac 装上「TailRemote 麦克风」。Mac 会要一次密码，声音会断一两秒。现在安装吗？',
    'mic.updateConfirm': 'Mac 上的「TailRemote 麦克风」是旧版本，现在更新吗？Mac 会要一次密码，声音会断一两秒。',
    'mic.passwordOnMac': '请在 Mac 屏幕上弹出的对话框里输入 Mac 的密码。',
    'mic.notBundled': '这个版本的 TailRemote 没有带麦克风插件。',
    'mic.notLoaded': '「TailRemote 麦克风」已安装，但 Mac 还没加载它。重启一下 Mac 一般就好了。',
    'mic.settingsLabel': 'Mac 麦克风', 'mic.stateOn': '已安装', 'mic.stateOff': '未安装', 'mic.stateLoading': '已安装，未加载', 'mic.stateUpdate': '有新版本',
    'mic.install': '安装', 'mic.uninstall': '卸载',
    'mic.autoDefault': '开麦时自动设为 Mac 的默认麦克风', 'mic.autoDefaultHint': '远程麦克风开着时，Mac 的默认输入就是「TailRemote Microphone」，关掉后切回原来的。在 App 里自己选过麦克风的，仍按它自己的选择。',
    'shortcut.title': '快捷键', 'shortcut.menuTitle': '选择底栏里的快捷键按钮',
    'shortcut.hint': '底栏里的按钮，手指按多久，Mac 上的按键就按多久。放不下时，左右滑动查看更多。想换位置，点“⋯”里的“整理按钮”再拖动。',
    'shortcut.computerHint': '这些快捷键在工具栏的“更多”里。这台电脑或浏览器会自己响应、传不到 Mac 的按键，比如 ⌘Tab，可以从那里发。想直接放在工具栏或画面上，点那里的“整理按钮”。', 'shortcut.edit': '编辑快捷键…',
    'shortcut.add': '添加', 'shortcut.save': '保存', 'shortcut.cancel': '取消', 'shortcut.common': '常用', 'shortcut.custom': '自选按键',
    'shortcut.key': '按键', 'shortcut.noKey': '不加其他键', 'shortcut.pick': '请选择按键', 'shortcut.exists': '已经有这个快捷键了。',
    'shortcut.slideHint': '按住按钮，切换界面会一直开着；左右滑动选 App，松手就切过去。',
    'shortcut.change': '更改“{name}”', 'shortcut.earlier': '把“{name}”往前移', 'shortcut.remove': '移除“{name}”',
    'shortcut.missionControl': '调度中心', 'shortcut.appSwitcher': '切换 App', 'shortcut.desktopLeft': '左边的桌面', 'shortcut.desktopRight': '右边的桌面',
    'shortcut.spotlight': '聚焦搜索', 'shortcut.fn': 'fn（地球键）',
    'shortcut.controlRight': '右 Control', 'shortcut.altRight': '右 Option', 'shortcut.metaRight': '右 Command', 'shortcut.shiftRight': '右 Shift',
    'apps.windowGone': '这个窗口已经关掉了，列表已更新。',
    'lens.setting': '鼠标模式放大镜', 'lens.hint': '移动指针时，屏幕上方出现一个圆形窗口，放大显示指针尖端所在的位置。',
    'mic.denied': '麦克风权限被拒绝了，请在浏览器的网站设置里允许。', 'toolbar.uploadTitle': '把文件传到 Mac 的「下载」文件夹', 'apps.settings': '设置', 'apps.close': '关闭',
    'apps.textSize': '文字大小', 'apps.textSize.large': '大', 'apps.textSize.medium': '中', 'apps.textSize.small': '小',
    'apps.lockSize': '连接期间固定屏幕大小',
    'apps.lockSizeHint': '切换程序、从别的 App 切回来时，虚拟屏大小保持不变；只有旋转手机或改文字大小才会调整。放不下的 App 或弹窗（比如 Claude、系统的 App 启动器）打开时会单独放宽到刚好装下。', 'apps.background': '后台还有 {count} 个程序',
    'mouse.tempHint': '键盘。从这个按钮划出去，可以临时用鼠标。', 'mouse.tempExit': '回到触摸',
    'mouse.tempOn': '临时鼠标已开。点底部的鼠标按钮回到触摸。',
    'apps.search': '搜索应用和窗口', 'apps.thisScreen': '在此屏幕', 'apps.elsewhere': '在其他屏幕',
    'apps.minimized': '已最小化', 'apps.otherSpace': '在其他桌面',
    'apps.follow': '新窗口自动跟到此屏幕', 'apps.followHint': '这个屏幕上的 App 再打开新窗口时（比如点开图片或链接），新窗口也会移到这里。断开连接后自动关闭。',
    'apps.about': '“{name}”的说明', 'apps.group.view': '画面', 'apps.group.mac': 'Mac 屏幕和窗口', 'apps.group.link': '剪贴板和后台',
    'widen.button': '临时加宽', 'widen.title': '给前台的 App 更宽的屏幕，换到别的 App 就恢复',
    'widen.done': '{app} 已加宽。还不够就再点一次。', 'widen.last': '{app} 已加到最宽。再点一次恢复原来的宽度。',
    'widen.reset': '{app} 已恢复原来的宽度。', 'widen.noApp': '请先在 Mac 上打开一个 App 窗口。',
    'toolbar.keyBar': '特殊键',
    'unlock.setupButton': '设置解锁', 'unlock.setupTitle': '在这台设备上设置通行密钥解锁（用设备上的生物识别或密码验证）', 'unlock.overlay': '解锁',
    'unlock.offOnMac': '通行密钥解锁还没开。点解锁按钮就能设置，或者在 Mac 上打开 TailRemote 窗口，开启「手机解锁」。',
    'unlock.setupDone': '这台设备已经可以解锁 Mac 了。Mac 锁屏时，点画面上的解锁按钮即可。',
    'unlock.setupPending': '设置好了。要在 Mac 上点「允许」后，这台设备才能解锁它。',
    'unlock.setupPendingLocked': '设置好了。这一次请先在锁屏上输入 Mac 密码，再在 Mac 弹出的窗口点「允许」。以后点一下就能解锁。',
    'unlock.waitingForMac': '这台设备还在等待允许。请在 Mac 弹出的提示里点「允许」，或在 TailRemote 窗口的「手机解锁」里点「允许」。',
    'unlock.waitingLocked': '这台设备还没被允许。这一次请先在锁屏上输入 Mac 密码，再在 Mac 弹出的窗口点「允许」。',
    'unlock.sent': '密码已输入到锁屏界面。', 'unlock.sentPrompt': '密码已填入系统密码弹窗。',
    'unlock.cancelled': '已取消验证。',
    'unlock.unsupported': '这个浏览器无法为解锁设置通行密钥。',
    'unlock.tapAgain': '准备好了，请再点一次。',
    'unlock.refused': 'Mac 没有通过这次验证，请再试一次。',
    'unlock.already': '这台设备已经设置过了。Mac 锁屏时，点画面上的「解锁」即可。',
    'unlock.savePasswordOnMac': 'Mac 还没保存密码。请在 Mac 上打开 TailRemote 窗口，开启「手机解锁」，再来设置这台设备。',
    'unlock.sheetTitle': '设置通行密钥解锁',
    'unlock.sheetText': '输入一次 Mac 账户的密码。密码通过加密的 Tailscale 连接发给 Mac，Mac 核对后存进它的钥匙串，不会保存在这台设备上。',
    'unlock.passwordPlaceholder': 'Mac 密码', 'unlock.cancel': '取消', 'unlock.setupAction': '设置',
    'unlock.notFound': '这台设备还没设置解锁。可以在 Mac 没锁屏时点工具栏的「设置解锁」。',
    'unlock.setupDoneLocked': '设置好了。再点一次解锁按钮就能解锁。',
    'toolbar.keyBarTitle': '显示或隐藏键盘上方的特殊键',
    'apps.group.away': '人不在 Mac 旁边时',
    'apps.stayAwake': '插电时不睡眠',
    'apps.stayAwakeHint': 'Mac 不会自己睡着，随时都能连上。屏幕照常熄灭，合上盖子仍然会睡眠。',
    'apps.stayAwakeBattery': 'Mac 现在用的是电池，接上电源后生效。',
    'apps.lockAfter': '远程结束后锁屏',
    'apps.lockAfterHint': '断开后 Mac 马上锁屏；连接意外中断时，等 1 分钟再锁。',
    'apps.lockAfterNoKey': '断开后 Mac 会锁屏。现在还没有设备能解锁它，每次连上都要手动输入 Mac 密码。',
    'apps.muteMac': '远程时 Mac 静音',
    'apps.muteMacHint': '连接期间声音只在这台设备上放，Mac 自己不出声，结束后恢复。',
    'apps.muteMacCant': 'Mac 现在用的声音输出设备不能静音。',
    'apps.blankHost': '连接时遮住 Mac 屏幕',
    'apps.blankHostHint': '连接期间 Mac 自己的屏幕显示纯黑或你选的图片，亮度调到最低，远程画面照常。只是遮住屏幕，不会锁定 Mac。',
    'apps.blankHostHintKeyboard': '连接期间 Mac 自己的屏幕显示纯黑或你选的图片，亮度调到最低，键盘灯熄灭，远程画面照常。只是遮住屏幕，不会锁定 Mac。',
    'apps.blankPicturePick': '遮挡图片…',
    'apps.blankPictureChange': '换图片…',
    'apps.blankPictureClear': '改回纯黑',
    'apps.autoMain': '连接时把此屏幕设为主屏',
    'apps.autoMainHint': '连接期间菜单栏、程序坞和 Mac 上的窗口都会移到这里，断开 15 秒后回到 Mac 屏幕。',
    'apps.backgroundHold': '手机切到后台时保持 Mac 上的排布',
    'apps.backgroundHoldHint': '这个页面切到后台、连接没了动静后，Mac 会暂时保持遮罩、主屏、屏幕尺寸和窗口不变，回来时不用重新排布。超时没回来就全部恢复。',
    'apps.backgroundHoldFor': '保持时长',
    'apps.backgroundHoldMinutes': '{n} 分钟',
    'apps.noWindows': '没有打开的窗口', 'apps.untitled': '无标题窗口',
    'apps.moveHere': '移到此屏幕', 'apps.switch': '切换', 'apps.restore': '放回', 'apps.restoreAll': '全部放回原处',
    'apps.open': '打开', 'apps.empty': '没有找到', 'apps.loading': '正在加载…', 'apps.notResponding': '无响应',
    'apps.needsAccess': '请在 Mac 上为 TailRemote 打开辅助功能权限，才能移动窗口。',
  },
  'zh-Hant': {
    'loginWindow.note': '這台 Mac 停在登入畫面。輸入密碼登入後，連線會中斷一下，然後自動連上。',
    'loginWindow.refused': '登入這台 Mac 之後才能使用。',
    'disk.button': '解鎖另一台 Mac 的硬碟',
    'disk.waiting': '「{name}」在等硬碟密碼',
    'disk.enter': '輸入密碼',
    'disk.later': '先不用',
    'disk.title': '解鎖「{name}」的硬碟',
    'disk.text': '輸入「{user}」在那台 Mac 上的登入密碼。密碼由「{helper}」在家裡的網路中交過去，不會儲存。',
    'disk.password': '那台 Mac 的密碼',
    'disk.action': '解鎖',
    'disk.looking': '正在找「{name}」…',
    'disk.sending': '正在解鎖…',
    'disk.opening': '密碼已交過去，「{name}」正在打開硬碟…',
    'disk.done': '已解鎖。「{name}」正在啟動，大約一分鐘後就能連上。',
    'disk.doneNoLogin': '已解鎖，「{name}」現在停在登入畫面。它沒有打開「登入畫面也能連線」，要有人在那台 Mac 前登入後才能連上。',
    'disk.unsure': '密碼已交過去，但「{name}」之後還沒有回應。過一分鐘再連它試試。',
    'disk.wrong': '密碼不對，請再輸入一次。',
    'disk.failed': '硬碟還沒解開，檢查一下密碼再試。',
    'disk.running': '「{name}」已經過了硬碟密碼這一步。',
    'disk.missing': '「{helper}」在它的網路裡沒找到「{name}」。那台可能關機、睡眠了，或者不在同一個網路。',
    'disk.unrecognized': '「{name}」的位址上有裝置回應，但認不出是那台 Mac。密碼沒有送出去。',
    'disk.again': '再找一次',
    'disk.close': '關閉',
    'full.refused': '這個瀏覽器不讓網頁全螢幕。用 Chrome 或 Safari 開啟就可以。',
    'panel.fillWindow': '填滿視窗',
    'panel.removeSure': '再點一次移除',
    'link.lan': '區域網路',
    'link.tailscale': 'Tailscale',
    'link.tailscaleRelay': 'Tailscale 中轉',
    'link.direct': 'P2P 直連',
    'link.relay': '中轉',
    'link.lost': '沒有連上',
    'link.ms': '{n} 毫秒',
    'toolbar.switchMac': '切換 Mac',
    'toolbar.switchMacTitle': '改用你的另一台 Mac',
    'conn.disconnectedOthers': '已中斷連線。還有別的裝置連著這台 Mac。',
    'control.someone': '另一台裝置',
    'control.watching': '「{name}」正在操作，你在觀看。',
    'control.ask': '請求控制',
    'control.asked': '已請求，等對方回應。',
    'control.seconds': '{n} 秒',
    'control.cancel': '取消',
    'control.free': '現在沒有人在操作。',
    'control.take': '開始操作',
    'control.wanted': '「{name}」想操作這台 Mac，不回應會自動交出。',
    'control.yes': '交出',
    'control.no': '拒絕',
    'control.give': '交出控制',
    'control.giveTo': '把控制交給「{name}」',
    'control.giveTitle': '讓另一台連著的裝置來操作',
    'control.choose': '交給哪台裝置？',
    'control.yours': '現在由你操作。',
    'control.joined': '「{name}」正在觀看。',
    'control.declined': '對方沒有同意。',
    'control.busy': '已經有別的裝置在請求，請稍後再試。',
    'control.refused': '另一台裝置正在操作這台 Mac，先請求控制再試。',
    'control.tooMany': '已經有三台裝置在用這台 Mac。先中斷其中一台，再重新連線。',
    'control.dropped': '有新裝置連上來了。最多同時連三台，這一台沒人在看，所以中斷了。',
    'key.up': '上方向鍵',
    'key.down': '下方向鍵',
    'key.left': '左方向鍵',
    'key.right': '右方向鍵',
    'key.delete': '向後刪除',
    'key.copy': '拷貝',
    'key.paste': '貼上',
    'key.lastApp': '上一個 App',
    'conn.disconnecting': '正在中斷連線…', 'conn.replaced': '已在另一台裝置或瀏覽器裡打開。在這裡重新連線，那邊會中斷。',
    'conn.disconnectedUntold': '已中斷。沒能通知到 Mac，它的螢幕過幾分鐘會自己恢復。',
    'conn.displayGoneNow': '剛才那個螢幕不在了，現在顯示 {name}。',
    'mic.offReconnect': '連線中斷過，麥克風已關閉。需要的話請重新打開。',
    'transfer.toPlace': '到「{name}」',
    'transfer.fromMac': '{name} 傳來',
    'transfer.save': '儲存',
    'transfer.tryAgain': '再試一次',
    'transfer.readyToSave': '已收到 {size}，點「儲存」',
    'transfer.downloadStarted': '已開始下載',
    'transfer.savedHere': '已儲存到這台裝置',
    'transfer.tooBigHere': '超過 500 MB，這種連線方式傳不了。請用 Tailscale 或連同一個網路再傳。',
    'transfer.withdrawn': 'Mac 上已取消傳送',
    'transfer.linkLost': '連線中斷太久，沒有傳完。請重新傳送。',
    'transfer.cantRead': '這台裝置上讀不到這個檔案了。',
    'transfer.cellular': '現在用的是行動數據，要傳送 {size} 嗎？',
    'transfer.send': '傳送',
    'nav.backAgain': "再返回一次就離開",
    'error.vddMissing': "還沒有安裝虛擬顯示器，請在 Windows 上的 TailRemote 裡新增。",
    'error.reverseControl': "另一台裝置正在控制這台電腦。",
    'error.request': "請求沒有成功，請再試一次。",
    'error.upload': "檔案上傳失敗。",
    'error.verify': "下載的檔案沒有通過驗證，請再試一次。",
    'error.host': "對方電腦沒能完成這個操作，請再試一次。",
    'error.unexpected': "對方電腦傳回了無法辨識的內容。",
    'toolbar.touchMode': '觸控', 'toolbar.directMode': '直連', 'toolbar.inputModeAria': '輸入模式：{mode}。點一下切換。',
    'apps.button': '應用程式', 'apps.title': '應用程式', 'apps.running': '執行中', 'apps.all': '全部',
    'toolbar.more': '更多', 'toolbar.arrangeHint': '拖到工具列、這個選單，或畫面上任意位置固定。點一下，在工具列和選單之間移動。',
    'toolbar.arrangeFull': '工具列放不下了，多出來的在「更多」裡。', 'toolbar.upload': '傳檔案', 'toolbar.mic': '麥克風', 'toolbar.micTitle': '把這台裝置的麥克風當作 Mac 的麥克風',
    'mic.on': '麥克風已接到 Mac。在 Mac 的 App 裡把麥克風選成「TailRemote Microphone」。',
    'mic.needsHttps': '瀏覽器只在 Tailscale 位址（https）下允許用麥克風，直連的 IP 位址用不了。',
    'mic.installConfirm': '要在 Mac 上用這個麥克風，需要給 Mac 裝上「TailRemote 麥克風」。Mac 會要一次密碼，聲音會斷一兩秒。現在安裝嗎？',
    'mic.updateConfirm': 'Mac 上的「TailRemote 麥克風」是舊版本，現在更新嗎？Mac 會要一次密碼，聲音會斷一兩秒。',
    'mic.passwordOnMac': '請在 Mac 螢幕上彈出的對話框裡輸入 Mac 的密碼。',
    'mic.notBundled': '這個版本的 TailRemote 沒有附麥克風外掛。',
    'mic.notLoaded': '「TailRemote 麥克風」已安裝，但 Mac 還沒載入它。重新啟動 Mac 一般就好了。',
    'mic.settingsLabel': 'Mac 麥克風', 'mic.stateOn': '已安裝', 'mic.stateOff': '未安裝', 'mic.stateLoading': '已安裝，未載入', 'mic.stateUpdate': '有新版本',
    'mic.install': '安裝', 'mic.uninstall': '移除',
    'mic.autoDefault': '開麥時自動設為 Mac 的預設麥克風', 'mic.autoDefaultHint': '遠端麥克風開著時，Mac 的預設輸入就是「TailRemote Microphone」，關掉後切回原本的。在 App 裡自己選過麥克風的，仍依它自己的選擇。',
    'shortcut.title': '快速鍵', 'shortcut.menuTitle': '選擇底欄裡的快速鍵按鈕',
    'shortcut.hint': '底欄裡的按鈕，手指按多久，Mac 上的按鍵就按多久。放不下時，左右滑動查看更多。想換位置，點「⋯」裡的「整理按鈕」再拖動。',
    'shortcut.computerHint': '這些快速鍵在工具列的「更多」裡。這台電腦或瀏覽器會自己回應、傳不到 Mac 的按鍵，例如 ⌘Tab，可以從那裡送出。想直接放在工具列或畫面上，點那裡的「整理按鈕」。', 'shortcut.edit': '編輯快速鍵…',
    'shortcut.add': '加入', 'shortcut.save': '儲存', 'shortcut.cancel': '取消', 'shortcut.common': '常用', 'shortcut.custom': '自選按鍵',
    'shortcut.key': '按鍵', 'shortcut.noKey': '不加其他鍵', 'shortcut.pick': '請選擇按鍵', 'shortcut.exists': '已經有這個快速鍵了。',
    'shortcut.slideHint': '按住按鈕，切換畫面會一直開著；左右滑動選 App，放開就切換過去。',
    'shortcut.change': '更改「{name}」', 'shortcut.earlier': '把「{name}」往前移', 'shortcut.remove': '移除「{name}」',
    'shortcut.missionControl': '指揮中心', 'shortcut.appSwitcher': '切換 App', 'shortcut.desktopLeft': '左邊的桌面', 'shortcut.desktopRight': '右邊的桌面',
    'shortcut.spotlight': 'Spotlight 搜尋', 'shortcut.fn': 'fn（地球鍵）',
    'shortcut.controlRight': '右 Control', 'shortcut.altRight': '右 Option', 'shortcut.metaRight': '右 Command', 'shortcut.shiftRight': '右 Shift',
    'apps.windowGone': '這個視窗已經關掉了，列表已更新。',
    'lens.setting': '滑鼠模式放大鏡', 'lens.hint': '移動指標時，螢幕上方出現一個圓形視窗，放大顯示指標尖端所在的位置。',
    'mic.denied': '麥克風權限被拒絕了，請在瀏覽器的網站設定裡允許。', 'toolbar.uploadTitle': '把檔案傳到 Mac 的「下載」檔案夾', 'apps.settings': '設定', 'apps.close': '關閉',
    'apps.textSize': '文字大小', 'apps.textSize.large': '大', 'apps.textSize.medium': '中', 'apps.textSize.small': '小',
    'apps.lockSize': '連線期間固定螢幕大小',
    'apps.lockSizeHint': '切換程式、從別的 App 切回來時，虛擬螢幕大小保持不變；只有旋轉手機或改文字大小才會調整。放不下的 App 或彈窗（比如 Claude、系統的 App 啟動器）打開時會單獨放寬到剛好裝下。', 'apps.background': '背景還有 {count} 個程式',
    'mouse.tempHint': '鍵盤。從這個按鈕滑出去，可以暫時用滑鼠。', 'mouse.tempExit': '回到觸控',
    'mouse.tempOn': '暫時滑鼠已開啟。點底部的滑鼠按鈕回到觸控。',
    'apps.search': '搜尋應用程式和視窗', 'apps.thisScreen': '在此螢幕', 'apps.elsewhere': '在其他螢幕',
    'apps.minimized': '已最小化', 'apps.otherSpace': '在其他桌面',
    'apps.follow': '新視窗自動跟到此螢幕', 'apps.followHint': '這個螢幕上的 App 再打開新視窗時（比如點開圖片或連結），新視窗也會移到這裡。中斷連線後自動關閉。',
    'apps.about': '「{name}」的說明', 'apps.group.view': '畫面', 'apps.group.mac': 'Mac 螢幕和視窗', 'apps.group.link': '剪貼簿和背景',
    'widen.button': '暫時加寬', 'widen.title': '給前景的 App 更寬的螢幕，切換到別的 App 就恢復',
    'widen.done': '{app} 已加寬。還不夠就再點一次。', 'widen.last': '{app} 已加到最寬。再點一次恢復原來的寬度。',
    'widen.reset': '{app} 已恢復原來的寬度。', 'widen.noApp': '請先在 Mac 上打開一個 App 視窗。',
    'toolbar.keyBar': '特殊鍵',
    'unlock.setupButton': '設定解鎖', 'unlock.setupTitle': '在這台裝置上設定密碼鑰匙解鎖（用裝置上的生物辨識或密碼驗證）', 'unlock.overlay': '解鎖',
    'unlock.offOnMac': '密碼鑰匙解鎖尚未開啟。點解鎖按鈕就能設定，或在 Mac 上打開 TailRemote 視窗，開啟「手机解锁」。',
    'unlock.setupDone': '這台裝置已可解鎖 Mac。Mac 鎖定時，點畫面上的解鎖按鈕即可。',
    'unlock.setupPending': '設定好了。要在 Mac 上點「允許」後，這台裝置才能解鎖它。',
    'unlock.setupPendingLocked': '設定好了。這一次請先在鎖定畫面輸入 Mac 密碼，再在 Mac 彈出的視窗點「允許」。以後點一下就能解鎖。',
    'unlock.waitingForMac': '這台裝置還在等待允許。請在 Mac 彈出的提示裡點「允許」，或在 TailRemote 視窗的「手机解锁」裡點「允許」。',
    'unlock.waitingLocked': '這台裝置還沒被允許。這一次請先在鎖定畫面輸入 Mac 密碼，再在 Mac 彈出的視窗點「允許」。',
    'unlock.sent': '密碼已輸入到鎖定畫面。', 'unlock.sentPrompt': '密碼已填入系統密碼視窗。',
    'unlock.cancelled': '已取消驗證。',
    'unlock.unsupported': '這個瀏覽器無法為解鎖設定密碼鑰匙。',
    'unlock.tapAgain': '準備好了，請再點一次。',
    'unlock.refused': 'Mac 沒有通過這次驗證，請再試一次。',
    'unlock.already': '這台裝置已經設定過了。Mac 鎖定時，點畫面上的「解鎖」即可。',
    'unlock.savePasswordOnMac': 'Mac 還沒儲存密碼。請在 Mac 上打開 TailRemote 視窗，開啟「手机解锁」，再來設定這台裝置。',
    'unlock.sheetTitle': '設定密碼鑰匙解鎖',
    'unlock.sheetText': '輸入一次 Mac 帳號的密碼。密碼經由加密的 Tailscale 連線傳給 Mac，Mac 核對後存進它的鑰匙圈，不會儲存在這台裝置上。',
    'unlock.passwordPlaceholder': 'Mac 密碼', 'unlock.cancel': '取消', 'unlock.setupAction': '設定',
    'unlock.notFound': '這台裝置還沒設定解鎖。可以在 Mac 未鎖定時點工具列的「設定解鎖」。',
    'unlock.setupDoneLocked': '設定好了。再點一次解鎖按鈕就能解鎖。',
    'toolbar.keyBarTitle': '顯示或隱藏鍵盤上方的特殊鍵',
    'apps.group.away': '人不在 Mac 旁邊時',
    'apps.stayAwake': '接電源時不睡眠',
    'apps.stayAwakeHint': 'Mac 不會自己睡著，隨時都能連上。螢幕照常關閉，闔上蓋子仍然會睡眠。',
    'apps.stayAwakeBattery': 'Mac 現在用的是電池，接上電源後生效。',
    'apps.lockAfter': '遠端結束後鎖定螢幕',
    'apps.lockAfterHint': '中斷連線後 Mac 馬上鎖定；連線意外中斷時，等 1 分鐘再鎖。',
    'apps.lockAfterNoKey': '中斷連線後 Mac 會鎖定。現在還沒有裝置能解鎖它，每次連上都要手動輸入 Mac 密碼。',
    'apps.muteMac': '遠端時 Mac 靜音',
    'apps.muteMacHint': '連線期間聲音只在這台裝置播放，Mac 自己不出聲，結束後恢復。',
    'apps.muteMacCant': 'Mac 現在用的聲音輸出裝置不能靜音。',
    'apps.blankHost': '連線時遮住 Mac 螢幕',
    'apps.blankHostHint': '連線期間 Mac 自己的螢幕顯示純黑或你選的圖片，亮度調到最低，遠端畫面照常。只是遮住螢幕，不會鎖定 Mac。',
    'apps.blankHostHintKeyboard': '連線期間 Mac 自己的螢幕顯示純黑或你選的圖片，亮度調到最低，鍵盤燈熄滅，遠端畫面照常。只是遮住螢幕，不會鎖定 Mac。',
    'apps.blankPicturePick': '遮擋圖片…',
    'apps.blankPictureChange': '換圖片…',
    'apps.blankPictureClear': '改回純黑',
    'apps.autoMain': '連線時把此螢幕設為主螢幕',
    'apps.autoMainHint': '連線期間選單列、Dock 和 Mac 上的視窗都會移到這裡，中斷 15 秒後回到 Mac 螢幕。',
    'apps.backgroundHold': '手機切到背景時保持 Mac 上的排列',
    'apps.backgroundHoldHint': '這個頁面切到背景、連線沒有動靜後，Mac 會暫時保持遮罩、主螢幕、螢幕尺寸和視窗不變，回來時不用重新排列。逾時沒回來就全部還原。',
    'apps.backgroundHoldFor': '保持時長',
    'apps.backgroundHoldMinutes': '{n} 分鐘',
    'apps.noWindows': '沒有開啟的視窗', 'apps.untitled': '無標題視窗',
    'apps.moveHere': '移到此螢幕', 'apps.switch': '切換', 'apps.restore': '放回', 'apps.restoreAll': '全部放回原處',
    'apps.open': '打開', 'apps.empty': '找不到', 'apps.loading': '正在載入…', 'apps.notResponding': '沒有回應',
    'apps.needsAccess': '請在 Mac 上為 TailRemote 開啟輔助使用權限，才能移動視窗。',
  },
  ja: { 'toolbar.touchMode': 'タッチ', 'toolbar.directMode': '直接', 'toolbar.inputModeAria': '入力モード：{mode}。タップで切り替え。' },
  ko: { 'toolbar.touchMode': '터치', 'toolbar.directMode': '직접', 'toolbar.inputModeAria': '입력 모드: {mode}. 탭하여 전환.' },
  de: { 'toolbar.touchMode': 'Touch', 'toolbar.directMode': 'Direkt', 'toolbar.inputModeAria': 'Eingabemodus: {mode}. Antippen zum Wechseln.' },
  fr: { 'toolbar.touchMode': 'Tactile', 'toolbar.directMode': 'Direct', 'toolbar.inputModeAria': 'Mode de saisie : {mode}. Touchez pour changer.' },
  es: { 'toolbar.touchMode': 'Táctil', 'toolbar.directMode': 'Directo', 'toolbar.inputModeAria': 'Modo de entrada: {mode}. Toca para cambiar.' },
  pt: { 'toolbar.touchMode': 'Toque', 'toolbar.directMode': 'Direto', 'toolbar.inputModeAria': 'Modo de entrada: {mode}. Toque para alternar.' },
};
const packs = Object.create(null);
const inFlight = new Map();
const listeners = new Set();
let localeOverride = null;
let currentLang = 'en';
let languageListenerBound = false;

function storageKey(lang) {
  return STORAGE_PREFIX + lang + '.' + I18N_VERSION;
}

function validatePack(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const proto = Object.getPrototypeOf(obj);
  if (proto !== Object.prototype && proto !== null) return null;
  const out = Object.create(null);
  let count = 0;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v !== 'string') return null;
    if (!Object.prototype.hasOwnProperty.call(EN_DICT, k)) continue;
    out[k] = v;
    count++;
  }
  return count > 0 ? out : null;
}

function readCachedPack(lang) {
  try {
    if (typeof localStorage === 'undefined') return null;
    const key = storageKey(lang);
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const valid = validatePack(JSON.parse(raw));
    if (!valid) {
      localStorage.removeItem(key);
      return null;
    }
    return valid;
  } catch {
    return null;
  }
}

function writeCachedPack(lang, pack) {
  try {
    if (typeof localStorage === 'undefined') return;
    const prefix = STORAGE_PREFIX + lang + '.';
    const key = storageKey(lang);
    const stale = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(prefix) && k !== key) stale.push(k);
    }
    for (const k of stale) localStorage.removeItem(k);
    localStorage.setItem(key, JSON.stringify(pack));
  } catch {}
}

/** Where to get a language pack: the Mac itself, then (for hosts that don't carry the packs) the web. */
function resolveBaseUrls() {
  const custom = typeof globalThis !== 'undefined' ? globalThis.__TAILREMOTE_I18N_BASE__ : null;
  if (typeof custom === 'string' && custom.trim()) {
    return [custom.trim().replace(/\/+$/, '')];
  }
  return ['/i18n', DEFAULT_CDN_BASE];
}

function resolveTimeoutMs() {
  const custom = typeof globalThis !== 'undefined' ? globalThis.__TAILREMOTE_I18N_TIMEOUT_MS__ : null;
  return Number.isFinite(custom) && custom > 0 ? custom : DEFAULT_FETCH_TIMEOUT_MS;
}

function fetchPack(lang) {
  if (typeof fetch !== 'function') return Promise.resolve(null);
  const existing = inFlight.get(lang);
  if (existing) return existing;
  const fetchFrom = async (base) => {
    const url = base + '/' + encodeURIComponent(lang) + '.json?v=' + encodeURIComponent(I18N_VERSION);
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    let timer = null;
    try {
      if (controller) {
        timer = setTimeout(() => controller.abort(), resolveTimeoutMs());
      }
      const res = await fetch(url, controller ? { signal: controller.signal } : undefined);
      if (!res || !res.ok) return null;
      return validatePack(await res.json());
    } catch {
      return null;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };
  const promise = (async () => {
    try {
      for (const base of resolveBaseUrls()) {
        const pack = await fetchFrom(base);
        if (pack) return pack;
      }
      return null;
    } finally {
      inFlight.delete(lang);
    }
  })();
  inFlight.set(lang, promise);
  return promise;
}

function matchSupportedLanguage(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  if (SUPPORTED_SET.has(s)) return s;
  const lower = s.toLowerCase();
  if (lower.startsWith('zh')) {
    if (lower.includes('hant') || lower.includes('tw') || lower.includes('hk') || lower.includes('mo')) {
      return 'zh-Hant';
    }
    return 'zh-Hans';
  }
  const base = lower.split(/[-_]/)[0];
  return SUPPORTED_SET.has(base) ? base : null;
}

export function normalizeLanguage(raw) {
  return matchSupportedLanguage(raw) ?? 'en';
}

export function detectBrowserLanguage() {
  if (typeof navigator === 'undefined') return 'en';
  const list = Array.isArray(navigator.languages) && navigator.languages.length
    ? navigator.languages
    : (navigator.language ? [navigator.language] : []);
  for (const raw of list) {
    const matched = matchSupportedLanguage(raw);
    if (matched) return matched;
  }
  return 'en';
}

currentLang = detectBrowserLanguage();
if (currentLang !== 'en') {
  const cached = readCachedPack(currentLang);
  if (cached) packs[currentLang] = cached;
}

export function t(key, vars) {
  const table = packs[currentLang];
  let text = (table && table[key]) ?? TOUCH_MODE_DICT[currentLang]?.[key] ?? (Object.prototype.hasOwnProperty.call(EN_DICT, key) ? EN_DICT[key] : key);
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      text = text.replaceAll('{' + k + '}', String(v));
    }
  }
  return text;
}

const appliedText = new WeakMap();
const appliedTitle = new WeakMap();
const appliedPlaceholder = new WeakMap();
const appliedAria = new WeakMap();

export function applyDomI18n(root = document) {
  for (const el of root.querySelectorAll('[data-i18n]')) {
    if (appliedText.has(el) && el.textContent !== appliedText.get(el)) continue;
    const next = t(el.dataset.i18n);
    el.textContent = next;
    appliedText.set(el, next);
  }
  for (const el of root.querySelectorAll('[data-i18n-title]')) {
    if (appliedTitle.has(el) && el.title !== appliedTitle.get(el)) continue;
    const next = t(el.dataset.i18nTitle);
    el.title = next;
    appliedTitle.set(el, next);
  }
  for (const el of root.querySelectorAll('[data-i18n-placeholder]')) {
    if (appliedPlaceholder.has(el) && el.placeholder !== appliedPlaceholder.get(el)) continue;
    const next = t(el.dataset.i18nPlaceholder);
    el.placeholder = next;
    appliedPlaceholder.set(el, next);
  }
  for (const el of root.querySelectorAll('[data-i18n-aria]')) {
    const cur = typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') : undefined;
    if (appliedAria.has(el) && cur !== undefined && cur !== appliedAria.get(el)) continue;
    const next = t(el.dataset.i18nAria);
    el.setAttribute('aria-label', next);
    appliedAria.set(el, next);
  }
}

export function getLanguage() {
  return currentLang;
}

export function onLanguageChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notifyListeners(lang) {
  for (const fn of listeners) {
    try { fn(lang); } catch {}
  }
}

function applyDom(lang) {
  if (typeof document !== 'undefined') {
    document.documentElement.lang = lang;
    applyDomI18n(document);
  }
}

function applyTargetLanguage(next) {
  const prev = currentLang;
  currentLang = next;
  if (next === 'en') {
    applyDom('en');
    if (prev !== 'en') notifyListeners('en');
    return Promise.resolve(true);
  }
  if (!packs[next]) {
    const cached = readCachedPack(next);
    if (cached) packs[next] = cached;
  }
  if (packs[next]) {
    applyDom(next);
    if (prev !== next) notifyListeners(next);
    return Promise.resolve(true);
  }
  applyDom('en');
  if (prev !== next) notifyListeners(next);
  return fetchPack(next).then((pack) => {
    if (!pack) return false;
    packs[next] = pack;
    writeCachedPack(next, pack);
    if (currentLang !== next) return false;
    applyDom(next);
    notifyListeners(next);
    return true;
  });
}

export function setLocale(lang) {
  if (lang === null || lang === undefined || lang === '') {
    localeOverride = null;
    return applyTargetLanguage(detectBrowserLanguage());
  }
  localeOverride = normalizeLanguage(lang);
  return applyTargetLanguage(localeOverride);
}

export function initLanguage() {
  const apply = () => applyTargetLanguage(localeOverride || detectBrowserLanguage());
  const pending = apply();
  if (!languageListenerBound && typeof window !== 'undefined') {
    languageListenerBound = true;
    window.addEventListener('languagechange', () => {
      if (!localeOverride) apply();
    });
  }
  return pending;
}

// What the Mac says when it can't do something, by its English text without
// the full stop (tests/i18n.test.mjs checks that the Mac still says so).
export const HOST_ERRORS = {
  'zh-Hans': {
    'The password dialog wasn\'t in front, so nothing was typed. Click it on the Mac and try again': '密码框不在最前面，所以什么都没输入。请在 Mac 上点一下它再试。',
    'The system dialog didn\'t switch to its password field, so nothing was typed': '系统弹窗没有切到密码框，所以什么都没输入。',
    'The Mac shows neither the Lock Screen nor a system password dialog': 'Mac 现在没有锁屏，也没有系统密码弹窗。',
    'The Mac can\'t read the saved password. Save it again in the TailRemote window': 'Mac 读不到保存的密码。请在 TailRemote 窗口的「手机解锁」里点「更改密码」，重新保存一次。',
    'The Mac can\'t read the saved password while locked. Unlock it once by typing, or save the password again; after that passkey unlock works': '锁屏时 Mac 读不到保存的密码。先手动输入密码解锁一次，之后就能用手机解锁了。',
    'The Mac couldn\'t save the password in its Keychain': '密码是对的，但 Mac 没能存进钥匙串。请在 Mac 上解锁「登录」钥匙串后再试。',
    'That isn\'t the password of this Mac account': '这不是这台 Mac 当前账户的密码。',
    'Enter the Mac password to set up unlock': '请输入 Mac 密码来设置解锁。',
    'Save the Mac password on the Mac itself, then set up this device': '请先在 Mac 上保存密码，再设置这台设备。',
    'Passkey unlock is off on this Mac': '这台 Mac 没有开启远程解锁。',
    'Passkey unlock works over the Tailscale address only': '远程解锁只能用 Tailscale 地址打开。',
    'Passkey unlock needs the Tailscale name, not an IP address': '远程解锁要用 Tailscale 的名称打开，不能用 IP 地址。',
    'This device isn\'t set up for passkey unlock': '这台设备还没设置解锁。',
    'This device is waiting to be allowed on the Mac': '请先在 Mac 上允许这台设备。',
    'This passkey type isn\'t supported': '不支持这种通行密钥。',
    'Face ID, a fingerprint or the device passcode is required': '需要用面容、指纹或设备密码验证。',
    'Verification failed': '验证没有通过，请再试一次。',
    'Verification failed. Try again': '验证没有通过，请再试一次。',
    'Too many tries. Wait a few minutes': '尝试次数太多，请过几分钟再试。',
    'TailRemote needs Accessibility access to move windows': 'TailRemote 需要「辅助功能」权限才能移动窗口。请在 Mac 的系统设置里打开。',
    'The app did not let TailRemote move that window': '这个 App 不让移动那个窗口。',
    'TailRemote\'s own windows can\'t be moved': 'TailRemote 自己的窗口不能移动。',
    'That app can\'t be quit from here': '这个 App 不能从这里退出。',
    'That app is not installed': 'Mac 上没有安装这个 App。',
    'Could not open the app': '打不开这个 App。',
    'That picture can\'t be used': '这张图片用不了，请换一张。',
    'TailRemote is quitting': 'TailRemote 正在退出。',
    'This display is unavailable': '这个屏幕现在不可用。',
    'Display not found': '找不到这个屏幕。',
    'The virtual display is unavailable': '虚拟屏现在不可用。',
    'Virtual display not found': '找不到虚拟屏。',
    'A virtual display change is in progress': '虚拟屏正在调整，请稍等再试。',
    'macOS could not activate the requested virtual display mode': 'macOS 不接受这个虚拟屏尺寸。',
    'macOS could not set this display mode': 'macOS 不接受这个显示模式。',
    'macOS could not apply this display mode': 'macOS 不接受这个显示模式。',
    'Could not extend the desktop onto the virtual display': '没能把桌面扩展到虚拟屏。',
    'This display no longer offers its original mode': '这个屏幕已经没有原来的显示模式了。',
    'Only the virtual display can be widened': '只有虚拟屏可以加宽。',
    'Cannot configure displays': '现在不能调整屏幕。',
    'The password dialog was cancelled': 'Mac 上的密码框被取消了。',
    'This build of TailRemote has no microphone plug-in': '这个版本的 TailRemote 不带麦克风插件。',
    'Not enough free space on the Mac': 'Mac 的磁盘空间不够。',
    'Couldn\'t store the file on the Mac': 'Mac 没能存下这个文件。',
    'The file has changed on the Mac. Send it again': '文件在 Mac 上改动过，请重新发送。',
    'File is no longer available': 'Mac 上找不到这个文件了。',
    'Too many file transfers at once': '同时传的文件太多，请稍后再试。',
    'Destination folder is not writable': '目标文件夹不能写入。',
    'Destination folder is not permitted': '不能存到这个文件夹。',
    'Clipboard content exceeds 2 MB limit': '剪贴板内容超过 2 MB，传不了。',
    'Request body too large': '内容太大，传不了。',
    'Session closed': '连接已经结束。',
    'Host unavailable': 'Mac 现在没有响应。',
  },
  'zh-Hant': {
    'The password dialog wasn\'t in front, so nothing was typed. Click it on the Mac and try again': '密碼框不在最前面，所以什麼都沒輸入。請在 Mac 上點一下它再試。',
    'The system dialog didn\'t switch to its password field, so nothing was typed': '系統彈窗沒有切到密碼框，所以什麼都沒輸入。',
    'The Mac shows neither the Lock Screen nor a system password dialog': 'Mac 現在沒有鎖定，也沒有系統密碼彈窗。',
    'The Mac can\'t read the saved password. Save it again in the TailRemote window': 'Mac 讀不到儲存的密碼。請在 TailRemote 視窗的「手机解锁」裡點「更改密码」，重新儲存一次。',
    'The Mac can\'t read the saved password while locked. Unlock it once by typing, or save the password again; after that passkey unlock works': '鎖定時 Mac 讀不到儲存的密碼。先手動輸入密碼解鎖一次，之後就能用手機解鎖了。',
    'The Mac couldn\'t save the password in its Keychain': '密碼是對的，但 Mac 沒能存進鑰匙圈。請在 Mac 上解鎖「登入」鑰匙圈後再試。',
    'That isn\'t the password of this Mac account': '這不是這台 Mac 目前帳號的密碼。',
    'Enter the Mac password to set up unlock': '請輸入 Mac 密碼來設定解鎖。',
    'Save the Mac password on the Mac itself, then set up this device': '請先在 Mac 上儲存密碼，再設定這台裝置。',
    'Passkey unlock is off on this Mac': '這台 Mac 沒有開啟遠端解鎖。',
    'Passkey unlock works over the Tailscale address only': '遠端解鎖只能用 Tailscale 位址打開。',
    'Passkey unlock needs the Tailscale name, not an IP address': '遠端解鎖要用 Tailscale 的名稱打開，不能用 IP 位址。',
    'This device isn\'t set up for passkey unlock': '這台裝置還沒設定解鎖。',
    'This device is waiting to be allowed on the Mac': '請先在 Mac 上允許這台裝置。',
    'This passkey type isn\'t supported': '不支援這種通行密鑰。',
    'Face ID, a fingerprint or the device passcode is required': '需要用面容、指紋或裝置密碼驗證。',
    'Verification failed': '驗證沒有通過，請再試一次。',
    'Verification failed. Try again': '驗證沒有通過，請再試一次。',
    'Too many tries. Wait a few minutes': '嘗試次數太多，請過幾分鐘再試。',
    'TailRemote needs Accessibility access to move windows': 'TailRemote 需要「輔助使用」權限才能移動視窗。請在 Mac 的系統設定裡打開。',
    'The app did not let TailRemote move that window': '這個 App 不讓移動那個視窗。',
    'TailRemote\'s own windows can\'t be moved': 'TailRemote 自己的視窗不能移動。',
    'That app can\'t be quit from here': '這個 App 不能從這裡結束。',
    'That app is not installed': 'Mac 上沒有安裝這個 App。',
    'Could not open the app': '打不開這個 App。',
    'That picture can\'t be used': '這張圖片用不了，請換一張。',
    'TailRemote is quitting': 'TailRemote 正在結束。',
    'This display is unavailable': '這個螢幕現在不可用。',
    'Display not found': '找不到這個螢幕。',
    'The virtual display is unavailable': '虛擬螢幕現在不可用。',
    'Virtual display not found': '找不到虛擬螢幕。',
    'A virtual display change is in progress': '虛擬螢幕正在調整，請稍等再試。',
    'macOS could not activate the requested virtual display mode': 'macOS 不接受這個虛擬螢幕尺寸。',
    'macOS could not set this display mode': 'macOS 不接受這個顯示模式。',
    'macOS could not apply this display mode': 'macOS 不接受這個顯示模式。',
    'Could not extend the desktop onto the virtual display': '沒能把桌面延伸到虛擬螢幕。',
    'This display no longer offers its original mode': '這個螢幕已經沒有原來的顯示模式了。',
    'Only the virtual display can be widened': '只有虛擬螢幕可以加寬。',
    'Cannot configure displays': '現在不能調整螢幕。',
    'The password dialog was cancelled': 'Mac 上的密碼框被取消了。',
    'This build of TailRemote has no microphone plug-in': '這個版本的 TailRemote 不帶麥克風外掛。',
    'Not enough free space on the Mac': 'Mac 的磁碟空間不夠。',
    'Couldn\'t store the file on the Mac': 'Mac 沒能存下這個檔案。',
    'The file has changed on the Mac. Send it again': '檔案在 Mac 上改動過，請重新傳送。',
    'File is no longer available': 'Mac 上找不到這個檔案了。',
    'Too many file transfers at once': '同時傳的檔案太多，請稍後再試。',
    'Destination folder is not writable': '目標檔案夾不能寫入。',
    'Destination folder is not permitted': '不能存到這個檔案夾。',
    'Clipboard content exceeds 2 MB limit': '剪貼簿內容超過 2 MB，傳不了。',
    'Request body too large': '內容太大，傳不了。',
    'Session closed': '連線已經結束。',
    'Host unavailable': 'Mac 現在沒有回應。',
  },
};

function hostErrorText(message) {
  const table = HOST_ERRORS[currentLang];
  if (!table) return null;
  // "… (-50)." and "Could not open the app: why" by the part before.
  const plain = message.replace(/\s*\(-?\d+\)/, '').replace(/\.$/, '');
  return table[plain] ?? table[plain.split(': ')[0]] ?? null;
}

export function localizeError(raw, code, status) {
  if (code?.startsWith('unlock-')) {
    const key = code.slice(7);
    return t('unlock.' + (key === 'password' ? 'password' : ['incorrect', 'limited', 'unavailable'].includes(key) ? key : 'failed'));
  }
  if (code === 'no-physical-monitor') return t('mode.noPhysicalMonitor');
  if (code === 'vdd-not-installed') {
    return t('error.vddMissing');
  }
  if (code === 'reverse-control') {
    return t('error.reverseControl');
  }
  if (code === 'login-window') return t('loginWindow.refused');
  if (code === 'watching') return t('control.refused');
  if (code === 'too-many-devices') return t('control.tooMany');
  if (code === 'session-locked') {
    return t('conn.sessionLocked');
  }
  const msg = typeof raw === 'string' ? raw.trim() : '';
  if (/^could not identify physical monitor\.?$/i.test(msg)) {
    return t('mode.noPhysicalMonitor');
  }
  if (/^open an app window first\.?$/i.test(msg)) return t('widen.noApp');
  if (/^that window is no longer available\.?$/i.test(msg)) return t('apps.windowGone');
  const known = hostErrorText(msg);
  if (known) return known;
  if (!msg) return t(status ? 'error.request' : 'error.upload');
  if (/\bsha-?256\b/i.test(msg) || /\b[0-9a-f]{64}\b/i.test(msg)) {
    return t('error.verify');
  }
  if (
    /\bhttp(?:\s+status(?:\s+code)?)?\s+\d{3}\b/i.test(msg) ||
    /\bstatus(?:\s+code)?\s*[:=]?\s*\d{3}\b/i.test(msg)
  ) {
    return t('error.host');
  }
  const cleaned = msg
    .replace(/\s*\(\s*(?:-?\d+|0x[0-9a-f]+)\s*\)/gi, '')
    .replace(/\s+\./g, '.')
    .trim();
  if (
    !cleaned ||
    /\b(?:coregraphics|cgerror|kcgerror|osstatus|hresult|nserror|nscocoaerrordomain|errno|webrtc|ice|sdp|hevc|h26[45]|decoder|decode|gpu|domexception|typeerror|invalidstateerror|operationerror|notallowederror|networkerror)\b/i.test(cleaned) ||
    /\b0x[0-9a-f]{4,}\b/i.test(cleaned)
  ) {
    return t('error.host');
  }
  return cleaned;
}

export function localizeUnexpectedResponse() {
  return t('error.unexpected');
}
