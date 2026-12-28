import AppKit
import ApplicationServices

// Apps and windows for the touch viewer's app manager: list running apps and
// their windows, move a window onto a display (usually the virtual display a
// phone is viewing), put it back where it was, and open an app so that its
// window lands on that display.
//
// The approach follows Snug (https://github.com/zephyr4123/snug, MIT License):
// windows are moved with the Accessibility API, full-screen and minimized
// windows are made regular first, and each moved window's original frame is
// recorded so it can be put back, also after a crash. No Snug code is copied.

/// Thin Accessibility helpers. Everything here may block on an unresponsive
/// app, so callers run it off the main thread.
enum WindowAX {
    static let fullScreenAttribute = "AXFullScreen"
    /// Seconds to wait for an app that does not answer, instead of the
    /// system default of about six.
    static let timeout: Float = 1

    /// TailRemote's own windows are never reached through accessibility.
    /// These helpers run on a background queue, and an accessibility call
    /// into our own process is served on the calling thread, so it would
    /// read or move our windows (and their Auto Layout) off the main thread:
    /// AppKit then throws, the exception is swallowed, and the main thread
    /// waits forever on the view hierarchy lock (the hang after a virtual
    /// display change).
    static func isOwnProcess(_ pid: pid_t) -> Bool { pid == getpid() }

    /// Debug check for the helpers that touch other apps' windows: they run
    /// off the main thread, so they must never be handed our own process.
    static func assertNotOwn(_ pid: pid_t) {
        assert(!isOwnProcess(pid) || Thread.isMainThread, "Accessibility into TailRemote itself off the main thread")
    }

    static func application(_ pid: pid_t) -> AXUIElement {
        assertNotOwn(pid)
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, timeout)
        return app
    }

    static func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
        var value: AnyObject?
        return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
    }

    static func string(_ element: AXUIElement, _ name: String) -> String? {
        attribute(element, name) as? String
    }

    static func flag(_ element: AXUIElement, _ name: String) -> Bool {
        (attribute(element, name) as? Bool) == true
    }

    @discardableResult
    static func set(_ element: AXUIElement, _ name: String, _ value: AnyObject) -> Bool {
        AXUIElementSetAttributeValue(element, name as CFString, value) == .success
    }

    /// Windows in the current Space (minimized ones included), or nil when
    /// the app does not answer.
    static func windows(pid: pid_t) -> [AXUIElement]? {
        guard !isOwnProcess(pid) else { return nil }
        var value: AnyObject?
        switch AXUIElementCopyAttributeValue(application(pid), kAXWindowsAttribute as CFString, &value) {
        case .success:
            let list = (value as? [AXUIElement]) ?? []
            for element in list { AXUIElementSetMessagingTimeout(element, timeout) }
            return list
        case .noValue:
            return []
        default:
            return nil
        }
    }

    static func isStandard(_ element: AXUIElement) -> Bool {
        string(element, kAXSubroleAttribute) == kAXStandardWindowSubrole
    }

    static func windowID(_ element: AXUIElement) -> UInt32? {
        var id: CGWindowID = 0
        return _AXUIElementGetWindow(element, &id) == .success && id != 0 ? id : nil
    }

    /// The window with this number: first among the current Space's
    /// windows, then by scanning the app's elements (windows in other Spaces
    /// and full-screen windows are not in the app's window list).
    static func element(pid: pid_t, window: UInt32) -> AXUIElement? {
        guard !isOwnProcess(pid), let visible = windows(pid: pid) else { return nil }
        if let hit = visible.first(where: { windowID($0) == window }) { return hit }
        return remoteWindow(pid: pid, window: window)
    }

    /// Element ids to try when looking for a window by remote token (AltTab
    /// tries the first thousand too).
    static let remoteScanLimit: UInt64 = 1000

    /// Builds accessibility elements by remote token (pid, 0, "coco", element
    /// id) until one is the wanted window. This is the public technique AltTab
    /// uses to reach windows in other Spaces.
    static func remoteWindow(pid: pid_t, window wanted: UInt32) -> AXUIElement? {
        remoteWindows(pid: pid, wanted: [wanted])?[wanted]
    }

    /// The same for several windows of an app in one go; the ones it doesn't
    /// have are left out. nil when the app stopped answering or, with
    /// `seconds`, took longer than that.
    static func remoteWindows(pid: pid_t, wanted: Set<UInt32>, seconds: TimeInterval = .infinity) -> [UInt32: AXUIElement]? {
        guard !isOwnProcess(pid) else { return nil }
        var token = Data(count: 20)
        token.replaceSubrange(0..<4, with: withUnsafeBytes(of: pid) { Data($0) })
        token.replaceSubrange(8..<12, with: withUnsafeBytes(of: Int32(0x636F_636F)) { Data($0) })
        var found: [UInt32: AXUIElement] = [:]
        let deadline = ProcessInfo.processInfo.systemUptime + seconds
        for elementID in UInt64(0)..<remoteScanLimit {
            if found.count == wanted.count { break }
            if ProcessInfo.processInfo.systemUptime > deadline { return nil }
            token.replaceSubrange(12..<20, with: withUnsafeBytes(of: elementID) { Data($0) })
            guard let element = _AXUIElementCreateWithRemoteToken(token as CFData)?.takeRetainedValue() else { continue }
            AXUIElementSetMessagingTimeout(element, 0.25)
            var role: AnyObject?
            let result = AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &role)
            // The app stopped answering: give up rather than wait on every id.
            if result == .cannotComplete { return nil }
            guard result == .success, role as? String == kAXWindowRole,
                  let id = windowID(element), wanted.contains(id), found[id] == nil else { continue }
            AXUIElementSetMessagingTimeout(element, timeout)
            found[id] = element
        }
        return found
    }

    static func frame(_ element: AXUIElement) -> CGRect? {
        guard let position = attribute(element, kAXPositionAttribute),
              let size = attribute(element, kAXSizeAttribute),
              CFGetTypeID(position) == AXValueGetTypeID(),
              CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
        var origin = CGPoint.zero
        var extent = CGSize.zero
        guard AXValueGetValue(position as! AXValue, .cgPoint, &origin),
              AXValueGetValue(size as! AXValue, .cgSize, &extent) else { return nil }
        return CGRect(origin: origin, size: extent)
    }

    static func setPosition(_ element: AXUIElement, _ point: CGPoint) {
        var p = point
        if let value = AXValueCreate(.cgPoint, &p) { set(element, kAXPositionAttribute, value) }
    }

    static func setSize(_ element: AXUIElement, _ size: CGSize) {
        var s = size
        if let value = AXValueCreate(.cgSize, &s) { set(element, kAXSizeAttribute, value) }
    }

    /// Sets a boolean attribute and waits up to `seconds` for the app to
    /// report it (full screen animates for about a second).
    static func setFlag(_ element: AXUIElement, _ name: String, _ on: Bool, seconds: TimeInterval) {
        guard flag(element, name) != on else { return }
        set(element, name, on as CFBoolean)
        let deadline = Date().addingTimeInterval(seconds)
        while flag(element, name) != on && Date() < deadline {
            Thread.sleep(forTimeInterval: 0.1)
        }
        // Leaving full screen: the window is still animating back for a moment.
        if name == fullScreenAttribute && !on { Thread.sleep(forTimeInterval: 0.4) }
    }

    static func raise(_ element: AXUIElement) {
        AXUIElementPerformAction(element, kAXRaiseAction as CFString)
        set(element, kAXMainAttribute, kCFBooleanTrue)
    }

    /// The app's focused standard window: its number and frame.
    static func focusedWindow(pid: pid_t) -> (id: UInt32, frame: CGRect?)? {
        guard !isOwnProcess(pid), let value = attribute(application(pid), kAXFocusedWindowAttribute),
              CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
        let element = value as! AXUIElement
        AXUIElementSetMessagingTimeout(element, timeout)
        guard isStandard(element), let id = windowID(element) else { return nil }
        return (id: id, frame: frame(element))
    }

    /// Asks the app to become the active app through accessibility. Unlike
    /// NSRunningApplication.activate, this is not refused because TailRemote
    /// itself is not the active app (macOS 14 and later only let the active
    /// app hand activation on, and a tap from the phone never makes
    /// TailRemote active).
    static func makeFrontmost(pid: pid_t) {
        guard !isOwnProcess(pid) else { return }
        set(application(pid), kAXFrontmostAttribute, kCFBooleanTrue)
    }

    /// Moves and resizes `element` into `area` (global, top-left origin).
    /// fill: take the whole area; otherwise keep the size, capped to the
    /// area, and center it. Returns the frame read back.
    static func place(_ element: AXUIElement, in area: CGRect, fill: Bool) -> CGRect? {
        let current = frame(element) ?? area
        let size = fill
            ? area.size
            : CGSize(width: min(current.width, area.width), height: min(current.height, area.height))
        let target = CGRect(origin: CGPoint(x: area.midX - size.width / 2, y: area.midY - size.height / 2), size: size)
        // Move first, because macOS caps a window's size to the display it is
        // on: sized while still on the Mac's screen, a window cannot grow
        // taller than that screen, so a tall portrait phone screen would only
        // get the right width.
        setPosition(element, CGPoint(x: area.minX, y: area.minY))
        Thread.sleep(forTimeInterval: 0.05)
        var placed = settle(element, to: target)
        // Some apps leave a window where it is when it is sent straight to a
        // far display: put it on the main display first, then try again
        // (Snug does the same).
        if let now = placed, !area.contains(CGPoint(x: now.midX, y: now.midY)),
           let main = mainDisplayArea() {
            _ = settle(element, to: CGRect(x: main.midX - now.width / 2, y: main.midY - now.height / 2,
                                           width: now.width, height: now.height))
            setPosition(element, CGPoint(x: area.minX, y: area.minY))
            Thread.sleep(forTimeInterval: 0.05)
            placed = settle(element, to: target)
        }
        guard let placed else { return nil }
        // An app with a minimum size larger than the area: keep it on screen,
        // anchored at the area's top-left corner.
        if placed.width > area.width + 2 || placed.height > area.height + 2 {
            setPosition(element, CGPoint(x: area.minX, y: area.minY))
            return frame(element)
        }
        return placed
    }

    /// Size, move, size again, then read back; repeat until the frame matches,
    /// for up to about two and a half seconds, because a move takes a moment
    /// to land and some apps animate or round the size. Stops early when the
    /// window sits in the right spot and its size stopped changing: the app's
    /// own minimum size is holding it, and trying again changes nothing.
    /// (The same loop as Snug's window mover: 10 tries, 0.25 s apart.)
    static func settle(_ element: AXUIElement, to target: CGRect) -> CGRect? {
        var got: CGRect?
        for attempt in 0..<10 {
            setSize(element, target.size)
            setPosition(element, target.origin)
            setSize(element, target.size)
            Thread.sleep(forTimeInterval: attempt == 0 ? 0.1 : 0.25)
            let previous = got
            got = frame(element)
            guard let now = got else { break }
            if matches(now, target) { break }
            let spotOK = abs(now.minX - target.minX) <= 2 && abs(now.minY - target.minY) <= 2
            if let previous, spotOK, abs(previous.width - now.width) <= 1, abs(previous.height - now.height) <= 1 { break }
        }
        return got
    }

    static func matches(_ a: CGRect, _ b: CGRect, tolerance: CGFloat = 2) -> Bool {
        abs(a.minX - b.minX) <= tolerance && abs(a.minY - b.minY) <= tolerance &&
            abs(a.width - b.width) <= tolerance && abs(a.height - b.height) <= tolerance
    }

    /// The main display's usable area in global top-left coordinates.
    static func mainDisplayArea() -> CGRect? {
        guard let primary = NSScreen.screens.first else { return nil }
        let visible = primary.visibleFrame
        return CGRect(x: visible.minX, y: primary.frame.maxY - visible.maxY, width: visible.width, height: visible.height)
    }
}

