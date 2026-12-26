import AppKit
import Darwin

// Optional: cover the Mac's own screens and turn off the keyboard light while
// someone is connected, so people near the Mac don't see the remote session.
// Off by default; stored as "blankHostScreen" in settings.json.
//
// How it works, the way other remote desktop tools do it:
//   - a borderless window above everything (menu bar, Dock, notifications)
//     covers each physical display, on every Space, letting clicks through.
//     It shows plain black, or a picture the viewer uploaded;
//   - the cover windows are left out of every capture stream (ScreenCaptureKit
//     filter, see CaptureExclusions), so a display that is being streamed can
//     be covered too and the stream shows what is underneath. A new cover
//     stays transparent until the streams have been told to skip it, so it
//     never flashes in the stream;
//   - if a stream can't be updated, a streamed display gets an all-black
//     gamma table instead: gamma is applied after capture, so the stream
//     still looks normal, like Night Shift never shows up in screenshots;
//   - the built-in panel's brightness goes to zero, which turns its backlight
//     off on recent MacBooks (with a picture: down to a low level, so the
//     picture can still be seen);
//   - the built-in keyboard's backlight goes to zero, with automatic keyboard
//     brightness paused so ambient light doesn't turn it back on.
// Displays are never put to sleep (a sleeping display stops being captured),
// and TailRemote's virtual display is never touched.
//
// Safety: the windows go away and macOS puts gamma back by itself when
// TailRemote quits or crashes. Brightness and the keyboard light are not reset
// by macOS, so the old values are written to settings.json first and put back
// on the next launch if TailRemote stopped without restoring them. How the old
// brightness is read and put back is in PanelBrightness.swift.
// This hides the screen; it does not lock the Mac. Someone at the Mac can
// still use its keyboard and mouse, and the lock screen draws above the cover.
@MainActor
final class PlatformHostBlank {
    static let settingKey = "blankHostScreen"
    static let restoreKey = "blankHostRestore"
    /// Brightness used with a picture, so the picture stays visible.
    static let pictureBrightness: Float = 0.15
    static let maxPictureBytes = 6 * 1024 * 1024

    private(set) var enabled: Bool
    private(set) var active = false
    /// Displays to leave alone (TailRemote's virtual display).
    var excluded: () -> Set<CGDirectDisplayID> = { [] }
    /// Tells running streams to skip the cover windows; false if one failed.
    var hideFromCapture: (() async -> Bool)?
    /// Wait this long after the last viewer leaves, so a reconnect doesn't flash the screen.
    var releaseDelay: Duration = .seconds(5)

    private var viewed: Set<CGDirectDisplayID> = []
    private var timer: Timer?
    private var releaseTask: Task<Void, Never>?
    private var covers: [CGDirectDisplayID: NSWindow] = [:]
    private var gammaDisplays: Set<CGDirectDisplayID> = []
    /// False after a stream refused the new filter: streamed displays then use gamma.
    private var captureExclusionWorks = true
    private var revealTask: Task<Void, Never>?
    private var picture: NSImage?
    /// The built-in screen's own brightness, as far as it's known.
    private var panels: [CGDirectDisplayID: PanelBrightness] = [:]
    private var settleTask: Task<Void, Never>?
    /// Screens whose brightness is being put back, until that is seen to have worked.
    private var restoring: [CGDirectDisplayID: PanelRestore] = [:]
    private var restoreTask: Task<Void, Never>?
    private var restoreStarted: TimeInterval = 0
    private var restoreObservers: [(NotificationCenter, NSObjectProtocol)] = []
    private var savedKeyboard: KeyboardBacklight.State?
    private let keyboard = KeyboardBacklight()
    private var screenObserver: NSObjectProtocol?
    /// Holds back the Mac's own keyboard, mouse and trackpad while covered,
    /// so typing at the Mac doesn't land in the remote viewer's apps.
    private var localInputTap: CFMachPort?
    private var localInputSource: CFRunLoopSource?
    /// Fallback when the tap can't be made: only watches, to show the hint.
    private var localInputMonitor: Any?
    private var hintTask: Task<Void, Never>?
    /// The take-back hint is on screen: the built-in screen is lit for it.
    private var hintShowing = false
    static let hintBrightness: Float = 0.4
    /// Control-Option-Command-Escape pressed at the Mac while covered (the
    /// tap holds it back from the app's own hotkey monitor).
    var onTakeBack: (() -> Void)?
    private static let hintID = NSUserInterfaceItemIdentifier("tailremote.cover.hint")

