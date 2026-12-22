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
