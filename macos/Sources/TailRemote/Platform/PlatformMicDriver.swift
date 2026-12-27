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
        let dest = shellQuote(installedPath)
        let command = [
            "set -e",
            "/bin/mkdir -p /Library/Audio/Plug-Ins/HAL",
            "/bin/rm -rf \(dest)",
            "/usr/bin/ditto \(shellQuote(source.path)) \(dest)",
            // Files from a download carry a mark that can stop the plug-in loading.
            "/usr/bin/xattr -dr com.apple.quarantine \(dest) 2>/dev/null || true",
            "/usr/sbin/chown -R root:wheel \(dest)",
            restartSoundService,
        ].joined(separator: "; ")
        try await runAsAdministrator(command, prompt: await AppLanguage.tr("TailRemote wants to install TailRemote Microphone.", "TailRemote 要安装 TailRemote 麦克风。"))
    }

    /// Removes the plug-in and restarts the sound service.
    static func uninstall() async throws {
        let command = [
            "/bin/rm -rf \(shellQuote(installedPath))",
            restartSoundService,
        ].joined(separator: "; ")
        try await runAsAdministrator(command, prompt: await AppLanguage.tr("TailRemote wants to remove TailRemote Microphone.", "TailRemote 要移除 TailRemote 麦克风。"))
    }

    private static let restartSoundService =
        "/bin/launchctl kickstart -k system/com.apple.audio.coreaudiod 2>/dev/null || /usr/bin/killall coreaudiod 2>/dev/null || true"

    private static func shellQuote(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }

    /// Runs a shell command as root after the system password dialog.
    /// Throws a 409 error when the user cancels the dialog.
    private static func runAsAdministrator(_ command: String, prompt: String) async throws {
        let script = """
        on run argv
        do shell script (item 1 of argv) with prompt (item 2 of argv) with administrator privileges
        end run
        """
        let status: Int32 = try await withCheckedThrowingContinuation { continuation in
            let proc = Process()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
            proc.arguments = ["-e", script, "--", command, prompt]
            proc.standardOutput = FileHandle.nullDevice
            let errPipe = Pipe()
            proc.standardError = errPipe
            proc.terminationHandler = { p in
                let err = String(data: errPipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
                if p.terminationStatus != 0, err.contains("-128") {
                    continuation.resume(throwing: PlatformError("The password dialog was cancelled.", status: 409))
                } else if p.terminationStatus != 0 {
                    let line = err.trimmingCharacters(in: .whitespacesAndNewlines)
                    continuation.resume(throwing: PlatformError(line.isEmpty ? "The command failed." : line, status: 500))
                } else {
                    continuation.resume(returning: p.terminationStatus)
                }
            }
            do {
                try proc.run()
            } catch {
                continuation.resume(throwing: error)
            }
        }
        _ = status
    }
}
