import XCTest
@testable import TailRemote

/// The three switches for a Mac that is used from somewhere else. Everything
/// that would touch this Mac (power, sound outputs, the Lock Screen) is made up.
@MainActor
final class PlatformAwayTests: XCTestCase {
    private var folder: URL!

    override func setUp() async throws {
        folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        setenv("TAILREMOTE_SETTINGS_PATH", folder.appending(path: "settings.json").path, 1)
    }

    override func tearDown() async throws {
        unsetenv("TAILREMOTE_SETTINGS_PATH")
        try? FileManager.default.removeItem(at: folder)
    }

    private func setting(_ key: String) -> Any? { SettingsStore.readDictionary()[key] }

    // MARK: Awake while plugged in

    func testAwakeOnlyWhilePluggedIn() {
        var onPower = true
        var held: [UInt32] = []
        var next: UInt32 = 0
        var system = PlatformStayAwake.System()
        system.onPower = { onPower }
        system.hold = { next += 1; held.append(next); return next }
        system.release = { id in held.removeAll { $0 == id } }
        let awake = PlatformStayAwake(system: system)
        let change = { NotificationCenter.default.post(name: PlatformStayAwake.powerChanged, object: nil) }

        XCTAssertFalse(awake.enabled, "off until asked for")
        XCTAssertEqual(held, [])
        awake.setEnabled(true)
        XCTAssertEqual(held, [1])
        change()
        XCTAssertEqual(held, [1], "held once")
        onPower = false
        change()
        XCTAssertEqual(held, [], "on battery the Mac may sleep")
        onPower = true
        change()
        XCTAssertEqual(held, [2])
        XCTAssertTrue(PlatformStayAwake(system: system).active, "still on after a restart")
        awake.setEnabled(false)
        XCTAssertFalse(awake.active)
        XCTAssertNil(setting(PlatformStayAwake.settingKey))
    }

    // MARK: Lock afterwards

    private final class FakeLock {
        var locked = false
        var times = 0
        var viewers = 0
    }

    private func makeLock(_ fake: FakeLock) -> PlatformLockAfter {
        var system = PlatformLockAfter.System()
        system.isLocked = { fake.locked }
        system.lock = { fake.times += 1; fake.locked = true }
        let lock = PlatformLockAfter(system: system)
        lock.viewers = { fake.viewers }
        return lock
    }

    private func moment(_ time: Duration = .milliseconds(60)) async { try? await Task.sleep(for: time) }

    func testLocksOnceAfterTheLastViewer() async {
        let fake = FakeLock()
        let lock = makeLock(fake)
        lock.setEnabled(true)
        lock.remoteEnded()
        await moment()
        XCTAssertEqual(fake.times, 0, "nobody was here")

        lock.viewerIsHere()
        XCTAssertTrue(lock.isDue)
        lock.remoteEnded()
        await moment()
        XCTAssertEqual(fake.times, 1)
        XCTAssertFalse(lock.isDue)
        fake.locked = false
        lock.remoteEnded()
        await moment()
        XCTAssertEqual(fake.times, 1, "someone at the Mac unlocked it: not again")
    }

    func testNoLockWhenItIsOff() async {
        let fake = FakeLock()
        let lock = makeLock(fake)
        lock.viewerIsHere()
        lock.remoteEnded()
        await moment()
        XCTAssertEqual(fake.times, 0)
        XCTAssertNil(setting(PlatformLockAfter.dueKey))
    }

    func testAViewerThatComesBackCallsItOff() async {
        let fake = FakeLock()
        let lock = makeLock(fake)
        lock.setEnabled(true)
        lock.viewerIsHere()
        lock.remoteEnded(after: .milliseconds(80))
        await moment(.milliseconds(20))
        lock.viewerIsHere()
        await moment(.milliseconds(120))
        XCTAssertEqual(fake.times, 0)
        XCTAssertTrue(lock.isDue)
        lock.remoteEnded(after: .milliseconds(20))
        await moment(.milliseconds(80))
        XCTAssertEqual(fake.times, 1)
    }

    func testSwitchedDuringASession() async {
        let fake = FakeLock()
        let lock = makeLock(fake)
        lock.viewerIsHere()
        lock.setEnabled(true)
        XCTAssertTrue(lock.isDue, "switched on by the viewer itself")
        lock.setEnabled(false)
        lock.remoteEnded()
        await moment()
        XCTAssertEqual(fake.times, 0)
    }

    func testDueAfterACrashButNotAfterQuitting() async {
        let fake = FakeLock()
        let first = makeLock(fake)
        first.setEnabled(true)
        first.viewerIsHere()
        XCTAssertTrue(makeLock(fake).isDue, "TailRemote stopped without locking")
        first.forget()
        XCTAssertFalse(makeLock(fake).isDue)
    }

    func testAnAlreadyLockedMacIsLeftAlone() async {
        let fake = FakeLock()
        let lock = makeLock(fake)
        lock.setEnabled(true)
        lock.viewerIsHere()
        fake.locked = true
        lock.remoteEnded()
        await moment()
        XCTAssertEqual(fake.times, 0)
        XCTAssertFalse(lock.isDue)
    }

    // MARK: Silent meanwhile

