import Foundation
import Security

// "Connect at the login window": after a restart macOS waits there, and an
// ordinary app doesn't run before somebody logs in. A launch agent for the
// login window does. macOS runs it as root, so it must not start anything the
// user's own programs could change: it runs a copy of this app that belongs to
// root, made with the administrator password. What it does there is in
// LoginWindowHost.swift.
//
// Before that point only macOS's own programs run: with FileVault on, the disk
// password comes first, typed at the Mac or over SSH.
//
// To remove it by hand:
//   sudo rm -rf "/Library/LaunchAgents/io.github.jaychen92825.tailremote.touch.loginwindow.plist" \
//     "/Library/Application Support/TailRemote Touch Login"
enum LoginWindowService {
    /// Goes up when the copy has to be made again; until then an update of the
    /// app leaves it (and the password dialog) alone.
    static let revision = 1

    static let label = AppIdentity.touchBundleIdentifier + ".loginwindow"
    static let folder = "/Library/Application Support/TailRemote Touch Login"
    static let agentPath = "/Library/LaunchAgents/" + label + ".plist"
    static let revisionKey = "TailRemoteRevision"
    private static let appName = "TailRemote Touch.app"

    enum State: Equatable {
        case off, on
        /// On, with a copy from before a change to it.
        case outdated
    }

    /// Only the Touch app has the permissions for it.
    static var available: Bool { AppIdentity.isTouchExperiment }

    static var state: State {
        state(of: NSDictionary(contentsOfFile: agentPath) as? [String: Any], home: NSHomeDirectory())
    }

    static func state(of agent: [String: Any]?, home: String) -> State {
        // Turned on by another account of this Mac: it serves that one's phones.
        guard let agent, (agent["ProgramArguments"] as? [String])?.last == home else { return .off }
        return (agent[revisionKey] as? Int ?? 0) < revision ? .outdated : .on
    }

    static func agent(home: String) -> [String: Any] {
        [
            "Label": label,
            "ProgramArguments": ["\(folder)/\(appName)/Contents/MacOS/TailRemote", LoginWindowHost.flag, home],
            "LimitLoadToSessionType": "LoginWindow",
            "RunAtLoad": true,
            "KeepAlive": true,
            "ProcessType": "Interactive",
            revisionKey: revision,
        ]
    }

    /// The copy is checked after it belongs to root, against the program that
    /// is running now, so nothing can be slipped in while it is being made.
    static func installCommand(app: String, codeHash: String, agent: Data) -> String {
        let quote = AdminCommand.quote
        let fresh = folder + "/New"
        return [
            "set -e",
            "/bin/mkdir -p \(quote(folder))",
            "/usr/sbin/chown root:wheel \(quote(folder))",
            "/bin/chmod 755 \(quote(folder))",
            "/bin/rm -rf \(quote(fresh))",
            "/bin/mkdir -m 700 \(quote(fresh))",
            "trap \(quote("/bin/rm -rf " + quote(fresh))) EXIT",
            "/usr/bin/ditto --noqtn \(quote(app)) \(quote("\(fresh)/\(appName)"))",
            "/usr/sbin/chown -RP root:wheel \(quote(fresh))",
            "/bin/chmod -RP go-w \(quote(fresh))",
            "/usr/bin/codesign --verify --strict -R \(quote("=cdhash H\"\(codeHash)\"")) \(quote("\(fresh)/\(appName)"))",
            "/bin/rm -rf \(quote("\(folder)/\(appName)"))",
            "/bin/mv \(quote("\(fresh)/\(appName)")) \(quote("\(folder)/\(appName)"))",
            "/bin/mkdir -p /Library/LaunchAgents",
            "/bin/rm -f \(quote(agentPath))",
            "/bin/echo \(agent.base64EncodedString()) | /usr/bin/base64 -D > \(quote(agentPath))",
            "/usr/sbin/chown root:wheel \(quote(agentPath))",
            "/bin/chmod 644 \(quote(agentPath))",
        ].joined(separator: "; ")
    }

    static let removeCommand = "/bin/rm -f \(AdminCommand.quote(agentPath)); /bin/rm -rf \(AdminCommand.quote(folder))"

    /// Starts to work the next time the login window shows.
    static func install() async throws {
        guard let hash = ownCodeHash() else { throw PlatformError("This copy of TailRemote isn't signed.", status: 409) }
        let agent = try PropertyListSerialization.data(fromPropertyList: agent(home: NSHomeDirectory()), format: .xml, options: 0)
        try await AdminCommand.run(
            installCommand(app: Bundle.main.bundlePath, codeHash: hash, agent: agent),
            prompt: await AppLanguage.tr("TailRemote wants to be reachable at the login window.", "TailRemote 要在登录界面也能连接。")
        )
        // Not a second app to open: only macOS starts the copy.
        let tool = Process()
        tool.executableURL = URL(fileURLWithPath: "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister")
        tool.arguments = ["-u", "\(folder)/\(appName)"]
        tool.standardOutput = FileHandle.nullDevice
        tool.standardError = FileHandle.nullDevice
        try? tool.run()
    }

    static func remove() async throws {
        try await AdminCommand.run(
            removeCommand,
            prompt: await AppLanguage.tr("TailRemote wants to stop being reachable at the login window.", "TailRemote 要关闭登录界面的连接。")
        )
    }

    private static func ownCodeHash() -> String? {
        var code: SecCode?
        var file: SecStaticCode?
        var info: CFDictionary?
        guard SecCodeCopySelf([], &code) == errSecSuccess, let code,
              SecCodeCopyStaticCode(code, [], &file) == errSecSuccess, let file,
              SecCodeCopySigningInformation(file, [], &info) == errSecSuccess,
              let hash = (info as? [String: Any])?[kSecCodeInfoUnique as String] as? Data else { return nil }
        return hash.map { String(format: "%02x", $0) }.joined()
    }
}
