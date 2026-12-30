import XCTest
@testable import TailRemote

/// Stands in for CoreBrightness's client: a level set by the app is the user's
/// own to macOS, and one of 0 stays 0 whatever the room is like.
private final class FakeKeyboardClient: NSObject {
    var level: Float
    var auto: Bool
    /// The screen sleeps: the light is off and reads 0, whatever its level is.
    var asleep = false
    private(set) var levelsSet: [Float] = []

    init(level: Float, auto: Bool) {
        self.level = level
        self.auto = auto
    }

    @objc(copyKeyboardBacklightIDs) func ids() -> NSArray { [NSNumber(value: UInt64(7))] }
    @objc(brightnessForKeyboard:) func brightness(_ id: UInt64) -> Float { asleep ? 0 : level }
    @objc(isAutoBrightnessEnabledForKeyboard:) func isAuto(_ id: UInt64) -> Bool { auto }
    @objc(setBrightness:forKeyboard:) func setBrightness(_ value: Float, id: UInt64) -> Bool {
        level = value
        levelsSet.append(value)
        return true
    }
    @objc(enableAutoBrightness:forKeyboard:) func enableAuto(_ on: Bool, id: UInt64) -> Bool {
        auto = on
        return true
    }
}

@MainActor
final class KeyboardBacklightTests: XCTestCase {
    /// What the cover does every time it looks.
    private func look(_ light: KeyboardBacklight, _ now: TimeInterval) {
        if light.note(now: now) { light.turnOff() }
    }

    func testALitKeyboardGoesDarkAndComesBack() {
        let mac = FakeKeyboardClient(level: 0.5, auto: true)
        let light = KeyboardBacklight(client: mac)
        look(light, 0)
        XCTAssertEqual(mac.level, 0.5, "not before the level is known")
        XCTAssertTrue(light.settling)
        look(light, 1.2)
        XCTAssertEqual(mac.level, 0)
        XCTAssertFalse(mac.auto)
        XCTAssertEqual(light.original, .init(id: 7, level: 0.5, auto: true))
        light.putBack()
        XCTAssertEqual(mac.level, 0.5)
        XCTAssertTrue(mac.auto)
        XCTAssertNil(light.original)
    }

    /// The bug: the light was off when the viewer connected, 0 was put back,
    /// and macOS never lit the keyboard again.
    func testALightThatIsOffIsLeftAlone() {
        let mac = FakeKeyboardClient(level: 0, auto: true)
        let light = KeyboardBacklight(client: mac)
        for step in 0..<20 { look(light, Double(step) * 2) }
        XCTAssertTrue(mac.auto)
        XCTAssertFalse(light.settling)
        XCTAssertNil(light.original)
        light.putBack()
        XCTAssertEqual(mac.levelsSet, [])
        XCTAssertTrue(mac.auto)
    }

    func testALightThatComesOnWhileCoveredIsTurnedOffAndComesBack() {
        let mac = FakeKeyboardClient(level: 0, auto: true)
        let light = KeyboardBacklight(client: mac)
        look(light, 0)
        mac.level = 0.1
        look(light, 2)
        mac.level = 0.4
        look(light, 2.4)
        look(light, 2.8)
        XCTAssertEqual(mac.level, 0.4, "still coming on")
        look(light, 3.5)
        XCTAssertEqual(mac.level, 0)
        light.putBack()
        XCTAssertEqual(mac.level, 0.4)
        XCTAssertTrue(mac.auto)
    }

    func testLitAgainWhileCoveredItGoesBackToTheFirstLevel() {
        let mac = FakeKeyboardClient(level: 0.5, auto: false)
        let light = KeyboardBacklight(client: mac)
        look(light, 0)
        look(light, 1.2)
        mac.level = 0.9
        look(light, 3)
        XCTAssertEqual(mac.level, 0)
        light.putBack()
        XCTAssertEqual(mac.level, 0.5)
        XCTAssertFalse(mac.auto, "automatic brightness was off before")
    }

    /// The next viewer connects right after: the level is read anew.
    func testTheNextTimeStartsOver() {
        let mac = FakeKeyboardClient(level: 0.5, auto: true)
        let light = KeyboardBacklight(client: mac)
        look(light, 0)
        look(light, 1.2)
        light.putBack()
        mac.level = 0.8
        look(light, 5)
        look(light, 6.2)
        light.putBack()
        XCTAssertEqual(mac.level, 0.8)
    }

    /// How it went wrong: the viewer wakes the Mac, and the light still reads 0.
    func testAViewerThatWakesTheMac() {
        let mac = FakeKeyboardClient(level: 0.5, auto: true)
        mac.asleep = true
        let light = KeyboardBacklight(client: mac)
        look(light, 0)
        XCTAssertNil(light.original)
        mac.asleep = false
        look(light, 2)
        look(light, 3.2)
        XCTAssertEqual(mac.level, 0)
        light.putBack()
        XCTAssertEqual(mac.level, 0.5)
        XCTAssertTrue(mac.auto)
    }

    /// Locked right after the viewer left, or the lid closed.
    func testALightPutBackWhileTheScreenSleepsIsWatchedUntilItIsOn() {
        let mac = FakeKeyboardClient(level: 0.5, auto: true)
        let light = KeyboardBacklight(client: mac)
        look(light, 0)
        look(light, 1.2)
        mac.asleep = true
        light.putBack()
        XCTAssertFalse(light.isBack(last: true))
        XCTAssertNotNil(light.returning)
        mac.asleep = false
        XCTAssertTrue(light.isBack(last: false))
        XCTAssertEqual(mac.level, 0.5)
        XCTAssertNotNil(light.returning, "watched a little longer")
        XCTAssertTrue(light.isBack(last: true))
        XCTAssertNil(light.returning)
    }

    func testAnotherLevelChosenMeanwhileStays() {
        let mac = FakeKeyboardClient(level: 0.5, auto: true)
        let light = KeyboardBacklight(client: mac)
        look(light, 0)
        look(light, 1.2)
        light.putBack()
        mac.level = 0.2
        XCTAssertTrue(light.isBack(last: true))
        XCTAssertEqual(mac.level, 0.2)
    }

    func testCoveredAgainBeforeTheLightWasBack() {
        let mac = FakeKeyboardClient(level: 0.5, auto: true)
        let light = KeyboardBacklight(client: mac)
        look(light, 0)
        look(light, 1.2)
        mac.asleep = true
        light.putBack()
        light.coverAgain()
        XCTAssertEqual(light.original?.level, 0.5)
        look(light, 5)
        mac.asleep = false
        light.putBack()
        XCTAssertEqual(mac.level, 0.5)
        XCTAssertTrue(mac.auto)
    }

    /// Written by 2.5.23 or older before it stopped without putting it back.
    func testARecordWithTheLightOffOnlyBringsBackAutomaticBrightness() {
        let mac = FakeKeyboardClient(level: 0.3, auto: false)
        let light = KeyboardBacklight(client: mac)
        light.putBack(.init(id: 7, level: 0, auto: true))
        XCTAssertEqual(mac.levelsSet, [])
        XCTAssertNil(light.returning)
        XCTAssertTrue(mac.auto)
    }

    func testAMacWithoutAKeyboardLight() {
        let light = KeyboardBacklight(client: nil)
        XCTAssertFalse(light.available)
        look(light, 0)
        light.putBack()
        XCTAssertNil(light.original)
    }
}