    private final class FakeSound {
        /// Volume of each output; nil: it can't be changed.
        var volume: [String: Float?] = [:]
        var muted: Set<String> = []
        var current: [String] = []
        var changed: (@MainActor () -> Void)?
    }

    private func makeMute(_ fake: FakeSound) -> PlatformHostMute {
        var system = PlatformHostMute.System()
        system.outputs = { fake.current }
        system.isConnected = { fake.volume.keys.contains($0) }
        system.isSilent = { fake.muted.contains($0) || fake.volume[$0] == .some(0) }
        system.level = { uid in
            guard let volume = fake.volume[uid] ?? nil else { return nil }
            return uid.hasPrefix("volume") ? .volumes([0: volume]) : .mute
        }
        system.silence = { uid, level in
            if level == .mute { fake.muted.insert(uid) } else { fake.volume[uid] = 0 }
            return true
        }
        system.restore = { uid, level in
            if case .volumes(let levels) = level { fake.volume[uid] = levels[0] } else { fake.muted.remove(uid) }
        }
        system.watch = { fake.changed = $0 }
        let mute = PlatformHostMute(system: system)
        mute.releaseDelay = .milliseconds(20)
        return mute
    }

    func testSilentWhileAViewerIsConnected() async {
        let fake = FakeSound()
        fake.volume = ["speakers": 0.5, "volume only": 0.7]
        fake.current = ["speakers", "volume only"]
        let mute = makeMute(fake)
        mute.update(viewers: 1)
        XCTAssertEqual(fake.muted, [], "off until asked for")

        mute.setEnabled(true)
        mute.update(viewers: 1)
        XCTAssertEqual(fake.muted, ["speakers"])
        XCTAssertEqual(fake.volume["volume only"], 0)
        mute.update(viewers: 0)
        XCTAssertEqual(fake.muted, ["speakers"], "a reconnect must not be heard")
        mute.update(viewers: 1)
        await moment()
        XCTAssertEqual(fake.muted, ["speakers"])
        mute.update(viewers: 0)
        await moment()
        XCTAssertEqual(fake.muted, [])
        XCTAssertEqual(fake.volume["volume only"], 0.7)
        XCTAssertNil(setting(PlatformHostMute.restoreKey))
    }

    func testWhatWasSilentBeforeStaysSilent() {
        let fake = FakeSound()
        fake.volume = ["speakers": 0.5]
        fake.muted = ["speakers"]
        fake.current = ["speakers"]
        let mute = makeMute(fake)
        mute.setEnabled(true)
        mute.update(viewers: 1)
        mute.releaseNow()
        XCTAssertEqual(fake.muted, ["speakers"])
    }

    func testSoundTurnedOnMeanwhileIsLeftOn() {
        let fake = FakeSound()
        fake.volume = ["speakers": 0.5]
        fake.current = ["speakers"]
        let mute = makeMute(fake)
        mute.setEnabled(true)
        mute.update(viewers: 1)
        fake.muted = []
        fake.changed?()
        XCTAssertEqual(fake.muted, [], "someone turned it on: not muted again")
        mute.releaseNow()
        XCTAssertEqual(fake.muted, [])
    }

    func testAnotherOutputDuringTheSession() {
        let fake = FakeSound()
        fake.volume = ["speakers": 0.5, "headphones": 0.3]
        fake.current = ["speakers"]
        let mute = makeMute(fake)
        mute.setEnabled(true)
        mute.update(viewers: 1)
        fake.current = ["headphones"]
        fake.changed?()
        XCTAssertEqual(fake.muted, ["speakers", "headphones"])
        // Unplugged before the session ends: turned on when they are back.
        fake.volume["headphones"] = nil
        fake.current = ["speakers"]
        fake.changed?()
        mute.releaseNow()
        XCTAssertEqual(fake.muted, ["headphones"])
        XCTAssertNotNil(setting(PlatformHostMute.restoreKey))
        fake.volume["headphones"] = 0.3
        fake.changed?()
        XCTAssertEqual(fake.muted, [])
        XCTAssertNil(setting(PlatformHostMute.restoreKey))
    }

    func testSoundComesBackAfterACrash() {
        let fake = FakeSound()
        fake.volume = ["speakers": 0.5, "volume only": 0.25]
        fake.current = ["speakers", "volume only"]
        let first = makeMute(fake)
        first.setEnabled(true)
        first.update(viewers: 1)
        XCTAssertEqual(fake.muted, ["speakers"])
        _ = makeMute(fake)
        XCTAssertEqual(fake.muted, [])
        XCTAssertEqual(fake.volume["volume only"], 0.25)
    }

    func testAnOutputThatCannotBeMuted() {
        let fake = FakeSound()
        fake.volume = ["screen": nil]
        fake.current = ["screen"]
        let mute = makeMute(fake)
        XCTAssertFalse(mute.canMute)
        mute.setEnabled(true)
        mute.update(viewers: 1)
        XCTAssertEqual(fake.muted, [])
        XCTAssertNil(setting(PlatformHostMute.restoreKey))
        fake.volume = ["speakers": 0.5]
        fake.current = ["speakers"]
        XCTAssertTrue(mute.canMute)
    }
}
