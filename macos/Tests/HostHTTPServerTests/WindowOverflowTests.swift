import CoreGraphics
import Foundation
import XCTest
@testable import TailRemote

/// Sizes as seen on macOS 27: the virtual display 620 points wide to the left
/// of the Mac's own screen, the Apps launcher drawn by Siri over it.
final class WindowOverflowTests: XCTestCase {
    private let display = CGRect(x: -620, y: 0, width: 620, height: 1194)
    private let mac = CGRect(x: 0, y: 0, width: 1512, height: 982)
    private let front: Int32 = 100
    private let siri: Int32 = 760

    private func launcher(height: CGFloat = 577) -> OverflowWatch.Row {
        .init(id: 24, pid: siri, layer: 23, alpha: 1, bounds: CGRect(x: -732, y: 309, width: 844, height: height))
    }

    private func claude() -> OverflowWatch.Row {
        .init(id: 7, pid: front, layer: 0, alpha: 1, bounds: CGRect(x: -620, y: 30, width: 620, height: 1106))
    }

    private func cutOff(_ rows: [OverflowWatch.Row], standard: Set<UInt32>? = [7], display: CGRect? = nil,
                        ignored: Set<Int32> = []) -> OverflowWatch.Row? {
        OverflowWatch.cutOff(rows: rows, display: display ?? self.display, screens: [mac], front: front, standard: standard,
                             ignored: { ignored.contains($0) })
    }

    func testTheLauncherIsFoundThoughItIsNeverTheFrontApp() {
        XCTAssertEqual(cutOff([launcher(), claude()]), launcher())
        XCTAssertNil(cutOff([claude()]))
        // On a wide enough display it isn't cut off.
        XCTAssertNil(cutOff([launcher()], display: CGRect(x: -745, y: 0, width: 870, height: 1676)))
    }

    func testOtherLargeWindowsAreLeftAlone() {
        // The Dock and covers draw over whole screens.
        XCTAssertNil(cutOff([launcher()], ignored: [siri]))
        let cover = OverflowWatch.Row(id: 9, pid: 50, layer: 20, alpha: 1, bounds: CGRect(x: -1066, y: 0, width: 1512, height: 982))
        XCTAssertNil(cutOff([cover]))
        // Another app's normal window, and a panel hanging in from the Mac's screen.
        XCTAssertNil(cutOff([.init(id: 8, pid: 50, layer: 0, alpha: 1, bounds: CGRect(x: -700, y: 40, width: 800, height: 600))]))
        XCTAssertNil(cutOff([.init(id: 8, pid: 50, layer: 3, alpha: 1, bounds: CGRect(x: -500, y: 40, width: 800, height: 600))]))
        // Fading in.
        XCTAssertNil(cutOff([.init(id: 24, pid: siri, layer: 23, alpha: 0.5, bounds: launcher().bounds)]))
        // The front app's own window is fitted elsewhere; its dialog counts.
        let wide = OverflowWatch.Row(id: 7, pid: front, layer: 0, alpha: 1, bounds: CGRect(x: -620, y: 30, width: 900, height: 1106))
        let dialog = OverflowWatch.Row(id: 12, pid: front, layer: 0, alpha: 1, bounds: CGRect(x: -600, y: 100, width: 760, height: 500))
        XCTAssertNil(cutOff([wide]))
        XCTAssertEqual(cutOff([dialog, claude()]), dialog)
        // An app that doesn't answer: its windows are not taken for dialogs.
        XCTAssertNil(cutOff([dialog, claude()], standard: nil))
    }

    func testWidensOnceItsSizeIsSteadyAndGoesBackASecondAfterItCloses() {
        var watch = OverflowWatch()
        // It is drawn taller while it opens.
        XCTAssertEqual(watch.next(cutOff: launcher(height: 1164), rows: [launcher(height: 1164)], front: front, now: 0), .none)
        XCTAssertEqual(watch.next(cutOff: launcher(), rows: [launcher()], front: front, now: 0.5), .none)
        XCTAssertEqual(watch.next(cutOff: launcher(), rows: [launcher()], front: front, now: 1), .widen(CGSize(width: 844, height: 577)))
        XCTAssertTrue(watch.holdsFitting(front: front))
        // It fits now, and is used for a while.
        for now in stride(from: 1.5, through: 6, by: 0.5) {
            XCTAssertEqual(watch.next(cutOff: nil, rows: [launcher()], front: front, now: now), .none)
        }
        XCTAssertEqual(watch.next(cutOff: nil, rows: [], front: front, now: 6.5), .none)
        XCTAssertEqual(watch.next(cutOff: nil, rows: [], front: front, now: 7), .release)
        XCTAssertFalse(watch.holdsFitting(front: front))
        XCTAssertEqual(watch.next(cutOff: nil, rows: [], front: front, now: 7.5), .none)
    }

