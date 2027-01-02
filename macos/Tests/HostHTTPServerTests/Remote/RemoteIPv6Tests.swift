import XCTest
@testable import TailRemote

/// The Mac's own IPv6 address goes to the phone too, for networks where IPv4
/// finds no direct path, and behind the public IPv4 one.
@MainActor
final class RemoteIPv6Tests: XCTestCase {
    func testOnlyAddressesThatWorkAcrossTheInternetCount() {
        for good in ["2400:79e0:a01:5c40::b82", "2001:db8::1", "3fff::1"] {
            XCTAssertTrue(RemoteConnect.isInternetIPv6(good), good)
        }
        for bad in ["fe80::1", "fd7a:115c:a1e0::1", "fd00::1", "::1", "::ffff:192.168.1.5", "192.168.1.5", "example", ""] {
            XCTAssertFalse(RemoteConnect.isInternetIPv6(bad), bad)
        }
    }

    func testRanksIPv6BehindThePublicIPv4Address() {
        let lan = "a=candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host generation 0"
        let v4 = "a=candidate:3 1 udp 1686052607 203.0.113.9 40000 typ srflx raddr 192.168.1.5 rport 50000 generation 0"
        let sdp = ["v=0", lan, "a=candidate:2 1 udp 2122259967 2001:db8::5 50000 typ host generation 0", v4, "a=end-of-candidates", ""]
            .joined(separator: "\r\n")
        XCTAssertEqual(
            RemoteConnect.rankIPv6Last(sdp),
            ["v=0", lan, "a=candidate:2 1 udp 1685921535 2001:db8::5 50000 typ host generation 0", v4, "a=end-of-candidates", ""].joined(separator: "\r\n"))
    }

    func testTheAddressItFindsIsOne() {
        if let own = RemoteConnect.internetIPv6Address() { XCTAssertTrue(RemoteConnect.isInternetIPv6(own)) }
        XCTAssertFalse(RemoteConnect.directAddresses().isEmpty)
    }
}