    static var pictureURL: URL {
        SettingsStore.defaultURL.deletingLastPathComponent().appending(path: "blank-cover.jpg")
    }

    init() {
        enabled = (SettingsStore.readDictionary()[Self.settingKey] as? Bool) == true
        recoverAfterCrash()
    }

    func setEnabled(_ on: Bool) {
        enabled = on
        try? SettingsStore.update { root in
            if on { root[Self.settingKey] = true } else { root.removeValue(forKey: Self.settingKey) }
        }
        if !on { releaseNow() }
    }

    var hasPicture: Bool { FileManager.default.fileExists(atPath: Self.pictureURL.path) }

    /// Saves (or with nil, removes) the picture shown on the cover.
    func setPicture(_ data: Data?) throws {
        let url = Self.pictureURL
        if let data {
            guard data.count <= Self.maxPictureBytes, NSImage(data: data) != nil else {
                throw PlatformError("That picture can't be used.", status: 400)
            }
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try data.write(to: url, options: .atomic)
        } else {
            try? FileManager.default.removeItem(at: url)
        }
        guard active else { return }
        // Show the new look now.
        loadPicture()
        for window in covers.values { Self.fill(window, with: picture) }
        CGDisplayRestoreColorSyncSettings()
        gammaDisplays = []
        apply()
    }

