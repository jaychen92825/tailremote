import XCTest
@testable import TailRemote

/// Tailscale is the last way to the Mac: its address goes to the phone marked,
/// for later (tests/remote-path-order.test.mjs has the phone's side).
@MainActor
final class RemotePathOrderTests: XCTestCase {
    private let lan = "a=candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host"
    private let tailscale = "a=candidate:2 1 udp 2122260222 100.64.1.2 50000 typ host"

    func testHoldsBackOnlyTheTailscaleAddresses() {
        let sdp = ["v=0", lan, tailscale, "a=end-of-candidates", ""].joined(separator: "\r\n")
        XCTAssertEqual(
            RemoteConnect.holdBackTailscale(sdp),
            ["v=0", lan, "a=x-tr-tailscale:2 1 udp 2122260222 100.64.1.2 50000 typ host", "a=end-of-candidates", ""].joined(separator: "\r\n"))
    }

    func testLeavesAnAnswerWithoutTailscaleAlone() {
        let sdp = ["v=0", lan, "a=end-of-candidates", ""].joined(separator: "\r\n")
        XCTAssertEqual(RemoteConnect.holdBackTailscale(sdp), sdp)
    }

    func testOnlyTheCarrierGradeRangeIsTailscale() {
        XCTAssertTrue(RemoteConnect.isTailscale("100.64.0.1"))
        XCTAssertTrue(RemoteConnect.isTailscale("100.127.255.254"))
        XCTAssertFalse(RemoteConnect.isTailscale("100.63.0.1"))
        XCTAssertFalse(RemoteConnect.isTailscale("100.128.0.1"))
        XCTAssertFalse(RemoteConnect.isTailscale("192.168.1.5"))
    }
}
