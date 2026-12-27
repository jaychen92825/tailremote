import AppKit
import Foundation

/// The port this Mac's page is served on. Only one app can have it: the
/// official TailRemote uses the same one, and whichever opens first keeps it.
enum LocalPort {
    /// Whether a server could start on the port now (the same bind the real
    /// one does, given back at once). After an app that had it ends, macOS
    /// keeps it for up to half a minute for connections just closed.
    static func isFree(_ port: UInt16) -> Bool { canBind(port, pastLeftovers: false) }

    /// Whether a running program has the port, not just such leftovers.
    static func isHeld(_ port: UInt16) -> Bool { !canBind(port, pastLeftovers: true) }

    private static func canBind(_ port: UInt16, pastLeftovers: Bool) -> Bool {
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return true }
        defer { Darwin.close(fd) }
        if pastLeftovers {
            var on: Int32 = 1
            setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &on, socklen_t(MemoryLayout<Int32>.size))
        }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = port.bigEndian
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        return bound == 0 || errno != EADDRINUSE
    }

    @MainActor static var officialAppRunning: Bool {
        AppIdentity.isTouchExperiment
            && !NSRunningApplication.runningApplications(withBundleIdentifier: AppIdentity.officialBundleIdentifier).isEmpty
    }

    @MainActor static var heldByOfficialApp: String {
        AppLanguage.tr("The official TailRemote is open and only one can run. Quit it, and this one goes on by itself.",
                       "官方版 TailRemote 正开着，两个不能同时用。退出官方版，这里会自动接上。")
    }

    @MainActor static var heldByAnother: String {
        AppLanguage.tr("Another app is using port \(TSAccess.localPort). Quit it, and TailRemote goes on by itself.",
                       "端口 \(TSAccess.localPort) 被别的程序占用。退出那个程序，TailRemote 会自动接上。")
    }

    @MainActor static func isBusyMessage(_ text: String) -> Bool { text == heldByOfficialApp || text == heldByAnother }
}
