import CoreGraphics
import Foundation

/// Which desktops (Spaces) windows are on, asked from the window server.
///
/// Apps keep windows they closed or haven't shown yet. The window server
/// still lists those, with a title and a size, exactly like a window on
/// another desktop, but they are on no desktop at all, or on one that is
/// being shown right now without them. The calls are the ones window
/// switchers use; they are looked up at run time, so a macOS without them
/// only loses this check.
enum WindowSpaces {
    private typealias Connection = @convention(c) () -> Int32
    private typealias SpacesForWindows = @convention(c) (Int32, Int32, CFArray) -> Unmanaged<CFArray>?
    private typealias DisplaySpaces = @convention(c) (Int32) -> Unmanaged<CFArray>?

    private static func symbol<T>(_ name: String, _: T.Type) -> T? {
        // RTLD_DEFAULT: any library already loaded (SkyLight comes with AppKit).
        guard let address = dlsym(UnsafeMutableRawPointer(bitPattern: -2), name) else { return nil }
        return unsafeBitCast(address, to: T.self)
    }

    private static let connection = symbol("CGSMainConnectionID", Connection.self)
    private static let spacesForWindows = symbol("CGSCopySpacesForWindows", SpacesForWindows.self)
    private static let displaySpaces = symbol("CGSCopyManagedDisplaySpaces", DisplaySpaces.self)

    /// The desktops on show now, one per display (one for all of them when
    /// displays share desktops); nil when macOS doesn't say.
    static func shown() -> Set<UInt64>? {
        guard let connection, let displaySpaces,
              let displays = displaySpaces(connection())?.takeRetainedValue() as? [[String: Any]] else { return nil }
        let ids = displays.compactMap { (($0["Current Space"] as? [String: Any])?["id64"] as? NSNumber)?.uint64Value }
        return ids.isEmpty ? nil : Set(ids)
    }

    /// The desktops a window is on (none for a window that isn't shown
    /// anywhere); nil when macOS doesn't say.
    static func spaces(of window: UInt32) -> Set<UInt64>? {
        guard let connection, let spacesForWindows,
              // 7: current, other and full-screen desktops.
              let ids = spacesForWindows(connection(), 7, [NSNumber(value: window)] as CFArray)?
                .takeRetainedValue() as? [NSNumber] else { return nil }
        return Set(ids.map(\.uint64Value))
    }

    /// Whether a window that is not on screen is really on another desktop:
    /// on at least one, and on none that is being shown. Unknown counts as yes.
    static func isElsewhere(spaces: Set<UInt64>?, shown: Set<UInt64>?) -> Bool {
        guard let spaces, let shown else { return true }
        return !spaces.isEmpty && spaces.isDisjoint(with: shown)
    }
}

/// Remembers which windows on other desktops an app really has, so that the
/// list only shows windows that a tap can bring forward. Finding one means
/// asking the app about up to a thousand elements, so the answer is kept.
struct ReachableWindows {
    /// How long "the app has no such window" is believed before asking again.
    static let recheck: TimeInterval = 60
    private var found: Set<String> = []
    private var missing: [String: TimeInterval] = [:]

    /// Windows of this app that have to be asked about.
    func unknown(_ windows: Set<UInt32>, pid: Int32, now: TimeInterval) -> Set<UInt32> {
        windows.filter { id in
            let key = "\(pid):\(id)"
            if found.contains(key) { return false }
            return missing[key].map { now - $0 >= Self.recheck } ?? true
        }
    }

    /// The app's answer: which of `asked` it has. nil (it didn't answer in
    /// time) settles nothing.
    mutating func note(asked: Set<UInt32>, has: Set<UInt32>?, pid: Int32, now: TimeInterval) {
        guard let has else { return }
        for id in asked {
            let key = "\(pid):\(id)"
            if has.contains(id) { found.insert(key); missing[key] = nil } else { missing[key] = now }
        }
    }

    /// Whether to list the window: not when the app said it has none such.
    func lists(_ window: UInt32, pid: Int32) -> Bool { missing["\(pid):\(window)"] == nil }

    /// A window that turned out to be gone when it was tapped.
    mutating func lost(_ window: UInt32, pid: Int32, now: TimeInterval) {
        let key = "\(pid):\(window)"
        found.remove(key)
        missing[key] = now
    }

    /// Drops what is known about windows that no longer exist.
    mutating func keep(_ keys: Set<String>) {
        found.formIntersection(keys)
        missing = missing.filter { keys.contains($0.key) }
    }
}
