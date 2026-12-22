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

    static func application(_ pid: pid_t) -> AXUIElement {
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

    static func element(pid: pid_t, window: UInt32) -> AXUIElement? {
        windows(pid: pid)?.first { windowID($0) == window }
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

    /// Moves and resizes `element` into `area` (global, top-left origin).
    /// fill: take the whole area; otherwise keep the size, capped to the
    /// area, and center it. Returns the frame read back.
    static func place(_ element: AXUIElement, in area: CGRect, fill: Bool) -> CGRect? {
        let current = frame(element) ?? area
        let size = fill
            ? area.size
            : CGSize(width: min(current.width, area.width), height: min(current.height, area.height))
        let origin = CGPoint(x: area.midX - size.width / 2, y: area.midY - size.height / 2)
        // Move first so the size is not clamped by the old display, then size,
        // then position again because some apps adjust their origin on resize.
        setPosition(element, CGPoint(x: area.minX, y: area.minY))
        setSize(element, size)
        setPosition(element, origin)
        guard let placed = frame(element) else { return nil }
        // An app with a minimum size larger than the area: keep it on screen,
        // anchored at the area's top-left corner.
        if placed.width > area.width + 2 || placed.height > area.height + 2 {
            setPosition(element, CGPoint(x: area.minX, y: area.minY))
            return frame(element)
        }
        return placed
    }
}

/// Window element -> window server number (private API used by yabai,
/// Rectangle, AltTab and Snug).
@_silgen_name("_AXUIElementGetWindow")
private func _AXUIElementGetWindow(_ element: AXUIElement, _ id: UnsafeMutablePointer<CGWindowID>) -> AXError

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

        var key: String { PlatformWindows.key(pid: pid, window: window) }
        var frame: CGRect { CGRect(x: x, y: y, width: width, height: height) }
    }

    struct InstalledApp {
        var bundleID: String
        var name: String
        var path: String
    }

    private let storeURL: URL
    private let queue = DispatchQueue(label: "com.tailremote.windows", qos: .userInitiated)
    private(set) var placements: [String: Placement] = [:]
    private var installedCache: (apps: [InstalledApp], at: Date)?
    private var iconCache: [String: Data] = [:]

    static let appFolders: [String] = [
        "/Applications",
        "/System/Applications",
        "/System/Applications/Utilities",
        (NSHomeDirectory() as NSString).appendingPathComponent("Applications"),
    ]
    static let finderPath = "/System/Library/CoreServices/Finder.app"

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

    private func requireTrusted() throws {
        guard AXIsProcessTrusted() else {
            throw PlatformError("TailRemote needs Accessibility access to move windows.", status: 403)
        }
    }

    // MARK: Display geometry

    /// Usable area of a display in global top-left coordinates: the display
    /// minus the menu bar and the Dock.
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
        let windowsByPID: [pid_t: [[String: Any]]] = await background {
            var result: [pid_t: [[String: Any]]] = [:]
            for entry in entries {
                guard let windows = WindowAX.windows(pid: entry.pid) else { continue }
                result[entry.pid] = windows.compactMap { element -> [String: Any]? in
                    guard WindowAX.isStandard(element), let id = WindowAX.windowID(element) else { return nil }
                    let frame = WindowAX.frame(element) ?? .zero
                    let center = CGPoint(x: frame.midX, y: frame.midY)
                    let display = rects.first(where: { $0.1.contains(center) })?.0
                    var row: [String: Any] = [
                        "id": Int(id),
                        "title": WindowAX.string(element, kAXTitleAttribute) ?? "",
                        "minimized": WindowAX.flag(element, kAXMinimizedAttribute),
                        "fullScreen": WindowAX.flag(element, WindowAX.fullScreenAttribute),
                        "placed": placed[PlatformWindows.key(pid: entry.pid, window: id)] != nil,
                    ]
                    if let display { row["display"] = display }
                    return row
                }
            }
            return result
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
                    "windows": windowsByPID[entry.pid] ?? [],
                    "responding": windowsByPID[entry.pid] != nil,
                ] as [String: Any]
            }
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

    /// Apps installed in the usual folders (and one level of subfolders), plus Finder.
    func installedApps() -> [InstalledApp] {
        if let cache = installedCache, Date().timeIntervalSince(cache.at) < 60 { return cache.apps }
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
        for folder in Self.appFolders {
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
        add(Self.finderPath)
        let apps = found.values.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
        installedCache = (apps, Date())
        return apps
    }

    func installedAppsPayload() -> [[String: Any]] {
        let running = Set(NSWorkspace.shared.runningApplications.compactMap(\.bundleIdentifier))
        return installedApps().map {
            ["bundleID": $0.bundleID, "name": $0.name, "running": running.contains($0.bundleID)] as [String: Any]
        }
    }

    /// PNG icon for a bundle id, 64 by 64 points.
    func iconPNG(bundleID: String) -> Data? {
        if let cached = iconCache[bundleID] { return cached }
        let path = installedApps().first { $0.bundleID == bundleID }?.path
            ?? NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleID)?.path
            ?? NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).first?.bundleURL?.path
        guard let path else { return nil }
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
        guard let png = rep.representation(using: .png, properties: [:]) else { return nil }
        iconCache[bundleID] = png
        return png
    }

    // MARK: Moving

    /// Moves a window onto `displayID`. fill: take the display's whole usable
    /// area (touch screens); otherwise keep its size and center it.
    func move(pid: Int32, window: UInt32, to displayID: CGDirectDisplayID, displayKey: String, fill: Bool) async throws -> [String: Any] {
        try requireTrusted()
        let area = Self.usableArea(displayID)
        let key = Self.key(pid: pid, window: window)
        let alreadyRecorded = placements[key] != nil
        // Look and remember the original place before changing anything.
        let before: (frame: CGRect, minimized: Bool, fullScreen: Bool)? = await background {
            guard let element = WindowAX.element(pid: pid, window: window), let frame = WindowAX.frame(element) else { return nil }
            return (frame: frame,
                    minimized: WindowAX.flag(element, kAXMinimizedAttribute),
                    fullScreen: WindowAX.flag(element, WindowAX.fullScreenAttribute))
        }
        guard let before else { throw PlatformError("That window is no longer available.", status: 404) }
        if !alreadyRecorded {
            placements[key] = Placement(
                pid: pid, window: window, display: displayKey,
                x: before.frame.minX, y: before.frame.minY, width: before.frame.width, height: before.frame.height,
                minimized: before.minimized, fullScreen: before.fullScreen
            )
            persist()
        } else {
            placements[key]?.display = displayKey
            persist()
        }
        let placed: CGRect? = await background {
            guard let element = WindowAX.element(pid: pid, window: window) else { return nil }
            WindowAX.setFlag(element, WindowAX.fullScreenAttribute, false, seconds: 3)
            WindowAX.setFlag(element, kAXMinimizedAttribute, false, seconds: 3)
            let frame = WindowAX.place(element, in: area, fill: fill)
            WindowAX.raise(element)
            return frame
        }
        NSRunningApplication(processIdentifier: pid)?.activate(options: [])
        guard let placed else {
            if !alreadyRecorded { placements[key] = nil; persist() }
            throw PlatformError("The app did not let TailRemote move that window.", status: 409)
        }
        let frame: [String: Double] = ["x": placed.minX, "y": placed.minY, "width": placed.width, "height": placed.height]
        return ["pid": Int(pid), "window": Int(window), "display": displayKey, "frame": frame] as [String: Any]
    }

    /// Brings a window to the front where it is.
    func focus(pid: Int32, window: UInt32) async throws {
        try requireTrusted()
        let ok: Bool = await background {
            guard let element = WindowAX.element(pid: pid, window: window) else { return false }
            WindowAX.setFlag(element, kAXMinimizedAttribute, false, seconds: 3)
            WindowAX.raise(element)
            return true
        }
        guard ok else { throw PlatformError("That window is no longer available.", status: 404) }
        NSRunningApplication(processIdentifier: pid)?.activate(options: [])
    }

    /// Puts a moved window back. Returns false when it was never moved or is gone.
    @discardableResult
    func restore(pid: Int32, window: UInt32) async -> Bool {
        let key = Self.key(pid: pid, window: window)
        guard let placement = placements[key] else { return false }
        let done: Bool = await background {
            guard let element = WindowAX.element(pid: pid, window: window) else { return false }
            WindowAX.setPosition(element, placement.frame.origin)
            WindowAX.setSize(element, placement.frame.size)
            WindowAX.setPosition(element, placement.frame.origin)
            if placement.fullScreen { WindowAX.setFlag(element, WindowAX.fullScreenAttribute, true, seconds: 3) }
            if placement.minimized { WindowAX.setFlag(element, kAXMinimizedAttribute, true, seconds: 3) }
            return true
        }
        // Gone windows are dropped too: there is nothing left to put back.
        placements[key] = nil
        persist()
        return done
    }

    /// Puts back every window moved onto `displayKey` (or all, when nil).
    func restoreAll(displayKey: String? = nil) async -> Int {
        let targets = placements.values.filter { displayKey == nil || $0.display == displayKey }
        var count = 0
        for placement in targets {
            if await restore(pid: placement.pid, window: placement.window) { count += 1 }
        }
        return count
    }

    /// Drops records of windows whose app has quit.
    func pruneQuitApps() {
        let alive = Set(NSWorkspace.shared.runningApplications.map(\.processIdentifier))
        let before = placements.count
        placements = placements.filter { alive.contains($0.value.pid) }
        if placements.count != before { persist() }
    }

    // MARK: Opening

    /// Opens an app and puts its window on `displayID`: a new window when one
    /// appears, otherwise the app's front window. Waits up to 30 seconds for
    /// a launching app and 10 seconds for one already running.
    func open(bundleID: String, to displayID: CGDirectDisplayID, displayKey: String, fill: Bool) async throws -> [String: Any] {
        try requireTrusted()
        guard let url = installedApps().first(where: { $0.bundleID == bundleID }).map({ URL(fileURLWithPath: $0.path) })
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
                return try await move(pid: pid, window: window, to: displayID, displayKey: displayKey, fill: fill)
                    .merging(["opened": true]) { current, _ in current }
            }
            fallback = found.front
            // A running app that reopened without a new window: use its front one.
            if runningBefore != nil, fallback != nil, Date() > deadline.addingTimeInterval(-8) { break }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        if let window = fallback {
            return try await move(pid: pid, window: window, to: displayID, displayKey: displayKey, fill: fill)
                .merging(["opened": true]) { current, _ in current }
        }
        return ["pid": Int(pid), "opened": true, "window": NSNull()] as [String: Any]
    }
}
