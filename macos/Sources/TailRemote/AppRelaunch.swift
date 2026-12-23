import Foundation

// Opens TailRemote again when it ends without being quit (a crash, a hang
// that was force quit, a kill), so a Mac that someone controls from afar is
// never left without it: the cover, the dimmed panel and the main display
// switch are put back on the next launch, and the viewer can connect again.
//
// At launch a small shell watcher is started outside the app. It waits for
// the app's process to end; if the app didn't leave its "quit on purpose"
// mark (written in applicationWillTerminate: the Quit menu, logout, restart),
// it opens the app again. At most three relaunches in ten minutes, so an app
// that crashes right away doesn't loop.
enum AppRelaunch {
    static let relaunchedArgument = "--relaunched-after-exit"
    private static let maxRelaunches = 3
    private static let window: TimeInterval = 600

    private static var folder: URL { SettingsStore.defaultURL.deletingLastPathComponent() }
    private static var quitMark: URL { folder.appending(path: "quit-on-purpose") }
    private static var historyFile: URL { folder.appending(path: "relaunch-history") }

    /// Call once at launch.
    static func start(arguments: [String] = CommandLine.arguments) {
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try? FileManager.default.removeItem(at: quitMark)
        let now = Date().timeIntervalSince1970
        var recent = (try? String(contentsOf: historyFile, encoding: .utf8))?
            .split(separator: "\n").compactMap { TimeInterval($0) }.filter { now - $0 < window } ?? []
        if arguments.contains(relaunchedArgument) {
            recent.append(now)
            try? recent.map { String(Int($0)) }.joined(separator: "\n").write(to: historyFile, atomically: true, encoding: .utf8)
        }
        guard recent.count < maxRelaunches else { return }
        spawnWatcher()
    }

    /// Call when the app quits on purpose.
    static func markQuitOnPurpose() {
        FileManager.default.createFile(atPath: quitMark.path, contents: Data())
    }

    private static func spawnWatcher() {
        guard Bundle.main.bundleURL.pathExtension == "app" else { return }
        let script = """
        pid="$1"; app="$2"; mark="$3"; arg="$4"
        while kill -0 "$pid" 2>/dev/null; do sleep 2; done
        [ -e "$mark" ] && exit 0
        sleep 2
        /usr/bin/open "$app" --args "$arg"
        """
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        process.arguments = ["-c", script, "sh", String(ProcessInfo.processInfo.processIdentifier),
                             Bundle.main.bundleURL.path, quitMark.path, relaunchedArgument]
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        try? process.run()
    }
}
