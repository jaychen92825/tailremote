import Foundation
import XCTest
@testable import TailRemote

/// One Mac helping another past the disk password. The other Mac is macOS's
/// own sshd, run by this account on a port of its own with keys made for the
/// test; it shows the words macOS shows before the disk is unlocked.
final class DiskUnlockTests: XCTestCase {
    private var folder: URL!
    private var servers: [Process] = []
    private static let locked = "This system is locked. To unlock it, use a local\naccount name and password. Once successfully\nunlocked, you will be able to connect normally.\n"

    override func setUpWithError() throws {
        folder = FileManager.default.temporaryDirectory.appending(path: "disk-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    override func tearDown() {
        for server in servers { server.terminate(); server.waitUntilExit() }
        servers = []
        try? FileManager.default.removeItem(at: folder)
    }

    @discardableResult
    private func run(_ program: String, _ arguments: [String], wait: Bool = true) throws -> Process {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: program)
        process.arguments = arguments
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try process.run()
        if wait { process.waitUntilExit() }
        return process
    }

    /// A key pair; its public half as a card has it.
    private func key(_ name: String) throws -> String {
        try run("/usr/bin/ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", folder.path + "/" + name])
        let text = try String(contentsOf: folder.appending(path: name + ".pub"), encoding: .utf8)
        return text.split(separator: " ").prefix(2).joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func server(key: String, port: Int, locked: Bool) throws {
        let banner = folder.path + "/banner"
        try Self.locked.write(toFile: banner, atomically: true, encoding: .utf8)
        var arguments = ["-D", "-f", "/dev/null", "-p", String(port), "-h", folder.path + "/" + key, "-o", "ListenAddress=127.0.0.1",
                         "-o", "PidFile=none", "-o", "UsePAM=no",
                         // macOS starts its own for each connection, so it doesn't hold earlier ones against anyone.
                         "-o", "PerSourcePenalties=no", "-o", "PubkeyAuthentication=\(locked ? "no" : "yes")"]
        if locked { arguments += ["-o", "Banner=\(banner)", "-o", "KbdInteractiveAuthentication=no"] }
        servers.append(try run("/usr/sbin/sshd", arguments, wait: false))
        var tries = 0
        while DiskUnlock.answering(["127.0.0.1"], port: port).isEmpty, tries < 50 { tries += 1; usleep(100_000) }
    }

    private func card(_ key: String, hosts: [String] = ["127.0.0.1"]) -> DiskUnlock.Card {
        // Nobody's name: no real account gets a wrong password.
        .init(user: "tailremote-nobody", hosts: hosts, keys: [key])
    }

    private func unlocker(_ port: Int, neighbours: [String] = []) -> DiskUnlock {
        var unlock = DiskUnlock()
        unlock.port = port
        unlock.neighbours = { neighbours }
        return unlock
    }

    // MARK: Against a real sshd

    func testItKnowsAMacThatWaitsForItsDiskPassword() async throws {
        let key = try key("mac")
        try server(key: "mac", port: 18231, locked: true)
        let state = await unlocker(18231).look(for: card(key), thorough: false)
        XCTAssertEqual(state, .locked)
    }

    func testAMacThatRunsIsLeftAlone() async throws {
        let key = try key("mac")
        try server(key: "mac", port: 18232, locked: false)
        let state = try await unlocker(18232).unlock(card(key), password: "made-up")
        XCTAssertEqual(state, .running)
    }

    func testAnotherMachineGetsNoPassword() async throws {
        let key = try key("mac")
        _ = try self.key("other")
        try server(key: "other", port: 18233, locked: true)
        var unlock = unlocker(18233)
        unlock.helper = try helper(noting: "asked")
        let state = try await unlock.unlock(card(key), password: "made-up")
        XCTAssertEqual(state, .unrecognized)
        XCTAssertFalse(FileManager.default.fileExists(atPath: folder.path + "/asked"))
    }

    func testAWrongPasswordIsSentOnceAndRefused() async throws {
        let key = try key("mac")
        try server(key: "mac", port: 18234, locked: true)
        var unlock = unlocker(18234)
        unlock.helper = try helper(noting: "asked")
        let state = try await unlock.unlock(card(key), password: "made-up ä1'\"$")
        XCTAssertEqual(state, .wrongPassword)
        XCTAssertEqual(try String(contentsOfFile: folder.path + "/asked", encoding: .utf8), "made-up ä1'\"$|")
    }

