import CoreGraphics
import Foundation
import IOKit

// The MacBook lid. With the lid closed and the Mac kept awake (a tool such as
// Amphetamine), the built-in panel is dark: macOS either turns it off or keeps
// it nominally on but asleep, so capturing it gives no picture. With no
// display left at all, macOS adds a stand-in display that isn't a real
// screen either. Those are left out of the display list while the lid is
// closed, so a viewer gets TailRemote's virtual display instead (the viewer
// adds one by itself when nothing else is left), which works with the lid
// closed like a dummy display plug.
// Reading the lid state and recognizing a stand-in display follow Snug's Lid
// (https://github.com/zephyr4123/snug, MIT License); no Snug code is copied.
enum PlatformLid {
    /// AppleClamshellState on the power management root (what
    /// `ioreg -r -k AppleClamshellState` shows). False on Macs without a lid.
    static var closed: Bool {
        let root = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
        guard root != IO_OBJECT_NULL else { return false }
        defer { IOObjectRelease(root) }
        let state = IORegistryEntryCreateCFProperty(root, "AppleClamshellState" as CFString, kCFAllocatorDefault, 0)?
            .takeRetainedValue()
        return (state as? Bool) == true
    }

    /// Whether a display is no use while the lid is closed: the built-in
    /// panel, or a stand-in display (no hardware location; real monitors and
    /// cables have one). The virtual display is checked by the caller.
    static func unusableWithLidClosed(_ id: CGDirectDisplayID) -> Bool {
        if CGDisplayIsBuiltin(id) != 0 { return true }
        guard let displayInfo, let info = displayInfo(id)?.takeRetainedValue() as? [String: Any] else { return false }
        return info["IODisplayLocation"] == nil
    }

    private typealias InfoFn = @convention(c) (CGDirectDisplayID) -> Unmanaged<CFDictionary>?
    private static let displayInfo: InfoFn? = {
        guard let handle = dlopen("/System/Library/Frameworks/CoreDisplay.framework/CoreDisplay", RTLD_NOW),
              let symbol = dlsym(handle, "CoreDisplay_DisplayCreateInfoDictionary") else { return nil }
        return unsafeBitCast(symbol, to: InfoFn.self)
    }()
}