    /// Called whenever viewers connect, leave or switch display.
    func update(viewers: Int, viewed: Set<CGDirectDisplayID>) {
        self.viewed = viewed
        if enabled && viewers > 0 {
            releaseTask?.cancel()
            releaseTask = nil
            if active { apply() } else { blank() }
            return
        }
        guard active, releaseTask == nil else { return }
        let delay: Duration = viewers > 0 ? .zero : releaseDelay
        releaseTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: delay)
            guard let self, !Task.isCancelled else { return }
            self.releaseTask = nil
            self.releaseNow()
        }
    }

    /// Keeps the cover on when its release is still waiting (the viewer is reconnecting).
    func cancelRelease() {
        releaseTask?.cancel()
        releaseTask = nil
    }

    var statusPayload: [String: Any] {
        ["enabled": enabled, "active": active, "keyboard": keyboard.available, "picture": hasPicture]
    }

    // MARK: - Blank and restore

    private func blank() {
        active = true
        loadPicture()
        // A screen still on its way back from the last time: what counts is
        // where it was going, not how far it got.
        panels = restoring.mapValues { PanelBrightness(original: $0.target) }
        endRestoring()
        // Record what to put back before changing anything. The brightness
        // follows in apply(), once it has held still.
        if savedKeyboard == nil { savedKeyboard = keyboard.state() }
        writeRestoreRecord()
        apply()
        timer?.invalidate()
        // macOS resets gamma after sleep or a display change, and displays can
        // come and go, so keep checking while blanked.
        timer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.apply() }
        }
        screenObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.apply() }
        }
        // Someone at the Mac pressed a key or clicked: the input goes nowhere
        // (not into the remote viewer's apps), and the cover tells them how to
        // take the Mac back. A touch by accident ends nothing; only the key
        // combination (Control-Option-Command-Escape) does.
        startLocalInputTap()
    }

    /// False for the events TailRemote posts for a remote viewer (marked by
    /// PlatformInputSession, or posted by this process); true for everything
    /// else, such as the Mac's own keyboard, trackpad or mouse.
    nonisolated static func isFromThisMac(_ event: NSEvent) -> Bool {
        guard let cg = event.cgEvent else { return true }
        return isFromThisMac(cg)
    }

    nonisolated static func isFromThisMac(_ event: CGEvent) -> Bool {
        if event.getIntegerValueField(.eventSourceUserData) == PlatformInputSession.remoteInputMarker { return false }
        return event.getIntegerValueField(.eventSourceUnixProcessID) != Int64(getpid())
    }

    nonisolated static func isTakeBackKey(_ event: CGEvent) -> Bool {
        let needed: CGEventFlags = [.maskControl, .maskAlternate, .maskCommand]
        return event.getIntegerValueField(.keyboardEventKeycode) == 53 && event.flags.contains(needed)
    }

    private static let localInputTypes: [CGEventType] = [
        .keyDown, .keyUp, .flagsChanged,
        .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp,
        .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .scrollWheel,
    ]

    private func startLocalInputTap() {
        guard localInputTap == nil, localInputMonitor == nil else { return }
        let mask = Self.localInputTypes.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << CGEventMask($1.rawValue)) }
        let me = Unmanaged.passUnretained(self).toOpaque()
        // At the HID level first, so the Mac's own pointer doesn't move
        // either; the session level if that's refused.
        let made = CGEvent.tapCreate(tap: .cghidEventTap, place: .headInsertEventTap, options: .defaultTap,
                                     eventsOfInterest: mask, callback: hostBlankLocalInputCallback, userInfo: me)
            ?? CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .defaultTap,
                                 eventsOfInterest: mask, callback: hostBlankLocalInputCallback, userInfo: me)
        if let tap = made {
            let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
            CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
            CGEvent.tapEnable(tap: tap, enable: true)
            localInputTap = tap
            localInputSource = source
            return
        }
        // No tap (no Accessibility access): the Mac's input still reaches the
        // apps, but the hint shows and the app's hotkey monitor still works.
        localInputMonitor = NSEvent.addGlobalMonitorForEvents(
            matching: [.keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown]
        ) { [weak self] event in
            guard Self.isFromThisMac(event) else { return }
            MainActor.assumeIsolated { self?.showHint() }
        }
    }

    private func stopLocalInputTap() {
        if let tap = localInputTap { CGEvent.tapEnable(tap: tap, enable: false) }
        if let source = localInputSource { CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes) }
        if let tap = localInputTap { CFMachPortInvalidate(tap) }
        localInputTap = nil
        localInputSource = nil
        if let localInputMonitor { NSEvent.removeMonitor(localInputMonitor) }
        localInputMonitor = nil
    }

    /// Called by the tap on the main run loop for one of the Mac's own
    /// events. Returns false to hold it back.
    fileprivate func handleLocalInput(_ type: CGEventType, _ event: CGEvent) -> Bool {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let tap = localInputTap { CGEvent.tapEnable(tap: tap, enable: true) }
            return true
        }
        guard active else { return true }
        if type == .keyDown && Self.isTakeBackKey(event) {
            // Not from inside the tap's own callback: taking the Mac back
            // removes this tap.
            let action = onTakeBack
            Task { @MainActor in action?() }
            return false
        }
        switch type {
        case .keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown: showHint()
        default: break
        }
        return false
    }

    static let hintText = """
    This Mac is being used remotely.
    To end the remote session and get this Mac back, press Control + Option + Command + Esc.

    这台 Mac 正在被远程使用。
    要断开远程并恢复这台 Mac，请按 Control + Option + Command + Esc。
    """

    /// Shows the take-back hint on every cover for a few seconds. The covers
    /// are left out of the stream, so the remote viewer never sees it.
    func showHint() {
        guard active else { return }
        for window in covers.values {
            guard let content = window.contentView else { continue }
            let label: NSTextField
            if let existing = content.subviews.first(where: { $0.identifier == Self.hintID }) as? NSTextField {
                label = existing
            } else {
                label = NSTextField(wrappingLabelWithString: Self.hintText)
                label.identifier = Self.hintID
                label.alignment = .center
                label.textColor = NSColor(white: 1, alpha: 0.9)
                label.font = .systemFont(ofSize: 20, weight: .medium)
                label.translatesAutoresizingMaskIntoConstraints = false
                content.addSubview(label)
                NSLayoutConstraint.activate([
                    label.centerXAnchor.constraint(equalTo: content.centerXAnchor),
                    label.centerYAnchor.constraint(equalTo: content.centerYAnchor),
                    label.widthAnchor.constraint(lessThanOrEqualTo: content.widthAnchor, multiplier: 0.8),
                ])
            }
            label.isHidden = false
        }
        // With no picture the built-in screen's backlight is off, so the hint
        // would be invisible: light it while the hint shows.
        if !hintShowing {
            hintShowing = true
            // Not while its own brightness is still being read: the hint's
            // level would be taken for it.
            for id in covers.keys where CGDisplayIsBuiltin(id) != 0 && panels[id]?.original != nil {
                if let current = DisplayBrightness.get(id), current < Self.hintBrightness {
                    DisplayBrightness.set(id, Self.hintBrightness)
                }
            }
        }
        hintTask?.cancel()
        hintTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(8))
            guard let self, !Task.isCancelled else { return }
            for window in self.covers.values {
                window.contentView?.subviews.first(where: { $0.identifier == Self.hintID })?.isHidden = true
            }
            self.hintShowing = false
            self.apply()
        }
    }

    private func loadPicture() {
        picture = hasPicture ? NSImage(contentsOf: Self.pictureURL) : nil
    }

    private func apply() {
        assert(Thread.isMainThread, "Cover windows are AppKit windows: main thread only")
        guard active else { return }
        let displays = Self.physicalDisplays(excluding: excluded())
        let online = Set(displays)
        for (id, window) in covers where !online.contains(id) || (viewed.contains(id) && !captureExclusionWorks) {
            CaptureExclusions.windowIDs.remove(CGWindowID(window.windowNumber))
            window.orderOut(nil)
            covers[id] = nil
        }
        // A display that stopped being streamed should show the picture, not black gamma.
        let staleGamma = gammaDisplays.subtracting(viewed.intersection(online))
        if !staleGamma.isEmpty {
            CGDisplayRestoreColorSyncSettings()
            gammaDisplays = []
        }
        var level: Float = picture == nil ? 0 : Self.pictureBrightness
        if hintShowing { level = max(level, Self.hintBrightness) }
        var added: [NSWindow] = []
        for id in displays {
            if viewed.contains(id) && !captureExclusionWorks {
                if !Self.gammaIsBlack(id) { Self.setBlackGamma(id) }
                gammaDisplays.insert(id)
            } else if let window = cover(id) {
                // Only a display that is being streamed has to wait until the
                // streams skip the cover; any other screen (an external
                // monitor nobody watches) goes dark at once, so a slow or
                // stuck stream update can't leave it lit.
                if viewed.contains(id) { added.append(window) } else { window.alphaValue = 1 }
            }
            if CGDisplayIsBuiltin(id) != 0 { dim(id, to: level) }
        }
        keyboard.turnOff()
        if !added.isEmpty { reveal(added) }
    }

    /// Dims the built-in screen, once it's known what to put it back to.
    private func dim(_ id: CGDirectDisplayID, to level: Float) {
        let reading = CGDisplayIsAsleep(id) == 0 ? DisplayBrightness.get(id) : nil
        var panel = panels[id] ?? PanelBrightness()
        let known = panel.original != nil
        let ready = panel.note(reading, now: Self.uptime)
        panels[id] = panel
        guard ready else {
            if panel.settling { lookAgainSoon() }
            return
        }
        if !known { writeRestoreRecord() }
        if let reading, reading > level + 0.01 { DisplayBrightness.set(id, level) }
    }

    /// The 2 second timer is too slow for a screen that just lit up.
    private func lookAgainSoon() {
        guard settleTask == nil else { return }
        settleTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(400))
            guard let self, !Task.isCancelled else { return }
            self.settleTask = nil
            self.apply()
        }
    }

    private static var uptime: TimeInterval { ProcessInfo.processInfo.systemUptime }

    /// Shows new covers once every stream has been told to skip them.
    private func reveal(_ windows: [NSWindow]) {
        let previous = revealTask
        revealTask = Task { @MainActor [weak self] in
            _ = await previous?.value
            // Let the window server list the new windows first.
            try? await Task.sleep(for: .milliseconds(100))
            guard let self, self.active, !Task.isCancelled else { return }
            // A stream that doesn't answer (one stuck after a display change)
            // must not hold the covers back forever: after 3 seconds count it
            // as failed, so streamed displays switch to black gamma instead.
            let ok = await Self.withinTimeout(seconds: 3, self.hideFromCapture)
            guard self.active, !Task.isCancelled else { return }
            if !ok && self.captureExclusionWorks {
                self.captureExclusionWorks = false
                self.apply()  // streamed displays switch to gamma
            }
            for window in windows where self.covers.values.contains(window) {
                window.alphaValue = 1
            }
        }
    }

    /// Runs the capture update, or gives up (false) after `seconds`.
    private static func withinTimeout(seconds: Double, _ work: (() async -> Bool)?) async -> Bool {
        guard let work else { return true }
        @MainActor final class Once { var done = false }
        let once = Once()
        return await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
            Task { @MainActor in
                let result = await work()
                if !once.done { once.done = true; continuation.resume(returning: result) }
            }
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(seconds))
                if !once.done { once.done = true; continuation.resume(returning: false) }
            }
        }
    }

    /// Returns the window when it was just created (still transparent).
    @discardableResult
    private func cover(_ id: CGDirectDisplayID) -> NSWindow? {
        guard let screen = NSScreen.screens.first(where: { ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == id }) else { return nil }
        if let window = covers[id] {
            if window.frame != screen.frame { window.setFrame(screen.frame, display: true) }
            if !window.isVisible { window.orderFrontRegardless() }
            return nil
        }
        let window = NSWindow(contentRect: screen.frame, styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.level = NSWindow.Level(rawValue: Int(CGShieldingWindowLevel()))
        window.collectionBehavior = [.canJoinAllSpaces, .stationary, .ignoresCycle, .fullScreenAuxiliary]
        window.ignoresMouseEvents = true
        window.isOpaque = false
        window.hasShadow = false
        window.backgroundColor = .black
        window.animationBehavior = .none
        // Older capture paths honor this; ScreenCaptureKit uses CaptureExclusions.
        window.sharingType = .none
        // Transparent until every stream skips it (see reveal).
        window.alphaValue = 0
        window.setFrame(screen.frame, display: false)
        Self.fill(window, with: picture)
        covers[id] = window
        window.orderFrontRegardless()
        CaptureExclusions.windowIDs.insert(CGWindowID(window.windowNumber))
        return window
    }

    private static func fill(_ window: NSWindow, with picture: NSImage?) {
        let view = NSView(frame: NSRect(origin: .zero, size: window.frame.size))
        view.wantsLayer = true
        view.layer?.backgroundColor = NSColor.black.cgColor
        if let picture, let cg = picture.cgImage(forProposedRect: nil, context: nil, hints: nil) {
            view.layer?.contents = cg
            view.layer?.contentsGravity = .resizeAspectFill
            view.layer?.masksToBounds = true
        }
        view.autoresizingMask = [.width, .height]
        window.contentView = view
    }

    /// Puts the screens and keyboard light back now (also on quit).
    func releaseNow() {
        releaseTask?.cancel()
        releaseTask = nil
        timer?.invalidate()
        timer = nil
        if let screenObserver { NotificationCenter.default.removeObserver(screenObserver) }
        screenObserver = nil
        stopLocalInputTap()
        hintTask?.cancel()
        hintTask = nil
        hintShowing = false
        revealTask?.cancel()
        revealTask = nil
        settleTask?.cancel()
        settleTask = nil
        guard active else {
            // Quitting right after a disconnect: one more look.
            if !restoring.isEmpty { restoreStep() }
            return
        }
        active = false
        for window in covers.values { window.orderOut(nil) }
        covers = [:]
        CaptureExclusions.windowIDs = []
        captureExclusionWorks = true
        CGDisplayRestoreColorSyncSettings()
        gammaDisplays = []
        let dimmed = picture == nil ? 0 : Self.pictureBrightness
        let back = panels.compactMapValues { panel in
            panel.original.map { PanelRestore(target: $0, dimmed: dimmed) }
        }
        panels = [:]
        if let savedKeyboard { keyboard.restore(savedKeyboard) }
        savedKeyboard = nil
        picture = nil
        startRestoring(back)
    }

    // MARK: - Putting the brightness back

    private func startRestoring(_ screens: [CGDirectDisplayID: PanelRestore]) {
        endRestoring()
        restoring = screens
        // Known to be back at once, or nothing to put back: no record needed.
        // Otherwise it stays in settings.json until the screen is back, so
        // the next launch still finds it if this one ends first.
        restoreStarted = Self.uptime
        guard !screens.isEmpty else { return clearRestoreRecord() }
        for (center, name) in [
            (NSWorkspace.shared.notificationCenter, NSWorkspace.screensDidWakeNotification),
            (NotificationCenter.default, NSApplication.didChangeScreenParametersNotification),
        ] {
            restoreObservers.append((center, center.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.scheduleRestoreSteps() }
            }))
        }
        restoreStep()
        scheduleRestoreSteps()
    }

    /// Looks a few times over the next seconds. A screen that still isn't back
    /// then is asleep or away: waking or a display change starts over.
    private func scheduleRestoreSteps() {
        restoreTask?.cancel()
        guard !restoring.isEmpty else { return }
        restoreTask = Task { @MainActor [weak self] in
            for delay in PanelRestore.retries {
                try? await Task.sleep(for: .seconds(delay))
                guard let self, !Task.isCancelled, !self.active else { return }
                self.restoreStep()
                if self.restoring.isEmpty { return }
            }
        }
    }

    private func restoreStep() {
        let watched = Self.uptime - restoreStarted >= PanelRestore.watch
        var allBack = true
        for (id, screen) in restoring {
            let awake = CGDisplayIsOnline(id) != 0 && CGDisplayIsAsleep(id) == 0
            if awake, !screen.isDone(DisplayBrightness.get(id)) { DisplayBrightness.set(id, screen.target) }
            if awake, screen.isDone(DisplayBrightness.get(id)) {
                if watched { restoring[id] = nil }
            } else {
                allBack = false
            }
        }
        if allBack { clearRestoreRecord() }
        if restoring.isEmpty { endRestoring() }
    }

    private func endRestoring() {
        restoreTask?.cancel()
        restoreTask = nil
        restoring = [:]
        for (center, observer) in restoreObservers { center.removeObserver(observer) }
        restoreObservers = []
    }

    private func clearRestoreRecord() {
        guard SettingsStore.readDictionary()[Self.restoreKey] != nil else { return }
        try? SettingsStore.update { $0.removeValue(forKey: Self.restoreKey) }
    }

    private func writeRestoreRecord() {
        var record: [String: Any] = [:]
        let known = panels.compactMapValues(\.original)
        if !known.isEmpty {
            record["brightness"] = Dictionary(uniqueKeysWithValues: known.map { (String($0.key), Double($0.value)) })
        }
        if let savedKeyboard {
            record["keyboard"] = ["id": NSNumber(value: savedKeyboard.id), "level": Double(savedKeyboard.level), "auto": savedKeyboard.auto]
        }
        try? SettingsStore.update { root in
            if record.isEmpty { root.removeValue(forKey: Self.restoreKey) } else { root[Self.restoreKey] = record }
        }
    }

    /// TailRemote stopped while blanked: put brightness and the keyboard light back.
    private func recoverAfterCrash() {
        guard let record = SettingsStore.readDictionary()[Self.restoreKey] as? [String: Any] else { return }
        var back: [CGDirectDisplayID: PanelRestore] = [:]
        for (key, value) in record["brightness"] as? [String: Any] ?? [:] {
            guard let id = UInt32(key), let level = (value as? NSNumber)?.floatValue, level > 0 else { continue }
            back[id] = PanelRestore(target: level, dimmed: Self.pictureBrightness)
        }
        if let kb = record["keyboard"] as? [String: Any],
           let id = (kb["id"] as? NSNumber)?.uint64Value,
           let level = (kb["level"] as? NSNumber)?.floatValue {
            keyboard.restore(.init(id: id, level: level, auto: (kb["auto"] as? Bool) ?? false))
        }
        startRestoring(back)
    }

    // MARK: - Gamma

    private static let gammaSize: UInt32 = 256
    private static let blackTable = [CGGammaValue](repeating: 0, count: Int(gammaSize))

    private static func setBlackGamma(_ id: CGDirectDisplayID) {
        _ = CGSetDisplayTransferByTable(id, gammaSize, blackTable, blackTable, blackTable)
    }

    private static func gammaIsBlack(_ id: CGDirectDisplayID) -> Bool {
        var red = [CGGammaValue](repeating: 1, count: Int(gammaSize))
        var green = red, blue = red
        var count: UInt32 = 0
        guard CGGetDisplayTransferByTable(id, gammaSize, &red, &green, &blue, &count) == .success, count > 0 else { return false }
        let n = Int(count)
        return red.prefix(n).allSatisfy { $0 == 0 } && green.prefix(n).allSatisfy { $0 == 0 } && blue.prefix(n).allSatisfy { $0 == 0 }
    }

    static func physicalDisplays(excluding skip: Set<CGDirectDisplayID>) -> [CGDirectDisplayID] {
        var count: UInt32 = 0
        guard CGGetOnlineDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetOnlineDisplayList(count, &ids, &count) == .success else { return [] }
        return ids.prefix(Int(count)).filter { !skip.contains($0) && CGDisplayIsActive($0) != 0 }
    }
}

