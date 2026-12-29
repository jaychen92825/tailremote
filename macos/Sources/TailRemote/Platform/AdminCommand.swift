import Foundation

/// Shell commands that need the administrator password.
enum AdminCommand {
    static func quote(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }

    static let cancelled = PlatformError("The password dialog was cancelled.", status: 409)

    /// Runs a shell command as root after the system password dialog.
    /// Throws `cancelled` when the user cancels the dialog.
    static func run(_ command: String, prompt: String) async throws {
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
                    continuation.resume(throwing: cancelled)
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
