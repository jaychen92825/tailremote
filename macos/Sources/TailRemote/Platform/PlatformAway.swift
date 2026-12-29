import AppKit
import CoreAudio
import IOKit.ps
import IOKit.pwr_mgt

// Three switches for a Mac that is used from somewhere else, all off by
// default and kept in settings.json:
//   - PlatformStayAwake: the Mac doesn't fall asleep by itself while it is
//     plugged in, so a phone can always reach it;
//   - PlatformLockAfter: the Mac locks when remote use ends;
//   - PlatformHostMute: the Mac's own speakers are silent while a viewer is
//     connected; the viewer still hears everything.

private func saveSwitch(_ key: String, _ on: Bool) {
    try? SettingsStore.update { root in
        if on { root[key] = true } else { root.removeValue(forKey: key) }
    }
}

private func savedSwitch(_ key: String) -> Bool {
    (SettingsStore.readDictionary()[key] as? Bool) == true
}

// MARK: - Awake while plugged in

/// Only idle sleep is held off, and only on the power adapter: the display
/// still turns off, and closing the lid or choosing Sleep still puts the Mac
/// to sleep.
@MainActor
final class PlatformStayAwake {
    nonisolated static let settingKey = "stayAwakeOnPower"

    struct System {
        var onPower: @MainActor () -> Bool = { PlatformStayAwake.isOnPower() }
        var hold: @MainActor () -> IOPMAssertionID? = {
            var id = IOPMAssertionID(kIOPMNullAssertionID)
            let made = IOPMAssertionCreateWithName(
                kIOPMAssertionTypePreventUserIdleSystemSleep as CFString, IOPMAssertionLevel(kIOPMAssertionLevelOn),
                "TailRemote stays reachable while plugged in" as CFString, &id
            )
            return made == kIOReturnSuccess ? id : nil
        }
        var release: @MainActor (IOPMAssertionID) -> Void = { IOPMAssertionRelease($0) }
    }

    private(set) var enabled: Bool
    private let system: System
    private var assertion: IOPMAssertionID?
    /// The power adapter was plugged in or pulled out.
    var onPowerChange: (() -> Void)?

    init(system: System = System()) {
        self.system = system
        enabled = savedSwitch(Self.settingKey)
        Self.watchPowerSource()
        NotificationCenter.default.addObserver(forName: Self.powerChanged, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.update()
                self?.onPowerChange?()
            }
        }
        update()
    }

    func setEnabled(_ on: Bool) {
        enabled = on
        saveSwitch(Self.settingKey, on)
        update()
    }

    var active: Bool { assertion != nil }
    var onPower: Bool { system.onPower() }

    private func update() {
        let wanted = enabled && system.onPower()
        if wanted, assertion == nil {
            assertion = system.hold()
            if assertion == nil { NSLog("TailRemote: macOS refused to keep this Mac awake") }
        } else if !wanted, let held = assertion {
            system.release(held)
            assertion = nil
        }
    }

    nonisolated static let powerChanged = Notification.Name("TailRemotePowerSourceChanged")

    nonisolated static func isOnPower() -> Bool {
        guard let info = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
              let source = IOPSGetProvidingPowerSourceType(info)?.takeUnretainedValue() as String? else { return true }
        return source == kIOPMACPowerKey
    }

    private static var watching = false

    private static func watchPowerSource() {
        guard !watching else { return }
        let changed: IOPowerSourceCallbackType = { _ in
            NotificationCenter.default.post(name: PlatformStayAwake.powerChanged, object: nil)
        }
        // Only for a change between adapter and battery, not for every percent.
        guard let source = IOPSCreateLimitedPowerNotification(changed, nil)?.takeRetainedValue() else { return }
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        watching = true
    }
}

// MARK: - Locked when remote use ends

/// Locks the Mac after the last viewer is gone, whichever side ended it.
/// HostController says when that is: at once after Disconnect, later when the
/// connection was only lost and may come back.
@MainActor
final class PlatformLockAfter {
    static let settingKey = "lockAfterRemote"
    /// In settings.json while a lock is due, so a crash doesn't skip it.
    static let dueKey = "lockAfterRemoteDue"
    /// A connection that was lost gets this much longer before the Mac locks
    /// than before its screens and windows are put back (15 seconds).
    static let lostGrace: Duration = .seconds(45)

    struct System {
        var isLocked: @MainActor () -> Bool = { PlatformUnlock.screenLocked }
        var lock: @MainActor () async -> Void = { await PlatformLockAfter.lockScreen() }
    }

