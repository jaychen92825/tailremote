import Foundation

enum AppIdentity {
    static let officialBundleIdentifier = "com.reddawn.tailremote"
    static let touchBundleIdentifier = "io.github.jaychen92825.tailremote.touch"
    static var bundleIdentifier: String { Bundle.main.bundleIdentifier ?? officialBundleIdentifier }
    static var isTouchExperiment: Bool { bundleIdentifier == touchBundleIdentifier }
}
