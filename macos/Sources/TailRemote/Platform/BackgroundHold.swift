import Foundation

/// "Keep the layout while the phone is in the background": when the viewer's
/// page said it went to the background and then the connection went silent,
/// the phone may only be frozen by the system, so the Mac keeps the cover,
/// the main display, display sizes and window layout as they are for a few
/// minutes. If it does not come back by then, the page was most likely
/// killed, and everything is put back. On by default, 3 minutes; stored in
/// settings.json.
@MainActor
enum BackgroundHold {
    static let enabledKey = "backgroundHold"
    static let minutesKey = "backgroundHoldMinutes"
    static let defaultMinutes = 3
    static let allowedMinutes = [1, 3, 5, 10, 30]

    static var enabled: Bool {
        (SettingsStore.readDictionary()[enabledKey] as? Bool) ?? true
    }

    static var minutes: Int {
        let stored = SettingsStore.readDictionary()[minutesKey] as? Int
        return stored.flatMap { allowedMinutes.contains($0) ? $0 : nil } ?? defaultMinutes
    }

    static func set(enabled: Bool?, minutes: Int?) throws {
        if let minutes, !allowedMinutes.contains(minutes) {
            throw PlatformError("Minutes must be one of \(allowedMinutes.map(String.init).joined(separator: ", ")).", status: 400)
        }
        try SettingsStore.update { root in
            if let enabled { root[enabledKey] = enabled }
            if let minutes { root[minutesKey] = minutes }
        }
    }

    static var statusPayload: [String: Any] {
        ["enabled": enabled, "minutes": minutes, "choices": allowedMinutes]
    }
}
