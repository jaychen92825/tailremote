import CoreGraphics
import IOKit.hidsystem
import XCTest
@testable import TailRemote

/// TailRemote at the login window: what a phone may ask for there, whose
/// settings count, and what is installed. Nothing here is installed or typed.
final class LoginWindowTests: XCTestCase {
    private var home: URL!

    override func setUpWithError() throws {
        home = FileManager.default.temporaryDirectory.appending(path: "login-\(UUID().uuidString)")
        for folder in ["Library/Preferences", "Library/Application Support/TailRemote"] {
            try FileManager.default.createDirectory(at: home.appending(path: folder), withIntermediateDirectories: true)
        }
    }

    override func tearDown() { try? FileManager.default.removeItem(at: home) }

    // MARK: What a phone may ask for

    func testOnlyThePictureAndInputAreAnswered() {
        for (method, path) in [
            ("GET", "/"), ("GET", "/app.js"), ("GET", "/api/status"), ("GET", "/api/device"), ("GET", "/api/control-state"),
            ("POST", "/api/control-state"), ("POST", "/api/offer"), ("POST", "/api/sessions/a/disconnect"),
        ] { XCTAssertTrue(LoginWindowHost.allows(method: method, path: path), "\(method) \(path)") }
        for (method, path) in [
            ("GET", "/api/unlock"), ("POST", "/api/unlock"), ("GET", "/api/clipboard"), ("POST", "/api/clipboard"),
            ("GET", "/api/windows"), ("GET", "/api/apps"), ("POST", "/api/files/begin"), ("GET", "/api/files/offers"),
            ("POST", "/api/displays"), ("POST", "/api/away"), ("POST", "/api/mic"), ("POST", "/api/status"), ("GET", "/api/"),
        ] { XCTAssertFalse(LoginWindowHost.allows(method: method, path: path), "\(method) \(path)") }
    }