/// Built-in panel brightness through the system's DisplayServices framework
/// (private, so looked up at run time; does nothing if it is missing).
enum DisplayBrightness {
    private typealias GetFn = @convention(c) (CGDirectDisplayID, UnsafeMutablePointer<Float>) -> Int32
    private typealias SetFn = @convention(c) (CGDirectDisplayID, Float) -> Int32

    private static let handle = dlopen("/System/Library/PrivateFrameworks/DisplayServices.framework/DisplayServices", RTLD_LAZY)
    private static let getFn: GetFn? = handle.flatMap { dlsym($0, "DisplayServicesGetBrightness") }.map { unsafeBitCast($0, to: GetFn.self) }
    private static let setFn: SetFn? = handle.flatMap { dlsym($0, "DisplayServicesSetBrightness") }.map { unsafeBitCast($0, to: SetFn.self) }

    static func get(_ id: CGDirectDisplayID) -> Float? {
        guard let getFn else { return nil }
        var level: Float = 0
        return getFn(id, &level) == 0 ? level : nil
    }

    static func set(_ id: CGDirectDisplayID, _ level: Float) {
        _ = setFn?(id, max(0, min(1, level)))
    }
}

/// The built-in keyboard's backlight through CoreBrightness's
/// KeyboardBrightnessClient (private, looked up at run time; does nothing on
/// Macs without a backlit built-in keyboard).
@MainActor
final class KeyboardBacklight {
    struct State {
        var id: UInt64
        var level: Float
        var auto: Bool
    }

