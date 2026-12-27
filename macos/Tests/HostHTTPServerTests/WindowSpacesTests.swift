import Foundation
import XCTest
@testable import TailRemote

/// Desktop numbers as on a Mac with two displays: 1 on show on one, 911 on
/// the other, 40 a desktop that is not on show.
final class WindowSpacesTests: XCTestCase {
    private let shown: Set<UInt64> = [1, 911]

    func testAWindowOnAnotherDesktopIsListed() {
        XCTAssertTrue(WindowSpaces.isElsewhere(spaces: [40], shown: shown))
    }

    func testAWindowTheAppKeepsHiddenIsNot() {
        // Closed but kept: on no desktop.
        XCTAssertFalse(WindowSpaces.isElsewhere(spaces: [], shown: shown))
        // Never shown: on a desktop that is on show, and not on screen.
        XCTAssertFalse(WindowSpaces.isElsewhere(spaces: [911], shown: shown))
        XCTAssertFalse(WindowSpaces.isElsewhere(spaces: [1, 40], shown: shown))
    }

    func testWithoutAnAnswerFromMacOSNothingIsLeftOut() {
        XCTAssertTrue(WindowSpaces.isElsewhere(spaces: nil, shown: shown))
        XCTAssertTrue(WindowSpaces.isElsewhere(spaces: [], shown: nil))
    }

    func testAWindowTheAppDoesNotHaveIsLeftOutAndAskedAboutAgainLater() {
        var windows = ReachableWindows()
        XCTAssertEqual(windows.unknown([7, 8], pid: 5, now: 0), [7, 8])
        windows.note(asked: [7, 8], has: [7], pid: 5, now: 0)
        XCTAssertTrue(windows.lists(7, pid: 5))
        XCTAssertFalse(windows.lists(8, pid: 5))
        XCTAssertTrue(windows.lists(8, pid: 6))
        XCTAssertEqual(windows.unknown([7, 8], pid: 5, now: 30), [])
        XCTAssertEqual(windows.unknown([7, 8], pid: 5, now: ReachableWindows.recheck), [8])
        windows.note(asked: [8], has: [8], pid: 5, now: 60)
        XCTAssertTrue(windows.lists(8, pid: 5))
    }

    func testABusyAppSettlesNothing() {
        var windows = ReachableWindows()
        windows.note(asked: [7], has: nil, pid: 5, now: 0)
        XCTAssertTrue(windows.lists(7, pid: 5))
        XCTAssertEqual(windows.unknown([7], pid: 5, now: 1), [7])
    }

    func testAWindowGoneWhenTappedLeavesTheList() {
        var windows = ReachableWindows()
        windows.note(asked: [7], has: [7], pid: 5, now: 0)
        windows.lost(7, pid: 5, now: 10)
        XCTAssertFalse(windows.lists(7, pid: 5))
        windows.keep(["5:9"])
        XCTAssertTrue(windows.lists(7, pid: 5))
    }
}
