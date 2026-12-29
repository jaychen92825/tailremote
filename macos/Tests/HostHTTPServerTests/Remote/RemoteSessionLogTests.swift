import XCTest
@testable import TailRemote

final class RemoteSessionLogTests: XCTestCase {
    func testAnEndedConnectionSaysWhoWentAway() {
        XCTAssertEqual(RemoteControlSession.ending(silentFor: 0.4), "closed by the phone")
        // A page in the background is heard every 15 s only.
        XCTAssertEqual(RemoteControlSession.ending(silentFor: 15.8), "closed by the phone")
        XCTAssertEqual(RemoteControlSession.ending(silentFor: 30.2), "nothing heard from the phone for 30 s")
    }

    func testANoteFromThePhoneIsOneShortPlainLine() {
        XCTAssertNil(RemoteControlSession.note(Data()))
        XCTAssertEqual(RemoteControlSession.note(Data("path Relay udp, 38 ms, after 3.2 s of silence".utf8)), "path Relay udp, 38 ms, after 3.2 s of silence")
        XCTAssertEqual(RemoteControlSession.note(Data("a\n[fake] \u{1b}[31mb%@\u{4e2d}".utf8)), "afake 31mb")
        XCTAssertEqual(RemoteControlSession.note(Data(repeating: 0x61, count: 5000))?.count, 160)
        XCTAssertNil(RemoteControlSession.note(Data([0xff, 0xfe, 0x00])))
    }
}