/// Window element -> window server number (private API used by yabai,
/// Rectangle, AltTab and Snug).
@_silgen_name("_AXUIElementGetWindow")
private func _AXUIElementGetWindow(_ element: AXUIElement, _ id: UnsafeMutablePointer<CGWindowID>) -> AXError

/// Builds an accessibility element in another process from a token (private
/// API used by AltTab to reach windows in other Spaces).
@_silgen_name("_AXUIElementCreateWithRemoteToken")
private func _AXUIElementCreateWithRemoteToken(_ token: CFData) -> Unmanaged<AXUIElement>?

/// Text size for terminals and code editors on a phone, through the app's own
/// Command-plus / Command-minus. Only apps where those keys mean text size
/// are listed (Snug uses the same list); other apps get nothing, because
/// Command-plus can mean something else there, and browsers lay pages out
/// for a narrow screen by themselves.
enum FontZoom {
    static let apps: Set<String> = [
        "com.mitchellh.ghostty",
        "com.apple.Terminal",
        "com.googlecode.iterm2",
        "com.microsoft.VSCode",
        "com.todesktop.230313mzl4w4u92", // Cursor
        "dev.zed.Zed",
    ]
    static let equalKey: CGKeyCode = 0x18 // kVK_ANSI_Equal
    static let minusKey: CGKeyCode = 0x1B // kVK_ANSI_Minus

    static func supports(_ bundleID: String?) -> Bool { bundleID.map(apps.contains) ?? false }

    /// Presses Command-= (steps > 0) or Command-- (steps < 0) for one app only.
    static func press(pid: pid_t, steps: Int) {
        guard steps != 0 else { return }
        let key = steps > 0 ? equalKey : minusKey
        for _ in 0..<abs(steps) {
            for down in [true, false] {
                guard let event = CGEvent(keyboardEventSource: nil, virtualKey: key, keyDown: down) else { continue }
                event.flags = .maskCommand
                event.postToPid(pid)
            }
            Thread.sleep(forTimeInterval: 0.08)
        }
    }
}

/// Extra search text for Chinese names: "备忘录" -> "beiwanglu bwl", so a
/// search can match full pinyin or its initials. Empty for other text.
enum SearchKeys {
    static func pinyin(_ text: String) -> String {
        guard text.unicodeScalars.contains(where: { (0x3400...0x9FFF).contains($0.value) }) else { return "" }
        let latin = NSMutableString(string: text)
        CFStringTransform(latin as CFMutableString, nil, kCFStringTransformMandarinLatin, false)
        CFStringTransform(latin as CFMutableString, nil, kCFStringTransformStripCombiningMarks, false)
        let words = (latin as String).lowercased()
            .split(whereSeparator: { !$0.isLetter && !$0.isNumber })
            .map(String.init)
        guard !words.isEmpty else { return "" }
        let initials = words.compactMap { $0.first.map(String.init) }.joined()
        return words.joined() + " " + initials
    }
}

@MainActor
final class PlatformWindows {
    /// Where a moved window was before, so it can be put back.
    struct Placement: Codable, Equatable {
        var pid: Int32
        var window: UInt32
        var display: String
        var x: Double
        var y: Double
        var width: Double
        var height: Double
        var minimized: Bool
        var fullScreen: Bool
        /// Desktop shift (automatic main display) and main display size when
        /// the frame was recorded; missing in older records means no shift.
        var shiftX: Double?
        var shiftY: Double?
        var mainWidth: Double?
        var mainHeight: Double?
        /// Font steps (Command-plus presses) applied on the phone, undone on Put back.
        var zoom: Int? = nil
        /// Filled the virtual display: switching back to it fits it again.
        var filled: Bool? = nil

        var key: String { PlatformWindows.key(pid: pid, window: window) }
        var frame: CGRect { CGRect(x: x, y: y, width: width, height: height) }

        /// The recorded frame in today's coordinates. When the main display
        /// changed since, a window that was on the main display is put on
        /// today's main display at the same spot (macOS swaps the windows of
        /// the old and new main display, and swaps them back on return);
        /// any other window moves by the difference in shift.
        func restoreFrame(shift: CGPoint) -> CGRect {
            let recorded = CGPoint(x: shiftX ?? 0, y: shiftY ?? 0)
            guard recorded != shift else { return frame }
            let main = CGRect(x: 0, y: 0, width: mainWidth ?? 0, height: mainHeight ?? 0)
            if main.contains(CGPoint(x: frame.midX, y: frame.midY)) { return frame }
            return frame.offsetBy(dx: recorded.x - shift.x, dy: recorded.y - shift.y)
        }
    }

    /// Current desktop shift from the automatic main display (zero when off).
    var currentShift: @MainActor () -> CGPoint = { .zero }

    struct InstalledApp: Sendable {
        var bundleID: String
        var name: String
        var path: String
    }

    private let storeURL: URL
    private let queue = DispatchQueue(label: "com.tailremote.windows", qos: .userInitiated)
    private(set) var placements: [String: Placement] = [:]
    private var installedCache: (apps: [InstalledApp], at: Date)?
    private var installedScan: Task<[InstalledApp], Never>?
    private var iconCache: [String: Data] = [:]

    nonisolated static let appFolders: [String] = [
        "/Applications",
        "/System/Applications",
        "/System/Applications/Utilities",
        (NSHomeDirectory() as NSString).appendingPathComponent("Applications"),
    ]
    nonisolated static let finderPath = "/System/Library/CoreServices/Finder.app"

    init(storeURL: URL = SettingsStore.defaultURL.deletingLastPathComponent().appending(path: "placed-windows.json")) {
        self.storeURL = storeURL
        if let data = try? Data(contentsOf: storeURL),
           let saved = try? JSONDecoder().decode([Placement].self, from: data) {
            placements = Dictionary(saved.map { ($0.key, $0) }, uniquingKeysWith: { first, _ in first })
        }
    }

    nonisolated static func key(pid: Int32, window: UInt32) -> String { "\(pid):\(window)" }

    private func persist() {
        let list = Array(placements.values)
        if list.isEmpty {
            try? FileManager.default.removeItem(at: storeURL)
            return
        }
        guard let data = try? JSONEncoder().encode(list) else { return }
        try? FileManager.default.createDirectory(at: storeURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: storeURL, options: .atomic)
    }