    private typealias GetLevel = @convention(c) (AnyObject, Selector, UInt64) -> Float
    private typealias SetLevel = @convention(c) (AnyObject, Selector, Float, UInt64) -> Bool
    private typealias GetAuto = @convention(c) (AnyObject, Selector, UInt64) -> Bool
    private typealias SetAuto = @convention(c) (AnyObject, Selector, Bool, UInt64) -> Bool

    private let client: NSObject?

    init() {
        _ = dlopen("/System/Library/PrivateFrameworks/CoreBrightness.framework/CoreBrightness", RTLD_LAZY)
        client = (NSClassFromString("KeyboardBrightnessClient") as? NSObject.Type)?.init()
    }

    var available: Bool { keyboardID != nil }

    // Asked once: the private method's ownership of the array it returns is
    // unknown, and taking it as owned on every call (the panel asks every few
    // seconds) could free it too often and crash. Taking it unowned can at
    // worst leak one small array.
    private lazy var keyboardID: UInt64? = {
        guard let client, client.responds(to: NSSelectorFromString("copyKeyboardBacklightIDs")),
              let ids = client.perform(NSSelectorFromString("copyKeyboardBacklightIDs"))?.takeUnretainedValue() as? [NSNumber] else { return nil }
        return ids.first?.uint64Value
    }()

