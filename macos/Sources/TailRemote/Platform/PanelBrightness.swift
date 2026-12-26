import Foundation

/// The brightness the built-in screen goes back to after the cover
/// (PlatformHostBlank) dimmed it.
///
/// A viewer connecting often wakes the Mac's screen, and the cover starts
/// within a tenth of a second of that. macOS brings the old brightness back
/// only after it, so the first reading can be 0 or somewhere on the way up.
/// Before 2.5.3 that reading was taken as it was: with 0 nothing was noted,
/// the screen was still dimmed two seconds later, and disconnecting had
/// nothing to put back. Now the screen is dimmed only once its brightness has
/// held still for a moment. The black cover is up meanwhile.
struct PanelBrightness {
    /// How long the reading has to hold still.
    static let settle: TimeInterval = 1
    /// Taken as it is after this long, for a room whose light keeps changing.
    static let longest: TimeInterval = 5
    private static let same: Float = 0.03

    private(set) var original: Float?
    private var steady: (level: Float, since: TimeInterval)?
    private var firstSeen: TimeInterval?

    init(original: Float? = nil) { self.original = original }

    /// A level was read, but hasn't held still long enough yet.
    var settling: Bool { original == nil && steady != nil }

    /// Takes a reading (nil while the screen sleeps). True once the original
    /// brightness is known, which is when the screen may be dimmed.
    mutating func note(_ level: Float?, now: TimeInterval) -> Bool {
        if original != nil { return true }
        guard let level, level > 0 else {
            steady = nil
            firstSeen = nil
            return false
        }
        let first = firstSeen ?? now
        firstSeen = first
        if let steady, abs(steady.level - level) < Self.same {
            guard now - steady.since >= Self.settle || now - first >= Self.longest else { return false }
        } else {
            steady = (level, now)
            guard now - first >= Self.longest else { return false }
        }
        original = level
        return true
    }
}

/// A screen on its way back to its old brightness. Setting it once isn't
/// enough: the screen may be asleep or away (lid closed), or macOS may be
/// rearranging the displays at that moment and drop the change.
struct PanelRestore: Equatable {
    static let retries: [Double] = [0.3, 0.7, 1.5, 3, 5, 10, 20]
    /// Looked at again for this long even when it took at once.
    static let watch: TimeInterval = 2.4

    let target: Float
    /// What the cover had dimmed it to.
    let dimmed: Float

    /// Back, or lit by someone or something else since (then it's left alone).
    func isDone(_ reading: Float?) -> Bool {
        guard let reading else { return false }
        return reading >= target - 0.02 || reading > dimmed + 0.02
    }
}