    private func background<T>(_ work: @escaping () -> T) async -> T {
        await withCheckedContinuation { continuation in
            queue.async { continuation.resume(returning: work()) }
        }
    }

    private static let listing: OperationQueue = {
        let queue = OperationQueue()
        queue.name = "TailRemote.windows.listing"
        queue.qualityOfService = .userInitiated
        queue.maxConcurrentOperationCount = 6
        return queue
    }()

    /// Asks several apps at once for their windows; nil from `read` (the app
    /// didn't answer) leaves that app out.
    private func listedWindows(
        of pids: [pid_t], read: @escaping (pid_t) -> [[String: Any]]?
    ) async -> [pid_t: [[String: Any]]] {
        await withCheckedContinuation { continuation in
            let lock = NSLock()
            var result: [pid_t: [[String: Any]]] = [:]
            let done = BlockOperation { continuation.resume(returning: lock.withLock { result }) }
            for pid in pids {
                let ask = BlockOperation {
                    let rows = read(pid)
                    lock.withLock { result[pid] = rows }
                }
                done.addDependency(ask)
                Self.listing.addOperation(ask)
            }
            Self.listing.addOperation(done)
        }
    }

    private func requireTrusted() throws {
        guard AXIsProcessTrusted() else {
            throw PlatformError("TailRemote needs Accessibility access to move windows.", status: 403)
        }
    }

    // MARK: Display geometry

    /// Usable area of a display in global top-left coordinates: the display
    /// minus the menu bar and the Dock.
    /// The display that holds a point in global coordinates, if any.
    static func displayID(containing point: CGPoint) -> CGDirectDisplayID? {
        var id: CGDirectDisplayID = 0
        var count: UInt32 = 0
        guard CGGetDisplaysWithPoint(point, 1, &id, &count) == .success, count > 0 else { return nil }
        return id
    }

    static func usableArea(_ id: CGDirectDisplayID) -> CGRect {
        let bounds = CGDisplayBounds(id)
        guard let screen = NSScreen.screens.first(where: {
            ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == id
        }), let primary = NSScreen.screens.first else { return bounds }
        let visible = screen.visibleFrame
        let flippedY = primary.frame.maxY - visible.maxY
        let area = CGRect(x: visible.minX, y: flippedY, width: visible.width, height: visible.height)
        return area.intersection(bounds).isNull ? bounds : area.intersection(bounds)
    }

    // MARK: Listing

    /// Running regular apps, most recently used first, each with its standard
    /// windows in the current Space and the display each window is on.
    func runningApps(displays: [(key: String, id: CGDirectDisplayID)]) async throws -> [[String: Any]] {
        try requireTrusted()
        let ownPID = ProcessInfo.processInfo.processIdentifier
        let apps = NSWorkspace.shared.runningApplications.filter {
            $0.activationPolicy == .regular && $0.processIdentifier != ownPID && !$0.isTerminated
        }
        let frontPID = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let order = Self.frontToBackOwners()
        let rects: [(String, CGRect)] = displays.map { display -> (String, CGRect) in (display.key, CGDisplayBounds(display.id)) }
        let placed = placements
        let entries: [(pid: pid_t, name: String, bundleID: String)] = apps.map { app -> (pid: pid_t, name: String, bundleID: String) in
            (pid: app.processIdentifier, name: app.localizedName ?? app.bundleIdentifier ?? "App", bundleID: app.bundleIdentifier ?? "")
        }
        // Each app answers for itself, and a busy one only after a while: ask
        // several at once, and not on the queue that moves windows.
        let windowsByPID: [pid_t: [[String: Any]]] = await listedWindows(of: entries.map(\.pid)) { pid in
            guard let windows = WindowAX.windows(pid: pid) else { return nil }
            return windows.compactMap { element -> [String: Any]? in
                guard WindowAX.isStandard(element), let id = WindowAX.windowID(element) else { return nil }
                let frame = WindowAX.frame(element) ?? .zero
                let center = CGPoint(x: frame.midX, y: frame.midY)
                let display = rects.first(where: { $0.1.contains(center) })?.0
                let title = WindowAX.string(element, kAXTitleAttribute) ?? ""
                var row: [String: Any] = [
                    "id": Int(id),
                    "title": title,
                    "pinyin": SearchKeys.pinyin(title),
                    "minimized": WindowAX.flag(element, kAXMinimizedAttribute),
                    "fullScreen": WindowAX.flag(element, WindowAX.fullScreenAttribute),
                    "placed": placed[PlatformWindows.key(pid: pid, window: id)] != nil,
                ]
                if let display { row["display"] = display }
                return row
            }
        }
        // Windows in other Spaces (and full-screen Spaces) are missing from the
        // accessibility list; the window server still knows them. It also knows
        // windows an app keeps hidden: those are left out (see WindowSpaces),
        // and so is any window the app itself doesn't have.
        let offSpace = Self.offSpaceWindows()
        await checkReachable(offSpace.filter { windowsByPID[$0.key] != nil }, listed: windowsByPID)
        var merged = windowsByPID
        for (pid, rows) in offSpace {
            guard var list = merged[pid] else { continue }
            let known = Set(list.compactMap { $0["id"] as? Int })
            for row in rows {
                guard let id = row.id, !known.contains(Int(id)), reachable.lists(id, pid: pid) else { continue }
                let center = CGPoint(x: row.frame.midX, y: row.frame.midY)
                var item: [String: Any] = [
                    "id": Int(id),
                    "title": row.title,
                    "pinyin": SearchKeys.pinyin(row.title),
                    "minimized": false,
                    "fullScreen": false,
                    "otherSpace": true,
                    "placed": placed[PlatformWindows.key(pid: pid, window: id)] != nil,
                ]
                if let display = rects.first(where: { $0.1.contains(center) })?.0 { item["display"] = display }
                list.append(item)
            }
            merged[pid] = list
        }
        let rank: (pid_t) -> Int = { pid in
            if pid == frontPID { return -1 }
            return order.firstIndex(of: pid) ?? Int.max
        }
        return entries
            .sorted { lhs, rhs in
                let l = rank(lhs.pid), r = rank(rhs.pid)
                if l != r { return l < r }
                return lhs.name.localizedStandardCompare(rhs.name) == .orderedAscending
            }
            .map { entry -> [String: Any] in
                [
                    "pid": Int(entry.pid),
                    "name": entry.name,
                    "bundleID": entry.bundleID,
                    "frontmost": entry.pid == frontPID,
                    "pinyin": SearchKeys.pinyin(entry.name),
                    "windows": merged[entry.pid] ?? [],
                    "responding": windowsByPID[entry.pid] != nil,
                ] as [String: Any]
            }
    }

    /// Asks the apps about windows on other Spaces that haven't been seen
    /// before; `reachable` then knows which ones to list.
    private func checkReachable(_ offSpace: [pid_t: [(id: UInt32?, title: String, frame: CGRect)]],
                                listed: [pid_t: [[String: Any]]]) async {
        let now = ProcessInfo.processInfo.systemUptime
        var ask: [pid_t: Set<UInt32>] = [:]
        var keys: Set<String> = []
        for (pid, rows) in offSpace {
            let ids = Set(rows.compactMap(\.id))
            keys.formUnion(ids.map { Self.key(pid: pid, window: $0) })
            let unknown = reachable.unknown(ids.subtracting((listed[pid] ?? []).compactMap { ($0["id"] as? Int).map(UInt32.init) }),
                                            pid: pid, now: now)
            if !unknown.isEmpty { ask[pid] = unknown }
        }
        reachable.keep(keys)
        guard !ask.isEmpty else { return }
        let wanted = ask
        let answers = await listedWindows(of: Array(wanted.keys)) { pid in
            WindowAX.remoteWindows(pid: pid, wanted: wanted[pid] ?? [], seconds: 1.5)?.keys.map { ["id": Int($0)] }
        }
        for (pid, asked) in wanted {
            reachable.note(asked: asked, has: answers[pid].map { Set($0.compactMap { ($0["id"] as? Int).map(UInt32.init) }) },
                           pid: pid, now: now)
        }
    }