    func testItIsFoundUnderAnotherAddress() async throws {
        let key = try key("mac")
        try server(key: "mac", port: 18235, locked: true)
        let moved = card(key, hosts: ["127.0.0.2"])
        let unlock = unlocker(18235, neighbours: ["127.0.0.1"])
        let quick = await unlock.look(for: moved, thorough: false)
        XCTAssertEqual(quick, .missing)
        let thorough = await unlock.look(for: moved, thorough: true)
        XCTAssertEqual(thorough, .locked)
    }

    /// Stands in for the program ssh asks: passes the pipe on, and notes what came.
    private func helper(noting name: String) throws -> String {
        let path = folder.path + "/helper"
        let note = folder.path + "/" + name
        try "#!/bin/sh\nanswer=$(cat \"$TAILREMOTE_SSH_ANSWER\")\nprintf '%s|' \"$answer\" >> '\(note)'\nprintf '%s\\n' \"$answer\"\n"
            .write(toFile: path, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: path)
        return path
    }

    // MARK: With a stand-in for ssh

    func testTheRightPasswordIsTaken() async throws {
        // Locked when asked without a password; hangs up when it gets the right one.
        let ssh = folder.path + "/ssh"
        try """
        #!/bin/sh
        case "$*" in *PreferredAuthentications=none*) echo "This system is locked. To unlock it, use" >&2; echo "x@y: Permission denied (password)." >&2; exit 255;; esac
        case "$*" in *right*) echo leaked >&2;; esac
        [ "$("$SSH_ASKPASS" "x@y's password:")" = right ] && { echo "Connection to y closed by remote host." >&2; exit 255; }
        echo "x@y: Permission denied (password)." >&2; exit 255
        """.write(toFile: ssh, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: ssh)
        var unlock = DiskUnlock()
        unlock.ssh = ssh
        unlock.helper = try helper(noting: "asked")
        let taken = try await unlock.unlock(card("k"), password: "right")
        XCTAssertEqual(taken, .sent)
        let refused = try await unlock.unlock(card("k"), password: "wrong")
        XCTAssertEqual(refused, .wrongPassword)
    }

    func testALostConnectionIsNotAPasswordSent() async throws {
        let ssh = folder.path + "/ssh"
        try """
        #!/bin/sh
        case "$*" in *PreferredAuthentications=none*) echo "x@y: Permission denied (password)." >&2; exit 255;; esac
        echo "Connection reset by y port 22" >&2; exit 255
        """.write(toFile: ssh, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: ssh)
        var unlock = DiskUnlock()
        unlock.ssh = ssh
        let state = try await unlock.unlock(card("k"), password: "made-up")
        XCTAssertEqual(state, .missing)
    }

    func testWhatIsNoPasswordIsRefused() async {
        for text in ["", "two\nlines", String(repeating: "x", count: 2000)] {
            do {
                _ = try await DiskUnlock().unlock(card("k"), password: text)
                XCTFail("accepted")
            } catch { XCTAssertEqual((error as? PlatformError)?.status, 400) }
        }
    }

    // MARK: Cards

    func testACardHoldsOnlyWhatBelongsThere() throws {
        let key = "ssh-ed25519 " + String(repeating: "A", count: 68)
        let good: [String: Any] = ["name": "Mac", "user": "someone", "hosts": ["Some-Mac.local", "192.168.1.5"], "keys": [key]]
        XCTAssertEqual(try DiskUnlock.card(from: good), .init(user: "someone", hosts: ["Some-Mac.local", "192.168.1.5"], keys: [key]))
        for (field, value) in [
            ("user", "-oProxyCommand=x" as Any), ("user", "a b"), ("user", ""), ("user", "a\n"),
            ("hosts", ["example.com"]), ("hosts", ["8.8.8.8"]), ("hosts", ["-x.local"]), ("hosts", ["a.local\nb"]), ("hosts", [String]()),
            ("keys", ["ssh-ed25519 short"]), ("keys", [key + "\n* " + key]), ("keys", [String]()), ("keys", "x"),
        ] {
            var bad = good
            bad[field] = value
            XCTAssertThrowsError(try DiskUnlock.card(from: bad), "\(field): \(value)")
        }
        XCTAssertThrowsError(try DiskUnlock.card(from: nil))
    }

    func testTheNeighbourhoodIsTheHomeNetworkWithoutThisMac() {
        func at(_ ip: String) -> LANInterface { LANInterface(name: "en0", mac: "", ip: ip, broadcast: "", subnet: "") }
        let near = DiskUnlock.neighbourhood([at("192.168.7.20"), at("192.168.7.21"), at("8.8.4.4")])
        XCTAssertEqual(near.count, 252)
        XCTAssertTrue(near.contains("192.168.7.1"))
        XCTAssertFalse(near.contains("192.168.7.20"))
        XCTAssertTrue(DiskUnlock.neighbourhood([]).isEmpty)
    }
}