    func testStaysWideWhenTheSizeChangeClosedIt() {
        var watch = OverflowWatch()
        _ = watch.next(cutOff: launcher(), rows: [launcher()], front: front, now: 0)
        XCTAssertEqual(watch.next(cutOff: launcher(), rows: [launcher()], front: front, now: 0.5), .widen(CGSize(width: 844, height: 577)))
        // Gone at once: most likely closed by the change. Time to open it again.
        XCTAssertEqual(watch.next(cutOff: nil, rows: [], front: front, now: 1), .none)
        XCTAssertEqual(watch.next(cutOff: nil, rows: [], front: front, now: 5), .none)
        XCTAssertTrue(watch.holdsFitting(front: front))
        XCTAssertEqual(watch.next(cutOff: nil, rows: [launcher()], front: front, now: 6), .none)
        XCTAssertEqual(watch.next(cutOff: nil, rows: [], front: front, now: 6.5), .none)
        XCTAssertEqual(watch.next(cutOff: nil, rows: [], front: front, now: 7), .release)
    }

    func testNotOpenedAgainOrAnAppOpenedFromIt() {
        var left = OverflowWatch()
        _ = left.next(cutOff: launcher(), rows: [launcher()], front: front, now: 0)
        _ = left.next(cutOff: launcher(), rows: [launcher()], front: front, now: 0.5)
        XCTAssertEqual(left.next(cutOff: nil, rows: [], front: front, now: 8), .none)
        XCTAssertEqual(left.next(cutOff: nil, rows: [], front: front, now: 8.5), .release)
        // An app picked in it comes to the front: no waiting.
        var picked = OverflowWatch()
        _ = picked.next(cutOff: launcher(), rows: [launcher()], front: front, now: 0)
        _ = picked.next(cutOff: launcher(), rows: [launcher()], front: front, now: 0.5)
        XCTAssertFalse(picked.next(cutOff: nil, rows: [], front: 200, now: 1) == .release)
        XCTAssertFalse(picked.holdsFitting(front: 200))
        XCTAssertEqual(picked.next(cutOff: nil, rows: [], front: 200, now: 1.5), .release)
    }

    func testADialogKeepsTheWidthUntilItsAppLeavesTheFront() {
        let dialog = OverflowWatch.Row(id: 12, pid: front, layer: 0, alpha: 1, bounds: CGRect(x: -600, y: 100, width: 760, height: 500))
        var watch = OverflowWatch()
        _ = watch.next(cutOff: dialog, rows: [dialog, claude()], front: front, now: 0)
        XCTAssertEqual(watch.next(cutOff: dialog, rows: [dialog, claude()], front: front, now: 0.5), .widen(CGSize(width: 760, height: 500)))
        // Closed: the app's window may be fitted again, the width stays.
        XCTAssertEqual(watch.next(cutOff: nil, rows: [claude()], front: front, now: 20), .none)
        XCTAssertFalse(watch.holdsFitting(front: front))
        XCTAssertEqual(watch.next(cutOff: nil, rows: [claude()], front: 200, now: 20.5), .none)
        XCTAssertEqual(watch.next(cutOff: nil, rows: [claude()], front: 200, now: 21), .release)
    }

    func testNotWidenedAgainForWhatStaysTooLarge() {
        let huge = OverflowWatch.Row(id: 24, pid: siri, layer: 23, alpha: 1, bounds: CGRect(x: -1310, y: 300, width: 2000, height: 577))
        var watch = OverflowWatch()
        _ = watch.next(cutOff: huge, rows: [huge], front: front, now: 0)
        XCTAssertEqual(watch.next(cutOff: huge, rows: [huge], front: front, now: 0.5), .widen(CGSize(width: 2000, height: 577)))
        XCTAssertEqual(watch.next(cutOff: huge, rows: [huge], front: front, now: 1), .none)
        XCTAssertEqual(watch.next(cutOff: huge, rows: [huge], front: front, now: 1.5), .none)
    }

    func testAskedForWidthsAreKeptPerAppAndEndAtNormal() {
        let name = "WindowOverflowTests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: name)!
        defer { defaults.removePersistentDomain(forName: name) }
        XCTAssertEqual(WidenChoices.next(after: 1), 1.25)
        XCTAssertEqual(WidenChoices.next(after: 1.3), 1.5)
        XCTAssertNil(WidenChoices.next(after: 2))
        var choices = WidenChoices(defaults: defaults)
        choices.set(1.5, for: "com.example.wide")
        XCTAssertEqual(WidenChoices(defaults: defaults).factor("com.example.wide"), 1.5)
        XCTAssertNil(choices.factor("com.example.other"))
        choices.set(nil, for: "com.example.wide")
        XCTAssertNil(WidenChoices(defaults: defaults).factor("com.example.wide"))
    }
}