    private(set) var enabled: Bool
    /// Someone used this Mac remotely, and it hasn't been locked since.
    private(set) var used: Bool
    private let system: System
    private var task: Task<Void, Never>?
    /// Viewers connected right now.
    var viewers: () -> Int = { 0 }

    init(system: System = System()) {
        self.system = system
        enabled = savedSwitch(Self.settingKey)
        used = enabled && savedSwitch(Self.dueKey)
    }

    /// A lock from before a crash is still due.
    var isDue: Bool { enabled && used }

    func setEnabled(_ on: Bool) {
        enabled = on
        saveSwitch(Self.settingKey, on)
        if !on { cancel() }
        saveSwitch(Self.dueKey, on && used)
    }

    /// At least one viewer is connected.
    func viewerIsHere() {
        cancel()
        guard !used else { return }
        used = true
        if enabled { saveSwitch(Self.dueKey, true) }
    }

    /// The last viewer is gone for good; `delay` leaves a lost one some time.
    func remoteEnded(after delay: Duration = .zero) {
        guard used else { return }
        guard enabled else { used = false; return }
        cancel()
        task = Task { @MainActor [weak self] in
            if delay > .zero { try? await Task.sleep(for: delay) }
            guard let self, !Task.isCancelled else { return }
            self.task = nil
            guard self.enabled, self.viewers() == 0 else { return }
            self.forget()
            guard !self.system.isLocked() else { return }
            await self.system.lock()
        }
    }

    /// Quitting: nothing is left to lock for.
    func forget() {
        cancel()
        used = false
        if savedSwitch(Self.dueKey) { saveSwitch(Self.dueKey, false) }
    }

    private func cancel() {
        task?.cancel()
        task = nil
    }

    /// As Lock Screen in the Apple menu does. The function is in a private
    /// framework, so it is looked up at run time; without it, or if it did
    /// nothing, the keys of that menu item are pressed instead.
    static func lockScreen() async {
        if let handle = dlopen("/System/Library/PrivateFrameworks/login.framework/Versions/Current/login", RTLD_LAZY),
           let symbol = dlsym(handle, "SACLockScreenImmediate") {
            typealias Lock = @convention(c) () -> Int32
            _ = unsafeBitCast(symbol, to: Lock.self)()
            if await isLocked(within: 20) { return }
        }
        let source = CGEventSource(stateID: .hidSystemState)
        for down in [true, false] {
            let key = CGEvent(keyboardEventSource: source, virtualKey: 0x0C, keyDown: down) // Q
            key?.flags = [.maskControl, .maskCommand]
            key?.post(tap: .cghidEventTap)
        }
        if await !isLocked(within: 20) { NSLog("TailRemote: this Mac didn't lock after remote use ended") }
    }

    private static func isLocked(within tenths: Int) async -> Bool {
        for _ in 0..<tenths {
            if PlatformUnlock.screenLocked { return true }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return PlatformUnlock.screenLocked
    }
}

// MARK: - Silent while used remotely

/// What it takes to silence one sound output and to bring it back.
enum SoundOutputLevel: Equatable {
    /// It has a mute switch.
    case mute
    /// It has only volumes (one per channel, or one for all): put to zero.
    case volumes([UInt32: Float])

    var record: [String: Any] {
        switch self {
        case .mute: return ["mute": true]
        case .volumes(let levels): return ["volumes": Dictionary(uniqueKeysWithValues: levels.map { (String($0.key), Double($0.value)) })]
        }
    }

    init?(record: Any?) {
        guard let record = record as? [String: Any] else { return nil }
        if let levels = record["volumes"] as? [String: Any] {
            var volumes: [UInt32: Float] = [:]
            for (key, value) in levels {
                if let element = UInt32(key), let level = (value as? NSNumber)?.floatValue { volumes[element] = level }
            }
            self = .volumes(volumes)
        } else if (record["mute"] as? Bool) == true {
            self = .mute
        } else {
            return nil
        }
    }
}

/// The Mac's sound is captured before it reaches the speakers' own mute and
/// volume, so the viewer hears it all the same.
///
/// An output that was already muted, or that someone turns back on meanwhile,
/// is left alone. What has to be turned back on is written to settings.json
/// first, so a crash or headphones that were unplugged in between don't leave
/// an output silent for good.
@MainActor
final class PlatformHostMute {
    static let settingKey = "muteWhileRemote"
    static let restoreKey = "muteWhileRemoteRestore"

