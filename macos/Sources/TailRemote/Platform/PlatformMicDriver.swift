import Foundation

// Installs and removes TailRemote Microphone, the Core Audio plug-in bundled
// at Contents/PlugIns/TailRemoteMic.driver (built from macos/MicDriver).
// macOS loads such plug-ins only from /Library/Audio/Plug-Ins/HAL, which needs
// the administrator password, so both steps go through the system's own
// password dialog (osascript "with administrator privileges"). After copying
// or removing the bundle the sound service restarts, which cuts the Mac's
// sound for a second or two.
//
// To remove it by hand (for example if the Mac has no sound because of it):
//   sudo rm -rf /Library/Audio/Plug-Ins/HAL/TailRemoteMic.driver
//   sudo killall coreaudiod
enum PlatformMicDriver {
    static let installedPath = "/Library/Audio/Plug-Ins/HAL/TailRemoteMic.driver"

    static var bundledURL: URL? {
        let url = Bundle.main.bundleURL.appendingPathComponent("Contents/PlugIns/TailRemoteMic.driver")
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }

    static var isInstalled: Bool { FileManager.default.fileExists(atPath: installedPath) }

    /// Whether the installed copy is older than the one in the app.
    static var needsUpdate: Bool {
        guard isInstalled, let bundled = bundledURL else { return false }
        return version(at: bundled) != version(at: URL(fileURLWithPath: installedPath))
    }

    private static func version(at url: URL) -> String? {
        let plist = url.appendingPathComponent("Contents/Info.plist")
        guard let dict = NSDictionary(contentsOf: plist) else { return nil }
        return dict["CFBundleVersion"] as? String
    }

    /// Copies the bundled plug-in into place and restarts the sound service.
    static func install() async throws {
        guard let source = bundledURL else {
            throw PlatformError("This build of TailRemote has no microphone plug-in.", status: 409)
        }
        let dest = AdminCommand.quote(installedPath)
        let command = [
            "set -e",
            "/bin/mkdir -p /Library/Audio/Plug-Ins/HAL",
            "/bin/rm -rf \(dest)",
            "/usr/bin/ditto \(AdminCommand.quote(source.path)) \(dest)",
            // Files from a download carry a mark that can stop the plug-in loading.
            "/usr/bin/xattr -dr com.apple.quarantine \(dest) 2>/dev/null || true",
            "/usr/sbin/chown -R root:wheel \(dest)",
            restartSoundService,
        ].joined(separator: "; ")
        try await AdminCommand.run(command, prompt: await AppLanguage.tr("TailRemote wants to install TailRemote Microphone.", "TailRemote 要安装 TailRemote 麦克风。"))
    }

    /// Removes the plug-in and restarts the sound service.
    static func uninstall() async throws {
        let command = [
            "/bin/rm -rf \(AdminCommand.quote(installedPath))",
            restartSoundService,
        ].joined(separator: "; ")
        try await AdminCommand.run(command, prompt: await AppLanguage.tr("TailRemote wants to remove TailRemote Microphone.", "TailRemote 要移除 TailRemote 麦克风。"))
    }

    private static let restartSoundService =
        "/bin/launchctl kickstart -k system/com.apple.audio.coreaudiod 2>/dev/null || /usr/bin/killall coreaudiod 2>/dev/null || true"
}
