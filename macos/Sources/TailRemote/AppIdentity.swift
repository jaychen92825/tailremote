import Foundation

enum AppIdentity {
    static let officialBundleIdentifier = "com.reddawn.tailremote"
    static let touchBundleIdentifier = "io.github.jaychen92825.tailremote.touch"
    static var bundleIdentifier: String { Bundle.main.bundleIdentifier ?? officialBundleIdentifier }
    static var isTouchExperiment: Bool { bundleIdentifier == touchBundleIdentifier }

    // The Remote Unlock daemon (types on the Lock Screen and into secure
    // input). The Touch experiment gets its own label and socket, so it never
    // talks to, replaces or unregisters the official app's daemon.
    static var daemonLabel: String {
        isTouchExperiment ? touchBundleIdentifier + ".daemon" : "com.reddawn.tailremote.daemon"
    }
    static var daemonPlistName: String { daemonLabel + ".plist" }
    static var daemonSocketDirectory: String {
        isTouchExperiment ? "/var/run/tailremote-touch" : "/var/run/tailremote"
    }
}