    struct System {
        /// UIDs of the outputs sound goes to now.
        var outputs: @MainActor () -> [String] = { SoundOutputs.current() }
        var isConnected: @MainActor (String) -> Bool = { SoundOutputs.device(uid: $0) != nil }
        var isSilent: @MainActor (String) -> Bool = { SoundOutputs.isSilent($0) }
        /// How it can be silenced; nil when it can't.
        var level: @MainActor (String) -> SoundOutputLevel? = { SoundOutputs.level($0) }
        var silence: @MainActor (String, SoundOutputLevel) -> Bool = { SoundOutputs.silence($0, $1) }
        var restore: @MainActor (String, SoundOutputLevel) -> Void = { SoundOutputs.restore($0, $1) }
        var watch: @MainActor (@escaping @MainActor () -> Void) -> Void = { SoundOutputs.watch($0) }
    }

    private(set) var enabled: Bool
    private(set) var active = false
    /// Wait this long after the last viewer leaves, so a reconnect isn't heard.
    var releaseDelay: Duration = .seconds(5)

    private let system: System
    /// Silenced by TailRemote and not turned back on yet.
    private var silenced: [String: SoundOutputLevel] = [:]
    /// Looked at since the viewer connected: each output is silenced once.
    private var seen: Set<String> = []
    private var releaseTask: Task<Void, Never>?
    private var watching = false

    init(system: System = System()) {
        self.system = system
        enabled = savedSwitch(Self.settingKey)
        for (uid, record) in SettingsStore.readDictionary()[Self.restoreKey] as? [String: Any] ?? [:] {
            silenced[uid] = SoundOutputLevel(record: record)
        }
        // Left over from a crash.
        if !silenced.isEmpty {
            startWatching()
            restoreAll()
        }
    }

    func setEnabled(_ on: Bool) {
        enabled = on
        saveSwitch(Self.settingKey, on)
        if !on { releaseNow() }
    }

    /// Whether the outputs in use now can be silenced at all: a screen's
    /// speakers over HDMI often can't.
    var canMute: Bool {
        system.outputs().allSatisfy { silenced[$0] != nil || system.isSilent($0) || system.level($0) != nil }
    }

    /// Called whenever viewers connect or leave.
    func update(viewers: Int) {
        if enabled && viewers > 0 {
            cancelRelease()
            guard !active else { return }
            active = true
            seen = []
            startWatching()
            silenceOutputs()
            return
        }
        guard active, releaseTask == nil else { return }
        let delay = releaseDelay
        releaseTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: delay)
            guard let self, !Task.isCancelled else { return }
            self.releaseNow()
        }
    }

    /// Keeps the Mac silent when its sound was about to come back (the viewer
    /// is reconnecting).
    func cancelRelease() {
        releaseTask?.cancel()
        releaseTask = nil
    }

    func releaseNow() {
        cancelRelease()
        active = false
        restoreAll()
    }

    private func silenceOutputs() {
        for uid in system.outputs() where seen.insert(uid).inserted && silenced[uid] == nil {
            guard !system.isSilent(uid) else { continue }
            guard let level = system.level(uid) else {
                NSLog("TailRemote: this sound output can't be muted")
                continue
            }
            silenced[uid] = level
            saveRecord()
            if !system.silence(uid, level) {
                silenced[uid] = nil
                saveRecord()
                NSLog("TailRemote: this sound output refused to be muted")
            }
        }
    }

    /// Outputs that aren't connected right now keep their record and follow
    /// when they are back.
    private func restoreAll() {
        guard !silenced.isEmpty else { return }
        for (uid, level) in silenced where system.isConnected(uid) {
            // Turned on by someone meanwhile: theirs.
            if system.isSilent(uid) { system.restore(uid, level) }
            silenced[uid] = nil
        }
        saveRecord()
    }

    private func saveRecord() {
        let record = silenced.mapValues(\.record)
        try? SettingsStore.update { root in
            if record.isEmpty { root.removeValue(forKey: Self.restoreKey) } else { root[Self.restoreKey] = record }
        }
    }

    private func startWatching() {
        guard !watching else { return }
        watching = true
        system.watch { [weak self] in
            guard let self else { return }
            if self.active { self.silenceOutputs() } else { self.restoreAll() }
        }
    }
}

/// The Mac's sound outputs through Core Audio.
@MainActor
enum SoundOutputs {
    private static let system = AudioObjectID(kAudioObjectSystemObject)

    private static func address(
        _ selector: AudioObjectPropertySelector,
        scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal,
        element: AudioObjectPropertyElement = kAudioObjectPropertyElementMain
    ) -> AudioObjectPropertyAddress {
        .init(mSelector: selector, mScope: scope, mElement: element)
    }

    private static func read<T>(_ object: AudioObjectID, _ address: AudioObjectPropertyAddress, _ empty: T) -> T? {
        var address = address
        var value = empty
        var size = UInt32(MemoryLayout<T>.size)
        let status = withUnsafeMutablePointer(to: &value) { AudioObjectGetPropertyData(object, &address, 0, nil, &size, $0) }
        return status == noErr ? value : nil
    }

