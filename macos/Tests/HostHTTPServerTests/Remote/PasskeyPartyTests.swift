import XCTest
@testable import TailRemote

final class PasskeyPartyTests: XCTestCase {
    private func party(_ signal: String) -> (rpID: String, origin: String)? {
        RemoteSettings.passkeyParty(for: URL(string: signal)!)
    }

    func testTheRemotePageIsTheSignalingServersName() {
        let page = party("wss://Signal.Example.com")
        XCTAssertEqual(page?.rpID, "signal.example.com")
        XCTAssertEqual(page?.origin, "https://signal.example.com")
        XCTAssertEqual(party("wss://signal.example.com:443")?.origin, "https://signal.example.com")
        XCTAssertEqual(party("wss://signal.example.com:8443")?.origin, "https://signal.example.com:8443")
        XCTAssertEqual(party("wss://signal.example.com:8443")?.rpID, "signal.example.com")
    }

    func testAddressesThatCannotHavePasskeys() {
        XCTAssertNil(party("ws://localhost:8787"))
        XCTAssertNil(party("wss://localhost"))
        XCTAssertNil(party("wss://192.0.2.7"))
        XCTAssertNil(party("wss://[2001:db8::1]"))
    }
}