    /// Titled normal windows that are not on screen, by owner pid: windows in
    /// other Spaces or full-screen Spaces (and of hidden apps, which the
    /// caller drops because the accessibility list already has them). Windows
    /// an app closed but kept, which are on no Space, are not among them.
    static func offSpaceWindows() -> [pid_t: [(id: UInt32?, title: String, frame: CGRect)]] {
        guard let info = CGWindowListCopyWindowInfo([.optionAll, .excludeDesktopElements], kCGNullWindowID)
            as? [[String: Any]] else { return [:] }
        let shown = WindowSpaces.shown()
        var result: [pid_t: [(id: UInt32?, title: String, frame: CGRect)]] = [:]
        for window in info where (window[kCGWindowLayer as String] as? Int) == 0 {
            if (window[kCGWindowIsOnscreen as String] as? Bool) == true { continue }
            guard let pid = (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  let title = window[kCGWindowName as String] as? String, !title.isEmpty,
                  let boundsDict = window[kCGWindowBounds as String] as? NSDictionary,
                  let frame = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
                  frame.width >= 120, frame.height >= 80 else { continue }
            if let alpha = window[kCGWindowAlpha as String] as? Double, alpha <= 0 { continue }
            let id = (window[kCGWindowNumber as String] as? NSNumber)?.uint32Value
            if let id, !WindowSpaces.isElsewhere(spaces: WindowSpaces.spaces(of: id), shown: shown) { continue }
            result[pid, default: []].append((id: id, title: title, frame: frame))
        }
        return result
    }

    /// Owner pids of on-screen normal windows, front to back, without repeats.
    static func frontToBackOwners() -> [pid_t] {
        guard let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
            as? [[String: Any]] else { return [] }
        var seen = Set<pid_t>()
        var order: [pid_t] = []
        for window in info where (window[kCGWindowLayer as String] as? Int) == 0 {
            guard let pid = (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  seen.insert(pid).inserted else { continue }
            order.append(pid)
        }
        return order
    }

    /// Apps installed in the usual folders (and one level of subfolders), plus
    /// Finder. Read off the main thread: it opens every app's Info.plist, and
    /// input and the picture shouldn't wait for that.
    func installedApps() async -> [InstalledApp] {
        if let cache = installedCache, Date().timeIntervalSince(cache.at) < 60 { return cache.apps }
        if let installedScan { return await installedScan.value }
        let scan = Task.detached(priority: .userInitiated) { Self.scanInstalledApps() }
        installedScan = scan
        let apps = await scan.value
        installedScan = nil
        installedCache = (apps, Date())
        return apps
    }

    nonisolated static func scanInstalledApps() -> [InstalledApp] {
        var found: [String: InstalledApp] = [:]
        let fm = FileManager.default
        func add(_ path: String) {
            guard let bundle = Bundle(path: path), let id = bundle.bundleIdentifier, found[id] == nil else { return }
            let info = bundle.infoDictionary ?? [:]
            if (info["LSUIElement"] as? Bool) == true || (info["LSUIElement"] as? String) == "1" { return }
            if (info["LSBackgroundOnly"] as? Bool) == true { return }
            if id == AppIdentity.bundleIdentifier { return }
            let shown = fm.displayName(atPath: path)
            let name = shown.hasSuffix(".app") ? String(shown.dropLast(4)) : shown
            found[id] = InstalledApp(bundleID: id, name: name, path: path)
        }
        for folder in appFolders {
            guard let items = try? fm.contentsOfDirectory(atPath: folder) else { continue }
            for item in items {
                let path = (folder as NSString).appendingPathComponent(item)
                if item.hasSuffix(".app") {
                    add(path)
                } else if let sub = try? fm.contentsOfDirectory(atPath: path) {
                    for child in sub where child.hasSuffix(".app") {
                        add((path as NSString).appendingPathComponent(child))
                    }
                }
            }
        }
        add(finderPath)
        return found.values.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
    }

    func installedAppsPayload() async -> [[String: Any]] {
        let apps = await installedApps()
        let running = Set(NSWorkspace.shared.runningApplications.compactMap(\.bundleIdentifier))
        return apps.map {
            ["bundleID": $0.bundleID, "name": $0.name, "pinyin": SearchKeys.pinyin($0.name),
             "running": running.contains($0.bundleID)] as [String: Any]
        }
    }

    /// PNG icon for a bundle id, 64 by 64 points.
    func iconPNG(bundleID: String) async -> Data? {
        if let cached = iconCache[bundleID] { return cached }
        let path = await installedApps().first { $0.bundleID == bundleID }?.path
            ?? NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID)?.path
            ?? NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).first?.bundleURL?.path
        guard let path else { return nil }
        let png = await Task.detached(priority: .userInitiated) { Self.drawIcon(path: path) }.value
        if let png { iconCache[bundleID] = png }
        return png
    }

