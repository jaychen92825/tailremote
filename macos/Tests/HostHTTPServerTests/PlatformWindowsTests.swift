import CoreGraphics
import XCTest
@testable import TailRemote

final class PlatformWindowsTests: XCTestCase {
    @MainActor
    func testWiderModeKeepsShapeAndRoundsUp() throws {
        let mode = try XCTUnwrap(PlatformWindows.widerMode(current: CGSize(width: 540, height: 1174), base: nil, need: 1.3))
        XCTAssertGreaterThanOrEqual(CGFloat(mode.width), 540 * 1.3)
        XCTAssertEqual(mode.width % 2, 0)
        XCTAssertEqual(Double(mode.height) / Double(mode.width), 1174.0 / 540.0, accuracy: 0.01)
    }

    @MainActor
    func testWiderModeStopsAtTwiceTheBase() throws {
        let mode = try XCTUnwrap(PlatformWindows.widerMode(current: CGSize(width: 900, height: 1956), base: CGSize(width: 540, height: 1174), need: 3))
        XCTAssertEqual(mode.width, 1080)
        XCTAssertNil(PlatformWindows.widerMode(current: CGSize(width: 1080, height: 2348), base: CGSize(width: 540, height: 1174), need: 1.5))
        XCTAssertNil(PlatformWindows.widerMode(current: CGSize(width: 540, height: 1174), base: nil, need: 1))
    }

    @MainActor
    func testModeIsTheBaseUnlessTheWindowNeedsMore() {
        let base = CGSize(width: 540, height: 1040), chrome = CGSize(width: 0, height: 30)
        XCTAssertEqual(PlatformWindows.mode(for: nil, base: base, chrome: chrome), base)
        XCTAssertEqual(PlatformWindows.mode(for: CGSize(width: 541, height: 0), base: base, chrome: chrome), base)
        // Claude: 600 points at least.
        let claude = PlatformWindows.mode(for: CGSize(width: 600, height: 0), base: base, chrome: chrome)
        XCTAssertEqual(claude.width, 620)
        XCTAssertEqual(Double(claude.height / claude.width), 1040.0 / 540.0, accuracy: 0.01)
        // At most twice as wide.
        XCTAssertEqual(PlatformWindows.mode(for: CGSize(width: 3000, height: 0), base: base, chrome: chrome).width, 1080)
    }

    @MainActor
    func testAskedForWidthsAreStepsOfTheBase() {
        let base = CGSize(width: 540, height: 1040)
        XCTAssertEqual(PlatformWindows.mode(factor: 1.25, base: base).width, 680)
        XCTAssertEqual(PlatformWindows.mode(factor: 2, base: base).width, 1080)
        XCTAssertEqual(PlatformWindows.mode(factor: 1, base: base), base)
    }

    @MainActor
    func testRefitWhenTheDisplayChangedSize() {
        let area = CGRect(x: 2000, y: 25, width: 540, height: 1149)
        let last = (key: "1:2", area: area, frame: area, at: 100.0, retries: 0)
        // The phone rotated or its toolbar moved: the display has a new size.
        let taller = CGRect(x: 2000, y: 25, width: 540, height: 1200)
        XCTAssertTrue(PlatformWindows.needsRefit(last: last, area: taller, frame: area, now: 200))
        // Same display, window fills it: nothing to do.
        XCTAssertFalse(PlatformWindows.needsRefit(last: last, area: area, frame: area, now: 101))
    }

    @MainActor
    func testRefitWhenTheFitDidNotTake() {
        let area = CGRect(x: 2000, y: 25, width: 540, height: 1149)
        let short = CGRect(x: 2000, y: 25, width: 540, height: 800)
        var last = (key: "1:2", area: area, frame: short, at: 100.0, retries: 0)
        // Right after the fit the window is still short: try again.
        XCTAssertTrue(PlatformWindows.needsRefit(last: last, area: area, frame: short, now: 101))
        // Later, a smaller window is the user's choice: leave it.
        XCTAssertFalse(PlatformWindows.needsRefit(last: last, area: area, frame: short, now: 110))
        // Running off the display is never wanted, but only two more tries.
        let wide = CGRect(x: 2000, y: 25, width: 700, height: 1149)
        XCTAssertTrue(PlatformWindows.needsRefit(last: last, area: area, frame: wide, now: 110))
        last.retries = 2
        XCTAssertFalse(PlatformWindows.needsRefit(last: last, area: area, frame: wide, now: 110))
    }

    func testFramesMatchWithinTolerance() {
        XCTAssertTrue(WindowAX.matches(CGRect(x: 0, y: 0, width: 540, height: 1149), CGRect(x: 1, y: 1, width: 541, height: 1148)))
        XCTAssertFalse(WindowAX.matches(CGRect(x: 0, y: 0, width: 540, height: 1149), CGRect(x: 0, y: 0, width: 540, height: 1100)))
    }

    func testPinyinGivesFullSpellingAndInitials() {
        XCTAssertEqual(SearchKeys.pinyin("备忘录"), "beiwanglu bwl")
        XCTAssertEqual(SearchKeys.pinyin("Safari"), "")
    }

    func testFontZoomOnlyForListedApps() {
        XCTAssertTrue(FontZoom.supports("com.apple.Terminal"))
        XCTAssertFalse(FontZoom.supports("com.apple.Safari"))
        XCTAssertFalse(FontZoom.supports(nil))
    }

    @MainActor
    func testRestoreFrameFollowsTheShift() {
        let onOtherDisplay = PlatformWindows.Placement(
            pid: 1, window: 2, display: "abc", x: 2000, y: 100, width: 400, height: 300,
            minimized: false, fullScreen: false, shiftX: 0, shiftY: 0, mainWidth: 1512, mainHeight: 982)
        XCTAssertEqual(onOtherDisplay.restoreFrame(shift: .zero).minX, 2000)
        XCTAssertEqual(onOtherDisplay.restoreFrame(shift: CGPoint(x: 1512, y: 0)).minX, 488)
        let onMain = PlatformWindows.Placement(
            pid: 1, window: 3, display: "abc", x: 100, y: 100, width: 400, height: 300,
            minimized: false, fullScreen: false, shiftX: 0, shiftY: 0, mainWidth: 1512, mainHeight: 982)
        XCTAssertEqual(onMain.restoreFrame(shift: CGPoint(x: 1512, y: 0)).minX, 100)
    }
}
