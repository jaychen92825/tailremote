import XCTest
@testable import TailRemote

final class PanelBrightnessTests: XCTestCase {
    func testAScreenThatWasOnIsReadAfterAMoment() {
        var panel = PanelBrightness()
        XCTAssertFalse(panel.note(0.6, now: 0))
        XCTAssertTrue(panel.settling)
        XCTAssertFalse(panel.note(0.6, now: 0.4))
        XCTAssertTrue(panel.note(0.61, now: 1.1))
        XCTAssertEqual(panel.original ?? 0, 0.61, accuracy: 0.001)
    }

    /// The bug: a viewer woke the screen, the first reading was 0, and the
    /// screen was dimmed later without anything to put back.
    func testAWakingScreenIsNotDimmedBeforeItsBrightnessIsBack() {
        var panel = PanelBrightness()
        XCTAssertFalse(panel.note(nil, now: 0))
        XCTAssertFalse(panel.note(0, now: 0.1))
        XCTAssertFalse(panel.settling)
        XCTAssertFalse(panel.note(0.05, now: 0.5))
        XCTAssertFalse(panel.note(0.3, now: 0.9))
        XCTAssertFalse(panel.note(0.7, now: 1.3))
        XCTAssertFalse(panel.note(0.7, now: 1.7))
        XCTAssertTrue(panel.note(0.7, now: 2.4))
        XCTAssertEqual(panel.original, 0.7)
    }

    func testTheFirstLevelStaysOnceTheScreenIsDimmed() {
        var panel = PanelBrightness(original: 0.5)
        XCTAssertTrue(panel.note(0, now: 0))
        XCTAssertTrue(panel.note(0.9, now: 9))
        XCTAssertEqual(panel.original, 0.5)
    }

    func testLightThatKeepsChangingIsTakenAfterAWhile() {
        var panel = PanelBrightness()
        var ready = false
        for step in 0...13 where !ready {
            ready = panel.note(0.2 + Float(step) * 0.05, now: Double(step) * 0.4)
        }
        XCTAssertTrue(ready)
    }

    func testAScreenTurnedDownByHandStaysThatWay() {
        var panel = PanelBrightness()
        for step in 0..<20 { XCTAssertFalse(panel.note(0, now: Double(step))) }
        XCTAssertNil(panel.original)
    }

    func testRestoreIsDoneOnlyWhenTheScreenIsSeenLit() {
        let screen = PanelRestore(target: 0.6, dimmed: 0)
        XCTAssertFalse(screen.isDone(nil))
        XCTAssertFalse(screen.isDone(0))
        XCTAssertTrue(screen.isDone(0.6))
        XCTAssertTrue(screen.isDone(0.3), "lit by someone at the Mac: left alone")
        let picture = PanelRestore(target: 0.6, dimmed: 0.15)
        XCTAssertFalse(picture.isDone(0.15))
        let dark = PanelRestore(target: 0.1, dimmed: 0.15)
        XCTAssertTrue(dark.isDone(0.1), "darker than the cover's level: never dimmed")
    }
}