    private func call<T>(_ name: String, as type: T.Type) -> T? {
        let sel = NSSelectorFromString(name)
        guard let client, client.responds(to: sel) else { return nil }
        return unsafeBitCast(client.method(for: sel), to: type)
    }

    func state() -> State? {
        guard let client, let id = keyboardID,
              let getLevel = call("brightnessForKeyboard:", as: GetLevel.self) else { return nil }
        let auto = call("isAutoBrightnessEnabledForKeyboard:", as: GetAuto.self)?(client, NSSelectorFromString("isAutoBrightnessEnabledForKeyboard:"), id) ?? false
        return State(id: id, level: getLevel(client, NSSelectorFromString("brightnessForKeyboard:"), id), auto: auto)
    }

    func turnOff() {
        guard let client, let id = keyboardID else { return }
        if let getAuto = call("isAutoBrightnessEnabledForKeyboard:", as: GetAuto.self),
           getAuto(client, NSSelectorFromString("isAutoBrightnessEnabledForKeyboard:"), id),
           let setAuto = call("enableAutoBrightness:forKeyboard:", as: SetAuto.self) {
            _ = setAuto(client, NSSelectorFromString("enableAutoBrightness:forKeyboard:"), false, id)
        }
        if let getLevel = call("brightnessForKeyboard:", as: GetLevel.self),
           getLevel(client, NSSelectorFromString("brightnessForKeyboard:"), id) > 0,
           let setLevel = call("setBrightness:forKeyboard:", as: SetLevel.self) {
            _ = setLevel(client, NSSelectorFromString("setBrightness:forKeyboard:"), 0, id)
        }
    }

