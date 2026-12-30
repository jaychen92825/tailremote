import Foundation

/// Who operates this Mac when several devices are connected to it: one of
/// them, while the others watch. A device that wants to operate asks, and the
/// one that does hands it over or says no; without an answer it is handed over
/// after a few seconds, because nobody may be sitting there.
///
/// Knows devices by a key only (see MediaEngine.deviceKey); a device can have
/// several sessions, for two displays say.
@MainActor
final class ControlDesk {
    struct Device {
        /// Names the device to the others. Not its key, which would let
        /// another one pass for it.
        let id = UUID().uuidString
        var name: String?
        /// Where its requests come from.
        var addresses: Set<String>
    }

    enum Leaving { case finished, background, lost }
    /// What a device that asked is told, besides who operates now.
    enum Reply: String { case declined, busy }

    static let maxDevices = 3
    var askTime: Duration = .seconds(10)
    /// How long the role is kept for a device whose connection broke, and for
    /// one whose page went to the background and was then cut off.
    var lostGrace: Duration = .seconds(30)
    var backgroundGrace: Duration = .seconds(180)
    /// A device that only watched and comes back by itself this soon goes on
    /// watching, even when it could operate.
    var watcherMemory: Duration = .seconds(600)

    /// Nobody looks at this device's picture: it sleeps or is in the background.
    var isIdle: (_ key: String) -> Bool = { _ in false }
    var onChange: () -> Void = {}
    var onReply: (_ key: String, _ reply: Reply) -> Void = { _, _ in }

    private(set) var devices: [String: Device] = [:]
    private(set) var operating: String?
    private(set) var asking: (key: String, until: ContinuousClock.Instant)?
    /// Set while the operating device is away: its connection is gone and it
    /// may come back.
    private var away: (idle: Bool, addresses: Set<String>, timer: Task<Void, Never>)?
    private var watched: [String: ContinuousClock.Instant] = [:]
    private var askTimer: Task<Void, Never>?

    /// Nobody would be interrupted if another device operated now.
    var isFree: Bool {
        guard let operating else { return true }
        return away?.idle ?? isIdle(operating)
    }

    func isFull(for key: String) -> Bool { devices[key] == nil && devices.count >= Self.maxDevices }

    /// The device that gives way to a new one when there are too many: one
    /// nobody looks at, so that a forgotten page can't keep anybody out.
    var spare: String? {
        let idle = devices.keys.filter(isIdle)
        return idle.first { $0 != operating } ?? idle.first
    }

    /// A device connected, or opened another session.
    func arrive(_ key: String, name: String?, addresses: Set<String>) {
        if devices[key] == nil { devices[key] = Device(name: name, addresses: addresses) }
        devices[key]?.name = name
        devices[key]?.addresses.formUnion(addresses)
        if operating == key {
            endAway()
        } else if operating == nil || (isFree && !hasWatched(key)) {
            return hand(to: key)
        }
        onChange()
    }

    /// The last session of a device ended.
    func leave(_ key: String, _ how: Leaving) {
        guard let device = devices.removeValue(forKey: key) else { return }
        if asking?.key == key { endAsking() }
        if operating == key {
            if how == .finished { return vacate() }
            let grace = how == .background ? backgroundGrace : lostGrace
            away?.timer.cancel()
            away = (how == .background, device.addresses, Task { [weak self] in
                try? await Task.sleep(for: grace)
                if !Task.isCancelled { self?.vacate() }
            })
        } else if how == .finished {
            watched[key] = nil
        } else {
            watched[key] = .now
        }
        onChange()
    }

    /// A watching device wants to operate.
    func ask(_ key: String) {
        guard devices[key] != nil, operating != key else { return }
        if isFree { return hand(to: key) }
        if let asking {
            if asking.key != key { onReply(key, .busy) }
            return
        }
        asking = (key, .now + askTime)
        let time = askTime
        askTimer = Task { [weak self] in
            try? await Task.sleep(for: time)
            if !Task.isCancelled { self?.hand(to: key) }
        }
        onChange()
    }

    func withdraw(_ key: String) {
        guard asking?.key == key else { return }
        endAsking()
        onChange()
    }

    /// The operating device answers the one that asked.
    func answer(_ key: String, handOver: Bool) {
        guard operating == key, let asking else { return }
        if handOver { return hand(to: asking.key) }
        endAsking()
        onReply(asking.key, .declined)
        onChange()
    }

    /// The operating device hands over unasked.
    func give(_ key: String, to id: String) {
        guard operating == key, let next = devices.first(where: { $0.value.id == id })?.key, next != key else { return }
        hand(to: next)
    }

    /// Whether a request from this address may change something on the Mac.
    /// `keys`: the devices that are connected from there. One that isn't yet
    /// may, when it would operate once it is.
    func mayOperate(address: String?, keys: Set<String>) -> Bool {
        guard let operating else { return true }
        if keys.contains(operating) { return true }
        if let address, away?.addresses.contains(address) == true { return true }
        return keys.isEmpty && isFree
    }

    private func hasWatched(_ key: String) -> Bool {
        let now = ContinuousClock.now
        watched = watched.filter { now - $0.value < watcherMemory }
        return watched[key] != nil
    }

    private func hand(to key: String) {
        guard devices[key] != nil else { return }
        // Should it come back by itself later, it doesn't take the role back.
        if let operating, operating != key { watched[operating] = .now }
        watched[key] = nil
        endAsking()
        endAway()
        operating = key
        onChange()
    }

    private func vacate() {
        endAway()
        operating = nil
        if let asking { return hand(to: asking.key) }
        onChange()
    }

    private func endAsking() {
        askTimer?.cancel()
        askTimer = nil
        asking = nil
    }

    private func endAway() {
        away?.timer.cancel()
        away = nil
    }
}
