import AppKit
import Foundation
import Network

// TailRemote at the login window (`TailRemote --login-window <home>`), started
// there by macOS once LoginWindowService is turned on. A paired phone sees the
// login window and can type the password, and nothing else: no files, apps,
// clipboard, microphone or settings. It connects over P2P only (on the same
// network or across the internet); Tailscale starts after the login. The Mac
// password saved for unlocking from a phone stays in the user's Keychain: this
// never asks for it.
//
// This runs as root, for the user whose phones are paired:
//   - who may connect is read from that user's files each time, and only plain
//     files that belong to that user count;
//   - nothing is ever written to the user's folder. What the parts of the app
//     used here save goes to a folder of root's own;
//   - no port is opened: requests come only through a paired phone's
//     encrypted connection, and only those in `allows` are answered.
//
// The desktop's own TailRemote has the same identity on the signaling server,
// so this one only goes online while that one isn't running. After the login
// macOS ends it, and the phone connects again to the desktop.

/// What the login window needs from the user's settings.
struct LoginWindowSettings: Equatable {
    var identity: Data
    var phones: Data
    var signalURL: String
    var stunServers: [String]?
    var stayAwake: Bool

    /// nil when P2P is off or no phone is paired.
    static func load(home: String, bundleID: String = AppIdentity.bundleIdentifier) -> LoginWindowSettings? {
        var info = stat()
        guard stat(home, &info) == 0 else { return nil }
        let owner = info.st_uid
        func file(_ path: String) -> Data? { read(home + "/Library/" + path, owner: owner) }
        guard let raw = file("Preferences/\(bundleID).plist"),
              let preferences = try? PropertyListSerialization.propertyList(from: raw, format: nil) as? [String: Any],
              preferences[RemoteSettings.enabledKey] as? Bool == true,
              let url = preferences[RemoteSettings.signalURLKey] as? String, RemoteSettings.validatedSignalURL(url) != nil,
              let identity = file("Application Support/TailRemote/remote-identity.key"), identity.count == 32,
              let phones = file("Application Support/TailRemote/remote-devices.json"),
              let list = try? JSONSerialization.jsonObject(with: phones) as? [Any], !list.isEmpty else { return nil }
        let settings = file("Application Support/TailRemote/settings.json")
            .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        return LoginWindowSettings(
            identity: identity, phones: phones, signalURL: url,
            stunServers: preferences[RemoteSettings.stunKey] as? [String],
            stayAwake: settings?[PlatformStayAwake.settingKey] as? Bool == true
        )
    }

    /// A link could point root at anybody's file, so links don't count.
    static func read(_ path: String, owner: uid_t, limit: Int = 1 << 20) -> Data? {
        let fd = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
        guard fd >= 0 else { return nil }
        let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        var info = stat()
        guard fstat(fd, &info) == 0, info.st_mode & S_IFMT == S_IFREG, info.st_uid == owner, info.st_size <= limit else { return nil }
        return try? handle.read(upToCount: limit)
    }

    /// Into root's folder, where the app's own code looks for them.
    func save(to folder: URL) throws {
        try? FileManager.default.removeItem(at: folder)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let settings: [String: Any] = stayAwake ? [PlatformStayAwake.settingKey: true] : [:]
        for (name, data) in [
            ("remote-identity.key", identity), ("remote-devices.json", phones),
            ("settings.json", try JSONSerialization.data(withJSONObject: settings)),
        ] {
            let file = folder.appending(path: name)
            try data.write(to: file)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
        }
    }
}

@MainActor
final class LoginWindowHost {
    nonisolated static let flag = "--login-window"
    /// This process serves the login window (set once, before anything else runs).
    nonisolated(unsafe) static private(set) var active = false

    /// What a phone may ask for here. The page itself, its pictures and
    /// scripts are outside /api/.
    nonisolated static func allows(method: String, path: String) -> Bool {
        guard path.hasPrefix("/api/") else { return true }
        switch (method, path) {
        case ("GET", "/api/status"), ("GET", "/api/device"), ("GET", "/api/control-state"),
             ("POST", "/api/control-state"), ("POST", "/api/offer"): return true
        default: return path.hasPrefix("/api/sessions/")
        }
    }

    nonisolated static func refusal(path: String) -> HostResponse {
        // The page asks this to decide whether to show its unlock button.
        if path == "/api/unlock", let none = try? HostResponse.json(["available": false]) { return none }
        return .error("Available after someone logs in to this Mac.", status: 403, code: "login-window")
    }

    static func run(home: String?) -> Never {
        guard let home, home.hasPrefix("/") else { exit(64) }
        active = true
        let host = LoginWindowHost(home: home)
        let app = NSApplication.shared
        app.setActivationPolicy(.accessory)
        host.watch()
        withExtendedLifetime(host) { app.run() }
        exit(0)
    }

    private let home: String
    /// Started by hand in a login session, for trying it out.
    private let trial = getuid() != 0
    private var settings: LoginWindowSettings?
    private var host: HostController?
    private var remote: RemoteConnect?
    private var pathMonitor: NWPathMonitor?
    private var endSignal: DispatchSourceSignal?