    func restore(_ state: State) {
        guard let client else { return }
        if let setLevel = call("setBrightness:forKeyboard:", as: SetLevel.self) {
            _ = setLevel(client, NSSelectorFromString("setBrightness:forKeyboard:"), state.level, state.id)
        }
        if state.auto, let setAuto = call("enableAutoBrightness:forKeyboard:", as: SetAuto.self) {
            _ = setAuto(client, NSSelectorFromString("enableAutoBrightness:forKeyboard:"), true, state.id)
        }
    }
}


/// Event tap callback for the cover (a plain function: a C callback can't be
/// actor-isolated). Remote viewers' events pass; the Mac's own go to the
/// cover, which holds them back while it is up.
private func hostBlankLocalInputCallback(
    proxy: CGEventTapProxy, type: CGEventType, event: CGEvent, refcon: UnsafeMutableRawPointer?
) -> Unmanaged<CGEvent>? {
    guard let refcon else { return Unmanaged.passUnretained(event) }
    let control = type == .tapDisabledByTimeout || type == .tapDisabledByUserInput
    guard control || PlatformHostBlank.isFromThisMac(event) else { return Unmanaged.passUnretained(event) }
    let cover = Unmanaged<PlatformHostBlank>.fromOpaque(refcon).takeUnretainedValue()
    let keep = MainActor.assumeIsolated { cover.handleLocalInput(type, event) }
    return keep ? Unmanaged.passUnretained(event) : nil
}
