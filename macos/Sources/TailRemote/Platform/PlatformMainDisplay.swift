import AppKit

// Optional: make the virtual display the main display while someone views
// it, and give the main display back to the Mac's own screen after the last
// viewer leaves. Off by default; stored as "autoMainDisplay" in settings.json.
//
// The main display is whichever display sits at the origin, so switching
// shifts every display so the target lands at (0, 0); switching back puts the
// saved origins back. macOS then moves the menu bar, Dock, new windows and the
// login window with it, and swaps the windows of the old and new main display.
// The changes are for this login session only, so if TailRemote crashes the
// virtual display goes away and macOS falls back to the Mac's own screen.
// The idea follows Snug's "set as main display" (https://github.com/zephyr4123/snug,
// MIT License); no Snug code is copied.
@MainActor
final class PlatformMainDisplay {
    static let settingKey = "autoMainDisplay"

    private(set) var enabled: Bool
    /// Origins of every display before the switch (main display at zero).
    private var saved: [CGDirectDisplayID: CGPoint]?
    private(set) var switchedTo: CGDirectDisplayID?
    private var revertTask: Task<Void, Never>?
    /// Wait this long after the last viewer leaves, so a short network drop
    /// does not switch back and forth.
    var revertDelay: Duration = .seconds(15)

    init() {
        enabled = (SettingsStore.readDictionary()[Self.settingKey] as? Bool) == true
    }

    func setEnabled(_ on: Bool) {
        enabled = on
        try? SettingsStore.update { root in
            if on { root[Self.settingKey] = true } else { root.removeValue(forKey: Self.settingKey) }
        }
        if !on { revertNow() }
    }

    /// How far the desktop is shifted right now: the target's origin before
    /// the switch, or zero when nothing is switched.
    var shift: CGPoint {
        guard let target = switchedTo, let origin = saved?[target] else { return .zero }
        return origin
    }

    /// Size of the display that was main when the current coordinates were
    /// taken: the original main when not switched, the target when switched.
    var mainSize: CGSize {
        CGDisplayBounds(CGMainDisplayID()).size
    }

    /// Called whenever who views which display changes. viewed: the virtual
    /// display when at least one viewer is on it, otherwise nil.
    func update(viewedVirtual viewed: CGDirectDisplayID?) {
        if let viewed, enabled {
            revertTask?.cancel()
            revertTask = nil
            if switchedTo != viewed && CGMainDisplayID() != viewed { makeMain(viewed) }
            return
        }
        guard switchedTo != nil, revertTask == nil else { return }
        let delay = revertDelay
        revertTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: delay)
            guard let self, !Task.isCancelled else { return }
            self.revertTask = nil
            self.revertNow()
        }
    }

    /// Calls off a switch back that is still waiting (the viewer is reconnecting).
    func cancelRevert() {
        revertTask?.cancel()
        revertTask = nil
    }

    private static func displays() -> [CGDirectDisplayID] {
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return [] }
        // Mirrored displays follow their master; moving them would break the mirror.
        return Array(ids.prefix(Int(count))).filter { CGDisplayMirrorsDisplay($0) == kCGNullDirectDisplay }
    }

    private func makeMain(_ id: CGDirectDisplayID) {
        let ids = Self.displays()
        let origins = Dictionary(uniqueKeysWithValues: ids.map { ($0, CGDisplayBounds($0).origin) })
        guard let target = origins[id] else { return }
        if saved == nil { saved = origins }
        let shifted = origins.mapValues { CGPoint(x: $0.x - target.x, y: $0.y - target.y) }
        if Self.apply(shifted) { switchedTo = id }
    }

    /// Gives the main display back now (also on quit and when the virtual
    /// display is removed).
    func revertNow() {
        revertTask?.cancel()
        revertTask = nil
        defer { switchedTo = nil }
        guard let saved else { return }
        let online = Set(Self.displays())
        let targets = saved.filter { online.contains($0.key) }
        // Keep the record when macOS refuses, so a later try can still restore.
        if targets.isEmpty || Self.apply(targets) { self.saved = nil }
    }

    @discardableResult
    private static func apply(_ origins: [CGDirectDisplayID: CGPoint]) -> Bool {
        var config: CGDisplayConfigRef?
        guard CGBeginDisplayConfiguration(&config) == .success else { return false }
        for (id, origin) in origins {
            CGConfigureDisplayOrigin(config, id, Int32(origin.x.rounded()), Int32(origin.y.rounded()))
        }
        return CGCompleteDisplayConfiguration(config, .forSession) == .success
    }

    var statusPayload: [String: Any] {
        ["enabled": enabled, "switched": switchedTo != nil]
    }
}