    private static func write<T>(_ object: AudioObjectID, _ address: AudioObjectPropertyAddress, _ value: T) -> Bool {
        var address = address
        var value = value
        return withUnsafePointer(to: &value) {
            AudioObjectSetPropertyData(object, &address, 0, nil, UInt32(MemoryLayout<T>.size), $0)
        } == noErr
    }

    private static func canWrite(_ object: AudioObjectID, _ address: AudioObjectPropertyAddress) -> Bool {
        var address = address
        var settable = DarwinBoolean(false)
        return AudioObjectHasProperty(object, &address)
            && AudioObjectIsPropertySettable(object, &address, &settable) == noErr && settable.boolValue
    }

    private static let muteSwitch = address(kAudioDevicePropertyMute, scope: kAudioDevicePropertyScopeOutput)

    private static func volume(_ element: UInt32) -> AudioObjectPropertyAddress {
        address(kAudioDevicePropertyVolumeScalar, scope: kAudioDevicePropertyScopeOutput, element: element)
    }

    static func uid(_ device: AudioObjectID) -> String? {
        var address = address(kAudioDevicePropertyDeviceUID)
        var value: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, &value) == noErr else { return nil }
        return value?.takeRetainedValue() as String?
    }

    static func device(uid: String) -> AudioObjectID? {
        var address = address(kAudioHardwarePropertyTranslateUIDToDevice)
        var name = uid as CFString
        var device = AudioObjectID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioObjectID>.size)
        let status = withUnsafePointer(to: &name) {
            AudioObjectGetPropertyData(system, &address, UInt32(MemoryLayout<CFString>.size), $0, &size, &device)
        }
        return status == noErr && device != kAudioObjectUnknown ? device : nil
    }

    /// Where sound goes now, and where alerts go when that is another device.
    static func current() -> [String] {
        var uids: [String] = []
        for selector in [kAudioHardwarePropertyDefaultOutputDevice, kAudioHardwarePropertyDefaultSystemOutputDevice] {
            guard let device = read(system, address(selector), AudioObjectID(kAudioObjectUnknown)),
                  device != kAudioObjectUnknown, let uid = uid(device), !uids.contains(uid) else { continue }
            uids.append(uid)
        }
        return uids
    }

    private static func volumes(_ device: AudioObjectID) -> [UInt32: Float] {
        // Element 0 is the whole device; without it, one volume per channel.
        for elements in [0...0, 1...2] as [ClosedRange<UInt32>] {
            var found: [UInt32: Float] = [:]
            for element in elements where canWrite(device, volume(element)) {
                found[element] = read(device, volume(element), Float(0))
            }
            if !found.isEmpty { return found }
        }
        return [:]
    }

    static func isSilent(_ uid: String) -> Bool {
        guard let device = device(uid: uid) else { return true }
        if read(device, muteSwitch, UInt32(0)) == 1 { return true }
        let volumes = volumes(device)
        return !volumes.isEmpty && volumes.values.allSatisfy { $0 == 0 }
    }

    static func level(_ uid: String) -> SoundOutputLevel? {
        guard let device = device(uid: uid) else { return nil }
        if canWrite(device, muteSwitch) { return .mute }
        let volumes = volumes(device)
        return volumes.isEmpty ? nil : .volumes(volumes)
    }

    static func silence(_ uid: String, _ level: SoundOutputLevel) -> Bool {
        guard let device = device(uid: uid) else { return false }
        switch level {
        case .mute:
            return write(device, muteSwitch, UInt32(1))
        case .volumes(let levels):
            return levels.keys.map { write(device, volume($0), Float(0)) }.allSatisfy { $0 }
        }
    }

    static func restore(_ uid: String, _ level: SoundOutputLevel) {
        guard let device = device(uid: uid) else { return }
        switch level {
        case .mute:
            _ = write(device, muteSwitch, UInt32(0))
        case .volumes(let levels):
            for (element, level) in levels { _ = write(device, volume(element), level) }
        }
    }

    /// Calls back when sound goes to another output, or one comes or goes.
    static func watch(_ changed: @escaping @MainActor () -> Void) {
        for selector in [
            kAudioHardwarePropertyDefaultOutputDevice, kAudioHardwarePropertyDefaultSystemOutputDevice,
            kAudioHardwarePropertyDevices,
        ] {
            var address = address(selector)
            AudioObjectAddPropertyListenerBlock(system, &address, .main) { _, _ in
                MainActor.assumeIsolated { changed() }
            }
        }
    }
}