    private init(home: String) { self.home = home }

    private func watch() {
        // How macOS ends it when somebody logs in: tell the phone, so it
        // looks for the desktop at once.
        signal(SIGTERM, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global(qos: .userInteractive))
        source.setEventHandler { [weak self] in
            Task { @MainActor in self?.end("macOS ended it") }
            // Never holds up the login, whatever the main thread is doing.
            DispatchQueue.global(qos: .userInteractive).asyncAfter(deadline: .now() + 2) { _exit(0) }
        }
        source.resume()
        endSignal = source
        remoteLog.notice("login window: waiting to go online")
        Task { @MainActor [weak self] in
            while let self {
                self.look()
                try? await Task.sleep(for: .seconds(2))
            }
        }
    }

    private func look() {
        let wanted = isShowing && (trial || !Self.desktopIsRunning()) ? LoginWindowSettings.load(home: home) : nil
        guard wanted != settings else { return }
        // Changed, or not needed any more: macOS starts a new one, which
        // begins with what holds then.
        if settings != nil { return end(wanted == nil ? "no longer needed" : "the settings changed") }
        guard let wanted else { return }
        do {
            try start(wanted)
            settings = wanted
        } catch {
            remoteLog.error("login window: \(error.localizedDescription, privacy: .public)")
        }
    }

    /// This session has the screen, rather than one in the background.
    private var isShowing: Bool {
        (CGSessionCopyCurrentDictionary() as? [String: Any])?[kCGSessionOnConsoleKey as String] as? Bool == true
    }

    /// Somebody's own TailRemote runs, here or in a session in the background.
    private static func desktopIsRunning() -> Bool {
        var pids = [pid_t](repeating: 0, count: 8192)
        let count = Int(proc_listallpids(&pids, Int32(pids.count * MemoryLayout<pid_t>.size)))
        return pids.prefix(max(0, count)).contains { pid in
            var info = proc_bsdshortinfo()
            let size = Int32(MemoryLayout<proc_bsdshortinfo>.size)
            guard proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, &info, size) == size, info.pbsi_uid != 0 else { return false }
            var path = [CChar](repeating: 0, count: 4 * Int(MAXPATHLEN))
            guard proc_pidpath(pid, &path, UInt32(path.count)) > 0 else { return false }
            return isDesktopApp(String(cString: path))
        }
    }

    nonisolated static func isDesktopApp(_ program: String, bundleID: String = AppIdentity.bundleIdentifier) -> Bool {
        let inside = "/Contents/MacOS/TailRemote"
        guard program.hasSuffix(inside) else { return false }
        let info = NSDictionary(contentsOfFile: program.dropLast(inside.count) + "/Contents/Info.plist")
        return info?["CFBundleIdentifier"] as? String == bundleID
    }

    private func start(_ settings: LoginWindowSettings) throws {
        let folder = URL(fileURLWithPath: trial ? home + "/State" : LoginWindowService.folder + "/State")
        try settings.save(to: folder)
        let file = folder.appending(path: "settings.json")
        setenv("TAILREMOTE_SETTINGS_PATH", file.path, 1)
        var defaults: [String: Any] = [RemoteSettings.enabledKey: true, RemoteSettings.signalURLKey: settings.signalURL]
        defaults[RemoteSettings.stunKey] = settings.stunServers
        // Comes before anything saved for the account this runs as, and is
        // never written to disk.
        UserDefaults.standard.setVolatileDomain(defaults, forName: UserDefaults.argumentDomain)

        let host = HostController(displays: PlatformDisplays(settingsURL: file))
        host.atLoginWindow = true
        let nothing: @Sendable () -> PlatformError = { PlatformError("Not available at the login window.", status: 403) }
        // Never listens; it only answers what comes through the phone's connection.
        let server = HostHTTPServer(
            webRoot: Bundle.main.resourceURL!.appendingPathComponent("Web"), port: 0,
            handler: { await host.handle($0) },
            createUpload: { _, _, _, _, _, _ in throw nothing() },
            downloadLookup: { _ in nil }
        )
        let remote = RemoteConnect(dispatch: { request in
            guard Self.allows(method: request.method, path: request.path) else { return Self.refusal(path: request.path) }
            return await server.tunnelResponse(request)
        })
        remote.onRevoked = { phoneID in host.media.endRemoteViewers(phoneID: phoneID) }
        self.host = host
        self.remote = remote
        remote.apply()

        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak remote] path in
            guard path.status == .satisfied else { return }
            Task { @MainActor in remote?.checkConnection() }
        }
        monitor.start(queue: .global(qos: .utility))
        pathMonitor = monitor
    }

    private func end(_ why: String) {
        remoteLog.notice("login window: \(why, privacy: .public)")
        remote?.stop()
        host?.media.closeAll()
        // For the goodbye to get out. Not exit(), which waits for a video
        // encoder that macOS hasn't started yet.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { _exit(0) }
    }
}
