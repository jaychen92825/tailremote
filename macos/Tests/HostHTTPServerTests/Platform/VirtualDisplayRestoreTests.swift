import AppKit
import XCTest
@testable import TailRemote

/// TailRemote started while the Mac's screens slept: macOS gives the saved
/// virtual display no mode then, so it is made when they wake.
@MainActor
final class VirtualDisplayRestoreTests: XCTestCase {
    private let center = NotificationCenter()

    /// A Mac that makes the display only while `awake`.
    private final class Mac {
        var awake = false
        var made: [Int] = []
        var tries = 0
    }

    private func displays(_ mac: Mac) throws -> PlatformDisplays {
        let file = FileManager.default.temporaryDirectory.appending(path: "virtual-\(UUID().uuidString).json")
        try Data(#"{"virtualDisplay":{"width":1385,"height":754,"hiDPI":true}}"#.utf8).write(to: file)
        let displays = PlatformDisplays(settingsURL: file)
        displays.applyVirtualHook = { width, _, _, rate in
            mac.tries += 1
            guard mac.awake else { throw PlatformError("no mode") }
            mac.made.append(width)
            return rate
        }
        displays.virtualDisplayIDProvider = { mac.made.isEmpty ? nil : 7 }
        return displays
    }

    private func wake() { center.post(name: NSWorkspace.screensDidWakeNotification, object: nil) }
    private func pause(_ seconds: Double = 0.15) async { try? await Task.sleep(for: .seconds(seconds)) }

    /// Starts as the app does: once, and then on waking.
    private func start(_ displays: PlatformDisplays, _ mac: Mac, done: @escaping @MainActor () -> Void) async {
        do { try await displays.restoreVirtual() } catch {
            displays.retryVirtualOnWake(center: center, waits: [0.02, 0.02], awake: { mac.awake }, done: done)
        }
    }

    func testItIsMadeOnceTheScreensWake() async throws {
        let mac = Mac(), displays = try displays(mac)
        var done = 0
        await start(displays, mac) { done += 1 }
        await pause()
        XCTAssertEqual(mac.tries, 1, "not again while they sleep")
        mac.awake = true
        wake()
        await pause()
        XCTAssertEqual(mac.made, [1385])
        XCTAssertEqual(done, 1)
        wake()
        await pause()
        XCTAssertEqual(mac.made, [1385], "only once")
    }

    func testTheNextWakeTriesAgain() async throws {
        let mac = Mac(), displays = try displays(mac)
        var done = 0
        await start(displays, mac) { done += 1 }
        wake()
        await pause()
        XCTAssertEqual(mac.tries, 3)
        XCTAssertEqual(done, 0)
        mac.awake = true
        wake()
        await pause()
        XCTAssertEqual(mac.made, [1385])
        XCTAssertEqual(done, 1)
    }

    func testAwakeAlreadyItIsTriedRightAway() async throws {
        let mac = Mac(), displays = try displays(mac)
        do { try await displays.restoreVirtual() } catch {}
        mac.awake = true
        displays.retryVirtualOnWake(center: center, waits: [0.02], awake: { true }) {}
        await pause()
        XCTAssertEqual(mac.made, [1385])
    }

    func testAViewerMadeOneMeanwhile() async throws {
        let mac = Mac(), displays = try displays(mac)
        var done = 0
        await start(displays, mac) { done += 1 }
        mac.awake = true
        try await displays.setVirtual(width: 1000, height: 800, hiDPI: true)
        wake()
        await pause()
        XCTAssertEqual(mac.made, [1000])
        XCTAssertEqual(done, 1)
    }

    func testRemovedMeanwhileItStaysAway() async throws {
        let mac = Mac(), displays = try displays(mac)
        await start(displays, mac) {}
        try displays.removeVirtual()
        mac.awake = true
        wake()
        await pause()
        XCTAssertEqual(mac.made, [])
    }
}