    private nonisolated static func drawIcon(path: String) -> Data? {
        let icon = NSWorkspace.shared.icon(forFile: path)
        let side = 128
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil, pixelsWide: side, pixelsHigh: side, bitsPerSample: 8,
            samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
            bytesPerRow: 0, bitsPerPixel: 0
        ) else { return nil }
        rep.size = NSSize(width: 64, height: 64)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
        icon.draw(in: NSRect(x: 0, y: 0, width: 64, height: 64))
        NSGraphicsContext.restoreGraphicsState()
        return rep.representation(using: .png, properties: [:])
    }

    // MARK: Moving

    /// Moves a window onto `displayID`. fill: take the display's whole usable
    /// area (touch screens); otherwise keep its size and center it.
    func move(pid: Int32, window: UInt32, to displayID: CGDirectDisplayID, displayKey: String, fill: Bool,
              fontSteps: Int = 0) async throws -> [String: Any] {
        try requireTrusted()
        guard !WindowAX.isOwnProcess(pid) else { throw PlatformError("TailRemote's own windows can't be moved.", status: 400) }
        let key = Self.key(pid: pid, window: window)
        let alreadyRecorded = placements[key] != nil
        // Look and remember the original place before changing anything.
        let before: (frame: CGRect, minimized: Bool, fullScreen: Bool)? = await background {
            guard let element = WindowAX.element(pid: pid, window: window), let frame = WindowAX.frame(element) else { return nil }
            return (frame: frame,
                    minimized: WindowAX.flag(element, kAXMinimizedAttribute),
                    fullScreen: WindowAX.flag(element, WindowAX.fullScreenAttribute))
        }
        guard let before else { throw windowGone(pid: pid, window: window) }
        if !alreadyRecorded {
            let shift = currentShift()
            let mainSize = CGDisplayBounds(CGMainDisplayID()).size
            placements[key] = Placement(
                pid: pid, window: window, display: displayKey,
                x: before.frame.minX, y: before.frame.minY, width: before.frame.width, height: before.frame.height,
                minimized: before.minimized, fullScreen: before.fullScreen,
                shiftX: shift.x, shiftY: shift.y, mainWidth: mainSize.width, mainHeight: mainSize.height
            )
            persist()
        } else {
            placements[key]?.display = displayKey
            persist()
        }
        fitBusy = true
        defer { fitBusy = false }
        let placed = await fitOnDisplay(pid: pid, window: window, displayID: displayID, fill: fill, prepare: true)
        if placed != nil { await bringToFront(pid: pid, window: window) }
        guard let placed else {
            if !alreadyRecorded { placements[key] = nil; persist() }
            throw PlatformError("The app did not let TailRemote move that window.", status: 409)
        }
        // Larger text for terminals and code editors on a phone, undone on Put back.
        if !alreadyRecorded, fontSteps != 0,
           FontZoom.supports(NSRunningApplication(processIdentifier: pid)?.bundleIdentifier) {
            let steps = max(-4, min(8, fontSteps))
            _ = await background { () -> Bool in
                FontZoom.press(pid: pid, steps: steps)
                return true
            }
            placements[key]?.zoom = steps
            persist()
        }
        if fill && isVirtualDisplay(displayID) {
            placements[key]?.filled = true
            persist()
            ensureFitWatch()
        }
        let frame: [String: Double] = ["x": placed.minX, "y": placed.minY, "width": placed.width, "height": placed.height]
        return ["pid": Int(pid), "window": Int(window), "display": displayKey, "frame": frame] as [String: Any]
    }

    // MARK: Wider modes

    /// Changes the logical size of a display (the virtual one); set by the host controller.
    var resizeDisplay: @MainActor (CGDirectDisplayID, Int, Int) async -> Bool = { _, _, _ in false }
    /// Whether a display is TailRemote's virtual display; set by the host controller.
    var isVirtualDisplay: @MainActor (CGDirectDisplayID) -> Bool = { _ in false }
    /// The virtual display was widened for a window of this app; base is the size before.
    private var widened: (display: CGDirectDisplayID, base: CGSize, window: String, pid: Int32)?
    /// Dialogs and floating panels larger than the display.
    private var overflow = OverflowWatch()
    /// Widths asked for on the phone, by app.
    private var widenChoices = WidenChoices()
    /// Which windows on other Spaces the apps really have.
    private var reachable = ReachableWindows()
    /// When the app the display was widened for left the front.
    private var leftFrontAt: TimeInterval?

    /// Forget a widened mode, because someone set the display's size directly
    /// (for example the phone refitting after a rotation).
    func clearWidened() {
        widened = nil
        overflow.clear()
        // The display changed size (for example after a rotation): fit the
        // front filled window again on the next look.
        fittedWindow = nil
    }

    /// The narrowest wider mode, in steps of 10 points, that gives the window
    /// `need` times the room it has now; same aspect ratio; at most twice the
    /// base width. Nil when no wider mode is possible.
    static func widerMode(current: CGSize, base: CGSize?, need: CGFloat) -> (width: Int, height: Int)? {
        guard current.width > 0, current.height > 0, need > 1 else { return nil }
        let ratio = current.height / current.width
        let limit = (base ?? current).width * 2
        var width = ((current.width * need * 1.02) / 10).rounded(.up) * 10
        width = min(width, limit, 4096, (4096 / ratio).rounded(.down))
        width = (width / 2).rounded(.down) * 2
        guard width > current.width + 1 else { return nil }
        let height = ((width * ratio) / 2).rounded() * 2
        return (Int(width), Int(height))
    }

    /// The mode a window with this minimum size needs: the base one when it
    /// fits there, otherwise just wide enough. chrome: what the menu bar and
    /// the Dock take off the display.
    static func mode(for minimum: CGSize?, base: CGSize, chrome: CGSize) -> CGSize {
        let room = CGSize(width: base.width - chrome.width, height: base.height - chrome.height)
        guard let minimum, room.width > 0, room.height > 0,
              minimum.width > room.width + 2 || minimum.height > room.height + 2,
              let wider = widerMode(current: base, base: base,
                                    need: max(minimum.width / room.width, minimum.height / room.height)) else { return base }
        return CGSize(width: wider.width, height: wider.height)
    }

    /// The same shape, `factor` times as wide (at most twice).
    static func mode(factor: Double, base: CGSize) -> CGSize {
        guard factor > 1, let wider = widerMode(current: base, base: base, need: factor / 1.02) else { return base }
        return CGSize(width: wider.width, height: wider.height)
    }

    /// Puts a window on a display and, on the virtual display, picks the
    /// display width it needs, like Snug does each time it shows a window:
    /// the base width, or wider when this app is known not to fit there, or
    /// when that shows after placing the window.
    /// prepare: also take the window out of full screen and un-minimize it.
    /// widen: pick the width although the window isn't filled (mouse mode).
    private func fitOnDisplay(pid: Int32, window: UInt32, displayID: CGDirectDisplayID, fill: Bool,
                              prepare: Bool, widen: Bool = false) async -> CGRect? {
        let key = Self.key(pid: pid, window: window)
        // The display may be in the middle of a size change (the phone refits
        // after a rotation or when its toolbars move).
        var area = Self.screenSettled(displayID) ? Self.usableArea(displayID) : await settledArea(displayID)
        let onVirtual = (fill || widen) && isVirtualDisplay(displayID)
        if onVirtual {
            // One switch, straight to the width this app needs: the base one,
            // the size it was seen to hold (some apps, such as Electron ones,
            // take a smaller size and then grow back a moment later), what a
            // dialog of it needed, or what was asked for on the phone.
            let current = CGDisplayBounds(displayID).size
            let base = widened?.display == displayID ? widened?.base ?? current : current
            let chrome = CGSize(width: max(0, current.width - area.width), height: max(0, current.height - area.height))
            let app = Self.appKey(pid)
            var wanted = Self.mode(for: learnedMinimum[app], base: base, chrome: chrome)
            if let hold = overflow.hold, hold.ofFrontApp, hold.pid == pid {
                let dialog = Self.mode(for: hold.size, base: base, chrome: .zero)
                if dialog.width > wanted.width { wanted = dialog }
            }
            if let factor = widenChoices.factor(app) {
                let asked = Self.mode(factor: factor, base: base)
                if asked.width > wanted.width { wanted = asked }
            }
            if abs(wanted.width - current.width) > 1 || abs(wanted.height - current.height) > 1 {
                if await resizeDisplay(displayID, Int(wanted.width), Int(wanted.height)) {
                    widened = wanted == base ? nil : (display: displayID, base: base, window: key, pid: pid)
                    area = await settledArea(displayID)
                }
            } else if widened != nil {
                widened = wanted == base ? nil : (display: displayID, base: base, window: key, pid: pid)
            }
        }
        let firstArea = area
        // Switching back to a window that already fills the screen (the
        // common case on the virtual display): leave it as it is, so bringing
        // it to the front is all that happens.
        if !prepare, fill {
            let current: CGRect? = await background {
                WindowAX.element(pid: pid, window: window).flatMap { WindowAX.frame($0) }
            }
            if let current, WindowAX.matches(current, firstArea, tolerance: 4) {
                if onVirtual {
                    fittedWindow = key
                    fitted = (key: key, area: firstArea, frame: current, at: ProcessInfo.processInfo.systemUptime, retries: 0)
                }
                return current
            }
        }
        var placed: CGRect? = await background {
            guard let element = WindowAX.element(pid: pid, window: window) else { return nil }
            if prepare {
                WindowAX.setFlag(element, WindowAX.fullScreenAttribute, false, seconds: 3)
                WindowAX.setFlag(element, kAXMinimizedAttribute, false, seconds: 3)
                // Seen from a computer, a window keeps its size: one that is
                // on this display already stays where it is.
                if !fill, let now = WindowAX.frame(element), firstArea.contains(now) { return now }
            }
            return WindowAX.place(element, in: firstArea, fill: fill)
        }
        // The app will not get as small as the screen (its minimum size):
        // switch the virtual display to a wider mode of the same shape, so the
        // window still fits whole and the picture just gets smaller, instead
        // of the window running off the edge. Capped at twice the base width.
        if onVirtual, let now = placed, now.width > area.width + 2 || now.height > area.height + 2 {
            learnMinimum(pid: pid, size: now.size, area: area)
        }
        if onVirtual, let now = placed, now.width > area.width + 2 || now.height > area.height + 2,
           let wider = Self.widerMode(current: CGDisplayBounds(displayID).size, base: widened?.base,
                                      need: max(now.width / area.width, now.height / area.height)) {
            let base = widened?.base ?? CGDisplayBounds(displayID).size
            if await resizeDisplay(displayID, wider.width, wider.height) {
                widened = (display: displayID, base: base, window: key, pid: pid)
                area = await settledArea(displayID)
                let secondArea = area
                placed = await background {
                    guard let element = WindowAX.element(pid: pid, window: window) else { return nil }
                    return WindowAX.place(element, in: secondArea, fill: fill)
                }
            }
        }
        if onVirtual, let placed {
            fittedWindow = key
            fitted = (key: key, area: area, frame: placed, at: ProcessInfo.processInfo.systemUptime, retries: 0)
        }
        return placed
    }

    // MARK: Switching between filled windows

    /// Resolves a display key to its id; set by the host controller.
    var resolveDisplay: @MainActor (String) -> CGDirectDisplayID? = { _ in nil }
    /// The filled window the virtual display is currently sized for.
    private var fittedWindow: String?
    /// Smallest size each app was seen to hold on the virtual display, by
    /// bundle ID, for this run: a window that grew back past the display after
    /// being placed gets a wider mode straight away next time.
    private var learnedMinimum: [String: CGSize] = [:]

    private static func appKey(_ pid: Int32) -> String {
        NSRunningApplication(processIdentifier: pid)?.bundleIdentifier ?? "pid:\(pid)"
    }

    /// Only the side that didn't fit is a minimum; the other one is just how
    /// large the window was made (and would be too much with the phone turned).
    private func learnMinimum(pid: Int32, size: CGSize, area: CGRect) {
        let key = Self.appKey(pid)
        let old = learnedMinimum[key] ?? .zero
        learnedMinimum[key] = CGSize(width: size.width > area.width + 2 ? max(old.width, size.width) : old.width,
                                     height: size.height > area.height + 2 ? max(old.height, size.height) : old.height)
    }

    /// What the last fit used and got, to notice when the display changed
    /// size under the window or the app did not take the size.
    private var fitted: (key: String, area: CGRect, frame: CGRect, at: TimeInterval, retries: Int)?
    private var fitTimer: Timer?
    private var fitBusy = false

    /// Watches which window is in front while filled windows are on the
    /// virtual display. When the front window changes to another filled
    /// window (from the app manager, Command-Tab, the Dock or a click), the
    /// display goes back to that window's width and the window is filled
    /// again, so a window that fit the narrow screen never sits small inside
    /// a display widened for a wide app.
    private func ensureFitWatch() {
        guard fitTimer == nil else { return }
        let timer = Timer(timeInterval: 0.5, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in await self?.fitTick() }
        }
        RunLoop.main.add(timer, forMode: .common)
        fitTimer = timer
    }

    /// Touch mode on a phone or tablet: the window in front on the virtual
    /// display is filled even when it was never moved with the app manager
    /// (it was already there, or opened there), the way Snug fills whatever
    /// window is shown on a touch screen. Set by the viewer while it is in
    /// touch mode on the virtual display; nil turns it off.
    /// widenOnly: mouse mode, where windows keep their own size and place; only
    /// one that is larger than the display is made to fit.
    private(set) var autoFit: (key: String, fontSteps: Int, lock: Bool, widenOnly: Bool)?

    /// lock: the viewer asked for a fixed screen size: it keeps the base size
    /// it set and does not refit for toolbars, the keyboard or app switches.
    /// An app that won't get as narrow as the display (its minimum size, for
    /// example Claude) still gets a wider mode that just fits it, like Snug,
    /// and the display goes back to the base size when another app comes to
    /// the front; the viewer leaves those host-side switches alone.
    func setAutoFit(displayKey: String?, fontSteps: Int = 0, lock: Bool = false, widenOnly: Bool = false) {
        autoFit = displayKey.map { (key: $0, fontSteps: fontSteps, lock: lock, widenOnly: widenOnly) }
        if autoFit != nil { ensureFitWatch() }
    }

    /// True while no viewer is connected: windows are left alone then, so
    /// someone at the Mac doesn't have theirs pulled onto the phone's screen
    /// while it is being held for a phone that is away.
    var paused: () -> Bool = { false }

    private func fitTick() async {
        guard autoFit != nil || placements.values.contains(where: { $0.filled == true }) else {
            fitTimer?.invalidate()
            fitTimer = nil
            fittedWindow = nil
            return
        }
        // Never TailRemote's own windows (its window or panel can be in front
        // on the virtual display after a display change).
        guard !paused(), !fitBusy, !followBusy, AXIsProcessTrusted(),
              let front = NSWorkspace.shared.frontmostApplication,
              !WindowAX.isOwnProcess(front.processIdentifier) else { return }
        let pid = front.processIdentifier
        if await watchOverflow(front: pid) { return }
        let now = ProcessInfo.processInfo.systemUptime
        if let wide = widened, wide.pid != pid {
            // An app that comes to the front for a blink isn't leaving.
            let since = leftFrontAt ?? now
            leftFrontAt = since
            guard now - since >= OverflowWatch.grace - 0.1 else { return }
        } else {
            leftFrontAt = nil
        }
        let found: (id: UInt32, frame: CGRect?)? = await background { WindowAX.focusedWindow(pid: pid) }
        guard let focused = found?.id else {
            // Nothing to fit (the desktop, say): only go back to normal. A
            // password prompt or another system panel isn't leaving the app.
            if let wide = widened, wide.pid != pid, front.activationPolicy == .regular { await unwiden(ifFor: nil) }
            return
        }
        let key = Self.key(pid: pid, window: focused)
        if placements[key] == nil, let auto = autoFit, let target = resolveDisplay(auto.key), isVirtualDisplay(target),
           let frame = found?.frame, !fitBusy {
            if auto.widenOnly {
                // Asked to have more room before: as then, it fills the display.
                if widenChoices.factor(Self.appKey(pid)) != nil,
                   CGDisplayBounds(target).contains(CGPoint(x: frame.midX, y: frame.midY)) {
                    _ = try? await move(pid: pid, window: focused, to: target, displayKey: auto.key, fill: true,
                                        fontSteps: auto.fontSteps)
                } else {
                    await fitIfCutOff(pid: pid, window: focused, frame: frame, displayID: target)
                }
                return
            }
            // A window in front that was never placed: take it over and fill
            // it on the virtual display. That covers one already there and
            // one on the Mac's own screen that was brought to the front from
            // the Dock (on the virtual display) or with Command-Tab: the phone
            // is the one in use, so it comes to the phone. It goes back to
            // where it was when the phone leaves.
            _ = try? await move(pid: pid, window: focused, to: target, displayKey: auto.key, fill: true,
                                fontSteps: auto.fontSteps)
            return
        }
        guard let placement = placements[key], placement.filled == true,
              let displayID = resolveDisplay(placement.display), isVirtualDisplay(displayID), !fitBusy else { return }
        var retries = 0
        if key == fittedWindow {
            guard Self.screenSettled(displayID), let last = fitted, last.key == key else { return }
            let area = Self.usableArea(displayID)
            guard Self.needsRefit(last: last, area: area, frame: found?.frame,
                                  now: ProcessInfo.processInfo.systemUptime) else { return }
            // A new display size starts the count again; a fit that didn't take counts up.
            retries = WindowAX.matches(last.area, area) ? last.retries + 1 : 0
            // It grew back past the display after it was placed: that size is
            // what the app holds, so the refit widens the display for it.
            if WindowAX.matches(last.area, area), let frame = found?.frame,
               frame.width > area.width + 4 || frame.height > area.height + 4 {
                learnMinimum(pid: pid, size: frame.size, area: area)
            }
        }
        fitBusy = true
        defer { fitBusy = false }
        _ = await fitOnDisplay(pid: pid, window: focused, displayID: displayID, fill: true, prepare: false)
        if fitted?.key == key { fitted?.retries = retries }
    }

    /// Mouse mode: a front window on the virtual display that is larger than
    /// it is made to fit, the display widened if the app won't get smaller.
    /// Any other window is left as it is.
    private func fitIfCutOff(pid: Int32, window: UInt32, frame: CGRect, displayID: CGDirectDisplayID) async {
        let key = Self.key(pid: pid, window: window)
        guard Self.screenSettled(displayID) else { return }
        if let wide = widened, wide.pid != pid {
            await unwiden(ifFor: nil)
            return // The next look sees what the window does with the normal size.
        }
        let area = Self.usableArea(displayID)
        guard CGDisplayBounds(displayID).contains(CGPoint(x: frame.midX, y: frame.midY)),
              frame.width > area.width + 4 || frame.height > area.height + 4 else { return }
        var tries = 0
        if let last = fitted, last.key == key, WindowAX.matches(last.area, area) {
            guard last.retries < 2 else { return }
            tries = last.retries + 1
            learnMinimum(pid: pid, size: frame.size, area: area)
        }
        fitBusy = true
        defer { fitBusy = false }
        _ = await fitOnDisplay(pid: pid, window: window, displayID: displayID, fill: false, prepare: false, widen: true)
        if fitted?.key == key { fitted?.retries = tries }
    }

    /// Processes whose panels cover whole screens by design.
    private static let screenPanels: Set<String> = [
        "com.apple.dock", "com.apple.notificationcenterui", "com.apple.controlcenter", "com.apple.WindowManager",
        "com.apple.loginwindow", "com.apple.screencaptureui", "com.apple.wallpaper.agent",
    ]

    /// Everything the window server shows, front to back.
    private static func shownWindows() -> [OverflowWatch.Row] {
        let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        return info.compactMap { window in
            guard let id = (window[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                  let pid = (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  let dict = window[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: dict as CFDictionary) else { return nil }
            return .init(id: id, pid: pid, layer: (window[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0,
                         alpha: (window[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1, bounds: bounds)
        }
    }

    /// Widens the display for a dialog or a floating panel that is cut off,
    /// and lets go of it later. True while the front window has to wait.
    private func watchOverflow(front: Int32) async -> Bool {
        guard let key = autoFit?.key ?? widened.flatMap({ _ in placements.values.first { $0.filled == true }?.display }),
              let displayID = resolveDisplay(key), isVirtualDisplay(displayID) else { return false }
        // Changing size right now: look again in a moment.
        guard Self.screenSettled(displayID) else { return overflow.holdsFitting(front: front) }
        let display = CGDisplayBounds(displayID)
        let rows = Self.shownWindows()
        let screens = NSScreen.screens.map(\.frame).filter { $0.size != display.size }
        let ignored: (Int32) -> Bool = { pid in
            if WindowAX.isOwnProcess(pid) { return true }
            guard let bundle = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier else { return true }
            return Self.screenPanels.contains(bundle)
        }
        var standard: Set<UInt32>? = []
        // Asked only when a window of the front app is too large at all.
        if rows.contains(where: { $0.pid == front && ($0.bounds.width > display.width + 4 || $0.bounds.height > display.height + 4) }) {
            standard = await background {
                WindowAX.windows(pid: front).map { Set($0.filter(WindowAX.isStandard).compactMap(WindowAX.windowID)) }
            }
        }
        let found = OverflowWatch.cutOff(rows: rows, display: display, screens: screens, front: front, standard: standard, ignored: ignored)
        switch overflow.next(cutOff: found, rows: rows, front: front, now: ProcessInfo.processInfo.systemUptime) {
        case .none:
            break
        case .widen(let size):
            fitBusy = true
            defer { fitBusy = false }
            await widenForPanel(size: size, displayID: displayID)
        case .release:
            // Straight on to what the front window needs.
            leftFrontAt = 0
            fittedWindow = nil
            if let wide = widened, wide.window == Self.panelKey { widened?.pid = -1 }
        }
        return overflow.holdsFitting(front: front)
    }

    private static let panelKey = "panel"

    private func widenForPanel(size: CGSize, displayID: CGDirectDisplayID) async {
        guard let hold = overflow.hold else { return }
        let current = CGDisplayBounds(displayID).size
        let base = widened?.display == displayID ? widened?.base ?? current : current
        let wanted = Self.mode(for: size, base: base, chrome: .zero)
        guard wanted.width > current.width + 1,
              await resizeDisplay(displayID, Int(wanted.width), Int(wanted.height)) else { return }
        widened = (display: displayID, base: base, window: Self.panelKey, pid: hold.pid)
        let area = await settledArea(displayID)
        // A dialog stays where it was while the display grew around it; put it
        // in the middle. (Sheets and system panels place themselves.)
        guard hold.ofFrontApp else { return }
        let pid = hold.pid, id = hold.id
        _ = await background { () -> Bool in
            guard let element = WindowAX.windows(pid: pid)?.first(where: { WindowAX.windowID($0) == id }),
                  let frame = WindowAX.frame(element), !area.contains(frame) else { return false }
            WindowAX.setPosition(element, CGPoint(x: max(area.minX, area.midX - frame.width / 2),
                                                  y: max(area.minY, area.midY - frame.height / 2)))
            return true
        }
    }

    /// "Widen for this app" on the phone: one step wider for the app in front,
    /// back to normal after the last. The window fills the display, so an app
    /// that hides part of itself when narrow gets the room.
    func widenFront(displayID: CGDirectDisplayID, displayKey: String, fontSteps: Int) async throws -> [String: Any] {
        try requireTrusted()
        guard isVirtualDisplay(displayID) else { throw PlatformError("Only the virtual display can be widened.", status: 409) }
        guard let front = NSWorkspace.shared.frontmostApplication, !WindowAX.isOwnProcess(front.processIdentifier) else {
            throw PlatformError("Open an app window first.", status: 409)
        }
        let pid = front.processIdentifier
        let found: (id: UInt32, frame: CGRect?)? = await background { WindowAX.focusedWindow(pid: pid) }
        guard let window = found?.id else { throw PlatformError("Open an app window first.", status: 409) }
        let app = Self.appKey(pid)
        let current = CGDisplayBounds(displayID).width
        let base = widened?.display == displayID ? widened?.base.width ?? current : current
        let factor = WidenChoices.next(after: max(widenChoices.factor(app) ?? 1, base > 0 ? current / base : 1))
        let before = widenChoices.factor(app)
        widenChoices.set(factor, for: app)
        do {
            _ = try await move(pid: pid, window: window, to: displayID, displayKey: displayKey, fill: true, fontSteps: fontSteps)
        } catch {
            widenChoices.set(before, for: app)
            throw error
        }
        return ["app": front.localizedName ?? app, "wider": factor != nil, "last": factor == WidenChoices.steps.last,
                "width": Int(CGDisplayBounds(displayID).width)]
    }

    /// Whether the window that was fitted needs another fit: the display
    /// changed size since (the phone refit after a rotation, a toolbar moving,
    /// a wider mode being dropped), or, right after the fit, the window did
    /// not end up filling the area (a slow app). A window the app holds above
    /// the area (its minimum size) gets two more tries, then is left alone.
    static func needsRefit(last: (key: String, area: CGRect, frame: CGRect, at: TimeInterval, retries: Int),
                           area: CGRect, frame: CGRect?, now: TimeInterval) -> Bool {
        if !WindowAX.matches(last.area, area) { return true }
        guard last.retries < 2, let frame else { return false }
        let fills = WindowAX.matches(frame, area, tolerance: 4)
        if fills { return false }
        let overflows = frame.width > area.width + 4 || frame.height > area.height + 4 || !area.insetBy(dx: -4, dy: -4).contains(frame)
        // Shortly after the fit, a window that doesn't fill is a fit that didn't take.
        return overflows || now - last.at < 3
    }

    /// Usable area after a mode change, once AppKit reports the same size as
    /// the window server (up to 3 s). A fixed wait could read the old size,
    /// so a window would be sized for the display it had before.
    private func settledArea(_ id: CGDirectDisplayID) async -> CGRect {
        for _ in 0..<60 {
            if Self.screenSettled(id) { break }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
        // The menu bar and Dock move in a moment after the size.
        try? await Task.sleep(nanoseconds: 150_000_000)
        return Self.usableArea(id)
    }

    /// Whether AppKit's idea of the display's size matches the window server's.
    static func screenSettled(_ id: CGDirectDisplayID) -> Bool {
        let bounds = CGDisplayBounds(id)
        guard let screen = NSScreen.screens.first(where: {
            ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == id
        }) else { return false }
        return abs(screen.frame.width - bounds.width) < 1 && abs(screen.frame.height - bounds.height) < 1
    }

    /// Goes back to the base width when the window it was widened for leaves.
    private func unwiden(ifFor key: String?) async {
        guard let wide = widened, key == nil || wide.window == key else { return }
        if await resizeDisplay(wide.display, Int(wide.base.width), Int(wide.base.height)) { widened = nil }
    }

    /// A tapped window the app doesn't have (any more): also keep it off the
    /// list, which the viewer reads again right after this error.
    private func windowGone(pid: Int32, window: UInt32) -> PlatformError {
        reachable.lost(window, pid: pid, now: ProcessInfo.processInfo.systemUptime)
        return PlatformError("That window is no longer available.", status: 404)
    }

    /// Brings a window to the front where it is.
    func focus(pid: Int32, window: UInt32) async throws {
        try requireTrusted()
        let ok: Bool = await background {
            guard let element = WindowAX.element(pid: pid, window: window) else { return false }
            WindowAX.setFlag(element, kAXMinimizedAttribute, false, seconds: 3)
            return true
        }
        guard ok else { throw windowGone(pid: pid, window: window) }
        let key = Self.key(pid: pid, window: window)
        if let placement = placements[key], placement.filled == true,
           let displayID = resolveDisplay(placement.display), isVirtualDisplay(displayID) {
            fitBusy = true
            _ = await fitOnDisplay(pid: pid, window: window, displayID: displayID, fill: true, prepare: false)
            fitBusy = false
        }
        await bringToFront(pid: pid, window: window)
    }

    /// Makes the window the front window of the active app. Tries, in order:
    /// raise plus accessibility "frontmost", then NSRunningApplication, then a
    /// Launch Services reopen (what clicking the Dock icon does). Each step is
    /// checked against the actual frontmost app, and the window is raised
    /// again at the end because activating an app can bring another of its
    /// windows forward.
    func bringToFront(pid: Int32, window: UInt32) async {
        await raiseWindow(pid: pid, window: window)
        _ = await background { () -> Bool in
            WindowAX.makeFrontmost(pid: pid)
            return true
        }
        await raiseWindow(pid: pid, window: window)
        if await isFrontmost(pid) { return }
        let app = NSRunningApplication(processIdentifier: pid)
        app?.activate(options: [.activateAllWindows])
        if await isFrontmost(pid) {
            await raiseWindow(pid: pid, window: window)
            return
        }
        if let url = app?.bundleURL {
            let configuration = NSWorkspace.OpenConfiguration()
            configuration.activates = true
            configuration.createsNewApplicationInstance = false
            _ = try? await NSWorkspace.shared.openApplication(at: url, configuration: configuration)
            _ = await isFrontmost(pid)
            await raiseWindow(pid: pid, window: window)
        }
    }

    private func raiseWindow(pid: Int32, window: UInt32) async {
        _ = await background { () -> Bool in
            guard let element = WindowAX.element(pid: pid, window: window) else { return false }
            WindowAX.raise(element)
            return true
        }
    }

    /// Whether `pid` is the frontmost app after a short wait for activation to land.
    private func isFrontmost(_ pid: Int32) async -> Bool {
        for _ in 0..<4 {
            try? await Task.sleep(nanoseconds: 75_000_000)
            if NSWorkspace.shared.frontmostApplication?.processIdentifier == pid { return true }
        }
        return false
    }

    /// Puts a moved window back. Returns false when it was never moved or is gone.
    @discardableResult
    func restore(pid: Int32, window: UInt32) async -> Bool {
        let key = Self.key(pid: pid, window: window)
        guard let placement = placements[key] else { return false }
        var target = placement.restoreFrame(shift: currentShift())
        // A window that was already on the virtual display when it was taken
        // over (opened there, dragged there, or filled by touch mode) has no
        // place on the Mac to go back to: put it in the middle of the Mac's
        // main screen instead of leaving it on the virtual display.
        if let home = Self.displayID(containing: CGPoint(x: target.midX, y: target.midY)), isVirtualDisplay(home) {
            let main = CGMainDisplayID()
            if !isVirtualDisplay(main) {
                let area = Self.usableArea(main)
                let size = CGSize(width: min(target.width, area.width), height: min(target.height, area.height))
                target = CGRect(x: area.midX - size.width / 2, y: area.midY - size.height / 2,
                                width: size.width, height: size.height).integral
            }
        }
        let zoom = placement.zoom ?? 0
        let done: Bool = await background {
            guard let element = WindowAX.element(pid: pid, window: window) else { return false }
            if zoom != 0 {
                WindowAX.raise(element)
                FontZoom.press(pid: pid, steps: -zoom)
            }
            WindowAX.setPosition(element, target.origin)
            WindowAX.setSize(element, target.size)
            WindowAX.setPosition(element, target.origin)
            return true
        }
        // Right after the displays were rearranged (main display back, a
        // mode change), macOS can still be moving windows to keep them on
        // their screens, or the app takes its time: check the window landed
        // where it was, and set it again if not (a few tries).
        if done {
            for _ in 0..<4 {
                let frame: CGRect? = await background {
                    WindowAX.element(pid: pid, window: window).flatMap { WindowAX.frame($0) }
                }
                guard let frame, !WindowAX.matches(frame, target, tolerance: 8) else { break }
                try? await Task.sleep(nanoseconds: 400_000_000)
                _ = await background { () -> Bool in
                    guard let element = WindowAX.element(pid: pid, window: window) else { return false }
                    WindowAX.setPosition(element, target.origin)
                    WindowAX.setSize(element, target.size)
                    WindowAX.setPosition(element, target.origin)
                    return true
                }
            }
            _ = await background { () -> Bool in
                guard let element = WindowAX.element(pid: pid, window: window) else { return false }
                if placement.fullScreen { WindowAX.setFlag(element, WindowAX.fullScreenAttribute, true, seconds: 3) }
                if placement.minimized { WindowAX.setFlag(element, kAXMinimizedAttribute, true, seconds: 3) }
                return true
            }
        }
        // Gone windows are dropped too: there is nothing left to put back.
        placements[key] = nil
        persist()
        await unwiden(ifFor: key)
        if fittedWindow == key { fittedWindow = nil }
        return done
    }

    /// Puts back every window moved onto `displayKey` (or all, when nil), as
    /// long as `goOn` says so.
    func restoreAll(displayKey: String? = nil, while goOn: @MainActor () -> Bool = { true }) async -> Int {
        let targets = placements.values.filter { displayKey == nil || $0.display == displayKey }
        var count = 0
        for placement in targets {
            guard goOn() else { return count }
            if await restore(pid: placement.pid, window: placement.window) { count += 1 }
        }
        guard goOn() else { return count }
        await unwiden(ifFor: nil)
        return count
    }

    /// Moves every app window still on a virtual display into the middle of
    /// the Mac's main screen (made to fit), for when the phone is gone and
    /// the Mac is taken back: windows that apps opened on the virtual display
    /// while it was the main display, or that were never moved by TailRemote,
    /// have no record to restore from and would otherwise stay on a screen
    /// nobody can see. Only regular apps, never TailRemote's own windows.
    /// Returns how many windows were moved.
    func evacuateVirtualDisplays() async -> Int {
        let main = CGMainDisplayID()
        guard !isVirtualDisplay(main) else { return 0 }
        let area = Self.usableArea(main)
        guard let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
            as? [[String: Any]] else { return 0 }
        let ownPID = ProcessInfo.processInfo.processIdentifier
        var stranded: [(pid: pid_t, window: UInt32, frame: CGRect)] = []
        for window in info where (window[kCGWindowLayer as String] as? Int) == 0 {
            guard let pid = (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, pid != ownPID,
                  let id = (window[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                  let boundsDict = window[kCGWindowBounds as String] as? NSDictionary,
                  let frame = CGRect(dictionaryRepresentation: boundsDict as CFDictionary),
                  frame.width >= 80, frame.height >= 60,
                  let home = Self.displayID(containing: CGPoint(x: frame.midX, y: frame.midY)),
                  isVirtualDisplay(home),
                  NSRunningApplication(processIdentifier: pid)?.activationPolicy == .regular else { continue }
            stranded.append((pid: pid, window: id, frame: frame))
        }
        var moved = 0
        for item in stranded {
            let size = CGSize(width: min(item.frame.width, area.width), height: min(item.frame.height, area.height))
            let target = CGRect(x: area.midX - size.width / 2, y: area.midY - size.height / 2,
                                width: size.width, height: size.height).integral
            let done: Bool = await background {
                guard let element = WindowAX.element(pid: item.pid, window: item.window) else { return false }
                WindowAX.setPosition(element, target.origin)
                WindowAX.setSize(element, target.size)
                WindowAX.setPosition(element, target.origin)
                return true
            }
            if done { moved += 1 }
        }
        return moved
    }

    /// Drops records of windows whose app has quit.
    func pruneQuitApps() {
        let alive = Set(NSWorkspace.shared.runningApplications.map(\.processIdentifier))
        let before = placements.count
        placements = placements.filter { alive.contains($0.value.pid) }
        if placements.count != before { persist() }
    }

    // MARK: Following new windows

    /// Where new windows follow to while following is on.
    struct FollowTarget: Equatable {
        var displayID: CGDirectDisplayID
        var key: String
        var fill: Bool
        var fontSteps: Int = 0
    }

    private(set) var follow: FollowTarget?
    private var followTimer: Timer?
    private var followSeen: [pid_t: Set<UInt32>] = [:]
    private var lastFocus: (pid: pid_t, window: UInt32, onTarget: Bool)?
    private var followBusy = false

    /// Turns following on (a target) or off (nil). While on, a new window that
    /// an app opens from a window on the target display is moved there too,
    /// like a link or a picture opened from a window on the phone.
    func setFollow(_ target: FollowTarget?) {
        follow = target
        followSeen = [:]
        lastFocus = nil
        followTimer?.invalidate()
        followTimer = nil
        guard target != nil else { return }
        let timer = Timer(timeInterval: 0.5, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in await self?.followTick() }
        }
        RunLoop.main.add(timer, forMode: .common)
        followTimer = timer
    }

    /// One look at the front app: the rule is that a window that was never
    /// seen before, which takes focus right after a window of the same app
    /// that sits on the target display, follows it there.
    private func followTick() async {
        guard let target = follow, !paused(), !followBusy, AXIsProcessTrusted(),
              let front = NSWorkspace.shared.frontmostApplication,
              front.processIdentifier != ProcessInfo.processInfo.processIdentifier else { return }
        followBusy = true
        defer { followBusy = false }
        let pid = front.processIdentifier
        let area = CGDisplayBounds(target.displayID)
        let snapshot: (focused: UInt32?, onTarget: Bool, ids: Set<UInt32>) = await background {
            let app = WindowAX.application(pid)
            var focusedID: UInt32?
            var onTarget = false
            if let value = WindowAX.attribute(app, kAXFocusedWindowAttribute),
               CFGetTypeID(value) == AXUIElementGetTypeID() {
                let element = value as! AXUIElement
                AXUIElementSetMessagingTimeout(element, WindowAX.timeout)
                if WindowAX.isStandard(element) {
                    focusedID = WindowAX.windowID(element)
                    if let frame = WindowAX.frame(element) {
                        onTarget = area.contains(CGPoint(x: frame.midX, y: frame.midY))
                    }
                }
            }
            let ids = Set((WindowAX.windows(pid: pid) ?? []).filter(WindowAX.isStandard).compactMap(WindowAX.windowID))
            return (focused: focusedID, onTarget: onTarget, ids: ids)
        }
        guard follow == target else { return }
        let seen = followSeen[pid]
        followSeen[pid] = (seen ?? []).union(snapshot.ids)
        guard let focused = snapshot.focused else { return }
        let previous = lastFocus
        lastFocus = (pid: pid, window: focused, onTarget: snapshot.onTarget)
        // The first look at an app only learns its windows.
        guard let seen, let previous, previous.pid == pid, previous.window != focused,
              previous.onTarget, !snapshot.onTarget, !seen.contains(focused) else { return }
        if (try? await move(pid: pid, window: focused, to: target.displayID, displayKey: target.key,
                             fill: target.fill, fontSteps: target.fontSteps)) != nil {
            lastFocus = (pid: pid, window: focused, onTarget: true)
        }
    }

    // MARK: Opening

    /// Opens an app and puts its window on `displayID`: a new window when one
    /// appears, otherwise the app's front window. Waits up to 30 seconds for
    /// a launching app and 10 seconds for one already running.
    func open(bundleID: String, to displayID: CGDirectDisplayID, displayKey: String, fill: Bool,
              fontSteps: Int = 0) async throws -> [String: Any] {
        try requireTrusted()
        guard let url = await installedApps().first(where: { $0.bundleID == bundleID }).map({ URL(fileURLWithPath: $0.path) })
                ?? NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID) else {
            throw PlatformError("That app is not installed.", status: 404)
        }
        let runningBefore = NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).first
        var known = Set<UInt32>()
        if let pid = runningBefore?.processIdentifier {
            known = await background {
                Set((WindowAX.windows(pid: pid) ?? []).filter(WindowAX.isStandard).compactMap(WindowAX.windowID))
            }
        }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = true
        let app: NSRunningApplication
        do {
            app = try await NSWorkspace.shared.openApplication(at: url, configuration: configuration)
        } catch {
            throw PlatformError("Could not open the app: \(error.localizedDescription)", status: 500)
        }
        let pid = app.processIdentifier
        let deadline = Date().addingTimeInterval(runningBefore == nil ? 30 : 10)
        let knownIDs = known
        var fallback: UInt32?
        while Date() < deadline {
            let found: (new: UInt32?, front: UInt32?) = await background {
                let windows = (WindowAX.windows(pid: pid) ?? []).filter(WindowAX.isStandard)
                let ids = windows.compactMap(WindowAX.windowID)
                return (new: ids.first(where: { !knownIDs.contains($0) }), front: ids.first)
            }
            if let window = found.new {
                return try await move(pid: pid, window: window, to: displayID, displayKey: displayKey, fill: fill, fontSteps: fontSteps)
                    .merging(["opened": true]) { current, _ in current }
            }
            fallback = found.front
            // A running app that reopened without a new window: use its front one.
            if runningBefore != nil, fallback != nil, Date() > deadline.addingTimeInterval(-8) { break }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        if let window = fallback {
            return try await move(pid: pid, window: window, to: displayID, displayKey: displayKey, fill: fill, fontSteps: fontSteps)
                .merging(["opened": true]) { current, _ in current }
        }
        return ["pid": Int(pid), "opened": true, "window": NSNull()] as [String: Any]
    }
}