    func testTheOthersSayWhy() throws {
        let unlock = LoginWindowHost.refusal(path: "/api/unlock")
        XCTAssertEqual(unlock.status, 200)
        let refused = LoginWindowHost.refusal(path: "/api/windows")
        XCTAssertEqual(refused.status, 403)
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: refused.body) as? [String: Any])
        XCTAssertEqual(body["code"] as? String, "login-window")
    }

    // MARK: Whose settings

    private let bundleID = "test.tailremote"
    private func path(_ name: String) -> URL { home.appending(path: "Library/Application Support/TailRemote/\(name)") }

    private func write(enabled: Bool = true, url: String = "wss://signal.example/v1/ws", phones: String = "[{}]", settings: String? = nil) throws {
        let preferences: [String: Any] = [RemoteSettings.enabledKey: enabled, RemoteSettings.signalURLKey: url]
        try PropertyListSerialization.data(fromPropertyList: preferences, format: .binary, options: 0)
            .write(to: home.appending(path: "Library/Preferences/\(bundleID).plist"))
        try Data(repeating: 7, count: 32).write(to: path("remote-identity.key"))
        try Data(phones.utf8).write(to: path("remote-devices.json"))
        if let settings { try Data(settings.utf8).write(to: path("settings.json")) }
    }

    private func load() -> LoginWindowSettings? { LoginWindowSettings.load(home: home.path, bundleID: bundleID) }

    func testSettingsOfTheUser() throws {
        try write(settings: #"{"stayAwakeOnPower": true, "blankHostScreen": true}"#)
        let settings = try XCTUnwrap(load())
        XCTAssertEqual(settings.signalURL, "wss://signal.example/v1/ws")
        XCTAssertTrue(settings.stayAwake)

        // Only what is needed there is kept, and only for root.
        let folder = home.appending(path: "State")
        try settings.save(to: folder)
        let saved = try JSONSerialization.jsonObject(with: Data(contentsOf: folder.appending(path: "settings.json"))) as? [String: Any]
        XCTAssertEqual(saved.map { Array($0.keys) }, [PlatformStayAwake.settingKey])
        let key = try FileManager.default.attributesOfItem(atPath: folder.appending(path: "remote-identity.key").path)
        XCTAssertEqual((key[.posixPermissions] as? NSNumber)?.intValue, 0o600)
        let directory = try FileManager.default.attributesOfItem(atPath: folder.path)
        XCTAssertEqual((directory[.posixPermissions] as? NSNumber)?.intValue, 0o700)
    }

    func testNotOnlineWithoutP2POrPhones() throws {
        XCTAssertNil(load())
        try write(enabled: false)
        XCTAssertNil(load())
        try write(phones: "[]")
        XCTAssertNil(load())
        try write(url: "ws://signal.example")
        XCTAssertNil(load())
        try write()
        XCTAssertNotNil(load())
    }

    func testLinksAndOthersFilesDontCount() throws {
        try write()
        try FileManager.default.moveItem(at: path("remote-devices.json"), to: path("elsewhere.json"))
        try FileManager.default.createSymbolicLink(at: path("remote-devices.json"), withDestinationURL: path("elsewhere.json"))
        XCTAssertNil(load())
        let file = path("elsewhere.json").path
        XCTAssertNotNil(LoginWindowSettings.read(file, owner: getuid()))
        XCTAssertNil(LoginWindowSettings.read(file, owner: getuid() + 1))
        XCTAssertNil(LoginWindowSettings.read(file, owner: getuid(), limit: 1))
        XCTAssertNil(LoginWindowSettings.read(home.path, owner: getuid()))
    }

    // MARK: What is installed

    func testStateOfTheSwitch() {
        var agent = LoginWindowService.agent(home: "/Users/a")
        XCTAssertEqual(LoginWindowService.state(of: nil, home: "/Users/a"), .off)
        XCTAssertEqual(LoginWindowService.state(of: agent, home: "/Users/a"), .on)
        XCTAssertEqual(LoginWindowService.state(of: agent, home: "/Users/b"), .off)
        agent[LoginWindowService.revisionKey] = LoginWindowService.revision - 1
        XCTAssertEqual(LoginWindowService.state(of: agent, home: "/Users/a"), .outdated)
        XCTAssertEqual(agent["LimitLoadToSessionType"] as? String, "LoginWindow")
    }

    /// The copy belongs to root before it is checked, and is checked before it
    /// takes its place.
    func testInstallCommandChecksWhatItCopied() throws {
        let command = LoginWindowService.installCommand(app: "/Users/a/It's here.app", codeHash: "00ff", agent: Data("x".utf8))
        XCTAssertTrue(command.hasPrefix("set -e; "))
        XCTAssertTrue(command.contains(#"'/Users/a/It'\''s here.app'"#))
        let order = try ["/usr/bin/ditto", "/usr/sbin/chown -RP root:wheel", "/usr/bin/codesign --verify --strict -R '=cdhash H\"00ff\"'", "/bin/mv"]
            .map { try XCTUnwrap(command.range(of: $0)?.lowerBound, $0) }
        XCTAssertEqual(order, order.sorted())
    }

    // MARK: Input

    func testKeysKeepTheirModifiers() throws {
        let event = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true))
        event.flags = [.maskShift, .maskNonCoalesced]
        let hid = try XCTUnwrap(LoginWindowEvent(event))
        XCTAssertEqual(hid.type, UInt32(NX_KEYDOWN))
        XCTAssertEqual(hid.data.key.keyCode, 0)
        XCTAssertEqual(UInt64(hid.flags), CGEventFlags.maskShift.rawValue)
        XCTAssertEqual(hid.options, IOOptionBits(kIOHIDSetGlobalEventFlags))
    }

    func testClicksCarryTheirPlaceAndCount() throws {
        let event = try XCTUnwrap(CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: CGPoint(x: 120, y: 340), mouseButton: .left))
        event.setIntegerValueField(.mouseEventClickState, value: 2)
        let hid = try XCTUnwrap(LoginWindowEvent(event))
        XCTAssertEqual([hid.location.x, hid.location.y], [120, 340])
        XCTAssertEqual(hid.data.mouse.click, 2)
        XCTAssertNotEqual(hid.options & IOOptionBits(kIOHIDSetCursorPosition), 0)
        let scroll = try XCTUnwrap(CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: -3, wheel2: 1, wheel3: 0))
        let wheel = try XCTUnwrap(LoginWindowEvent(scroll))
        XCTAssertEqual([wheel.data.scrollWheel.deltaAxis1, wheel.data.scrollWheel.deltaAxis2], [-3, 1])
    }
}
