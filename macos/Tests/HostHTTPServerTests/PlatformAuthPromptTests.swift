import XCTest
@testable import TailRemote

final class PlatformAuthPromptTests: XCTestCase {
    func testUserNameMatchesAccountOrFullName() {
        XCTAssertTrue(PlatformAuthPrompt.userNameMatches("jay", short: "jay", full: "Jay Chen"))
        XCTAssertTrue(PlatformAuthPrompt.userNameMatches(" Jay Chen ", short: "jay", full: "Jay Chen"))
        XCTAssertTrue(PlatformAuthPrompt.userNameMatches("JAY", short: "jay", full: "Jay Chen"))
    }

    func testOtherOrEmptyUserNameDoesNotMatch() {
        XCTAssertFalse(PlatformAuthPrompt.userNameMatches("", short: "jay", full: "Jay Chen"))
        XCTAssertFalse(PlatformAuthPrompt.userNameMatches("admin", short: "jay", full: "Jay Chen"))
        XCTAssertFalse(PlatformAuthPrompt.userNameMatches("Jay", short: "jay2", full: ""))
    }

    func testUsePasswordTitles() {
        XCTAssertTrue(PlatformAuthPrompt.isUsePasswordTitle("Use Password…"))
        XCTAssertTrue(PlatformAuthPrompt.isUsePasswordTitle("使用密码…"))
        XCTAssertTrue(PlatformAuthPrompt.isUsePasswordTitle("使用密碼..."))
        XCTAssertFalse(PlatformAuthPrompt.isUsePasswordTitle("Cancel"))
        XCTAssertFalse(PlatformAuthPrompt.isUsePasswordTitle("Allow"))
        XCTAssertFalse(PlatformAuthPrompt.isUsePasswordTitle("Change Password…"))
    }
}
