import CoreGraphics
import Foundation

/// Notices windows the phone sees cut off because they are larger than the
/// virtual display and can't be made to fit, other than the front app's
/// normal windows (those are fitted by PlatformWindows):
/// - dialogs, sheets and panels of the front app;
/// - panels floating over it that belong to another process, like the
///   system's Apps launcher (drawn by Siri, 844 points wide on macOS 27), which
///   never becomes the front app.
/// It says when to widen the display for one, and when to go back.
struct OverflowWatch {
    struct Row: Equatable {
        var id: UInt32
        var pid: Int32
        var layer: Int
        var alpha: Double
        var bounds: CGRect
    }

    enum Step: Equatable {
        case none
        case widen(CGSize)
        case release
    }

    /// What the display is being kept wide for.
    struct Hold: Equatable {
        var pid: Int32
        var id: UInt32
        var size: CGSize
        /// Belongs to the front app: kept until that app leaves the front, so
        /// going through its dialogs doesn't change the size each time.
        var ofFrontApp: Bool
        /// The app in front when it began.
        var front: Int32?
        var since: TimeInterval
        var lastSeen: TimeInterval
        var visible: Bool
    }

    private(set) var hold: Hold?
    private var candidate: Row?

    /// Back to normal this long after it is gone.
    static let grace: TimeInterval = 1
    /// A panel that closed right after the display changed size was most
    /// likely closed by that: leave time to open it again.
    static let reopenWindow: TimeInterval = 2.5
    static let reopenGrace: TimeInterval = 8

    /// The largest window on `display` that is cut off, or nil. standard: the
    /// front app's normal windows (nil when the app didn't say: then its
    /// windows on the normal layer are left out). ignored: processes whose
    /// panels cover whole screens by design (Dock, Notification Center).
    static func cutOff(rows: [Row], display: CGRect, screens: [CGRect], front: Int32?, standard: Set<UInt32>?,
                       ignored: (Int32) -> Bool) -> Row? {
        rows.filter { row in
            let size = row.bounds.size
            guard row.alpha >= 0.9, (0..<100).contains(row.layer),
                  size.width > display.width + 4 || size.height > display.height + 4,
                  display.contains(CGPoint(x: row.bounds.midX, y: row.bounds.midY)),
                  // Drawn over a whole (other) screen: not something to read.
                  !screens.contains(where: { abs($0.width - size.width) <= 2 && abs($0.height - size.height) <= 60 }),
                  !ignored(row.pid) else { return false }
            if row.pid == front {
                guard let standard else { return row.layer > 0 }
                return !standard.contains(row.id)
            }
            // Someone else's window counts when it floats in the middle, like
            // a launcher does; not one that is only passing over the edge.
            return row.layer > 0 && abs(row.bounds.midX - display.midX) <= display.width * 0.1
        }
        .max { $0.bounds.width * $0.bounds.height < $1.bounds.width * $1.bounds.height }
    }

    /// One look, about every half second. rows: everything on screen.
    mutating func next(cutOff row: Row?, rows: [Row], front: Int32?, now: TimeInterval) -> Step {
        // Twice the same size: panels are drawn larger while they open.
        let steady = row.map { row in candidate.map { $0.id == row.id && $0.bounds.size == row.bounds.size } ?? false } ?? false
        candidate = row
        if let row, steady, isNew(row) {
            hold = Hold(pid: row.pid, id: row.id, size: row.bounds.size, ofFrontApp: row.pid == front, front: front,
                        since: now, lastSeen: now, visible: true)
            return .widen(row.bounds.size)
        }
        guard var current = hold else { return .none }
        current.visible = rows.contains {
            $0.pid == current.pid && $0.alpha >= 0.9 &&
                ($0.id == current.id || ($0.layer > 0 && abs($0.bounds.width - current.size.width) <= 40))
        }
        if current.visible || (current.ofFrontApp && current.pid == front) {
            current.lastSeen = now
            hold = current
            return .none
        }
        hold = current
        let closedByChange = current.lastSeen - current.since < Self.reopenWindow
        // Another app came to the front: whatever was open is done with.
        let grace = closedByChange && front == current.front ? Self.reopenGrace : Self.grace
        guard now - current.lastSeen >= grace else { return .none }
        hold = nil
        return .release
    }

    /// The size was set for something else (the phone was turned).
    mutating func clear() {
        hold = nil
        candidate = nil
    }

    private func isNew(_ row: Row) -> Bool {
        guard let hold, hold.pid == row.pid else { return true }
        return row.bounds.width > hold.size.width + 4 || row.bounds.height > hold.size.height + 4
    }

    /// Whether the front window has to wait with being fitted: the panel is
    /// still open over it, or may be opened again in a moment.
    func holdsFitting(front: Int32?) -> Bool {
        guard let hold else { return false }
        return hold.visible || (!hold.ofFrontApp && hold.front == front)
    }
}

/// How much wider the user asked the display to be for an app ("Widen for this
/// app" on the phone), by bundle ID; kept for the next time. For apps whose
/// window takes the narrow size but whose content is then cut off, which can't
/// be seen from outside.
struct WidenChoices {
    static let steps: [Double] = [1.25, 1.5, 2]
    static let key = "WidenedApps"
    private let defaults: UserDefaults
    private var factors: [String: Double]

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        factors = defaults.dictionary(forKey: Self.key) as? [String: Double] ?? [:]
    }

    func factor(_ app: String) -> Double? { factors[app] }

    /// The next step up from how wide it is now, or back to normal (nil) after the last.
    static func next(after current: Double) -> Double? { steps.first { $0 > current + 0.02 } }

    mutating func set(_ factor: Double?, for app: String) {
        factors[app] = factor
        defaults.set(factors, forKey: Self.key)
    }
}
