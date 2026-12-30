import Darwin
import Foundation

/// The built-in keyboard's backlight through CoreBrightness's
/// KeyboardBrightnessClient (private, looked up at run time; does nothing on
/// Macs without a backlit built-in keyboard).
///
/// The cover (PlatformHostBlank) turns the light off while someone is
/// connected and puts it back afterwards. macOS takes a level of 0 as the
/// user's own choice: automatic brightness never lights the keyboard again
/// after it, however dark the room is. Up to 2.5.23 the level read when a
/// viewer connected was put back as it was, so a light that happened to be off
/// at that moment stayed off for good. Now 0 is never put back: a light that
/// is off is left alone, automatic brightness included, and one that comes on
/// while the cover is up is turned off then, with its level noted.
///
/// While the screen sleeps the light is off and its level reads 0, which is
/// how a viewer that woke the Mac met it. A level set then shows only once the
/// screen is awake, so the light counts as back when it is seen on.
@MainActor
final class KeyboardBacklight {
    struct State: Equatable {
        var id: UInt64
        var level: Float
        var auto: Bool
    }

    private typealias GetLevel = @convention(c) (AnyObject, Selector, UInt64) -> Float
    private typealias SetLevel = @convention(c) (AnyObject, Selector, Float, UInt64) -> Bool
    private typealias GetAuto = @convention(c) (AnyObject, Selector, UInt64) -> Bool
    private typealias SetAuto = @convention(c) (AnyObject, Selector, Bool, UInt64) -> Bool

    private let client: NSObject?
    /// What the light goes back to; nil while it hasn't been touched.
    private(set) var original: State?
    /// On its way back to this, until the light is seen on.
    private(set) var returning: State?
    /// The light fades, so its level counts once it has held still, like the
    /// screen's.
    private var reading = PanelBrightness()

    /// `client` stands in for macOS's own in tests.
    init(client: NSObject? = KeyboardBacklight.systemClient()) {
        self.client = client
    }

    private nonisolated static func systemClient() -> NSObject? {
        _ = dlopen("/System/Library/PrivateFrameworks/CoreBrightness.framework/CoreBrightness", RTLD_LAZY)
        return (NSClassFromString("KeyboardBrightnessClient") as? NSObject.Type)?.init()
    }

    var available: Bool { keyboardID != nil }

    // Asked once: the private method's ownership of the array it returns is
    // unknown, and taking it as owned on every call (the panel asks every few
    // seconds) could free it too often and crash. Taking it unowned can at
    // worst leak one small array.
    private lazy var keyboardID: UInt64? = {
        guard let client, client.responds(to: NSSelectorFromString("copyKeyboardBacklightIDs")),
              let ids = client.perform(NSSelectorFromString("copyKeyboardBacklightIDs"))?.takeUnretainedValue() as? [NSNumber] else { return nil }
        return ids.first?.uint64Value
    }()

    private func call<T>(_ name: String, as type: T.Type) -> T? {
        let sel = NSSelectorFromString(name)
        guard let client, client.responds(to: sel) else { return nil }
        return unsafeBitCast(client.method(for: sel), to: type)
    }

    func state() -> State? {
        guard let client, let id = keyboardID,
              let getLevel = call("brightnessForKeyboard:", as: GetLevel.self) else { return nil }
        let auto = call("isAutoBrightnessEnabledForKeyboard:", as: GetAuto.self)?(client, NSSelectorFromString("isAutoBrightnessEnabledForKeyboard:"), id) ?? false
        return State(id: id, level: getLevel(client, NSSelectorFromString("brightnessForKeyboard:"), id), auto: auto)
    }

    /// The light is on, but its level hasn't held still long enough yet.
    var settling: Bool { reading.settling }

    /// Looks at the light. True once it's known what to put back, which is
    /// when it may be turned off; never for a light that is off.
    func note(now: TimeInterval) -> Bool {
        if original != nil { return true }
        guard let state = state(), reading.note(state.level, now: now) else { return false }
        original = state
        return true
    }

    func turnOff() {
        guard let client, let id = keyboardID else { return }
        if let getAuto = call("isAutoBrightnessEnabledForKeyboard:", as: GetAuto.self),
           getAuto(client, NSSelectorFromString("isAutoBrightnessEnabledForKeyboard:"), id),
           let setAuto = call("enableAutoBrightness:forKeyboard:", as: SetAuto.self) {
            _ = setAuto(client, NSSelectorFromString("enableAutoBrightness:forKeyboard:"), false, id)
        }
        if let getLevel = call("brightnessForKeyboard:", as: GetLevel.self),
           getLevel(client, NSSelectorFromString("brightnessForKeyboard:"), id) > 0,
           let setLevel = call("setBrightness:forKeyboard:", as: SetLevel.self) {
            _ = setLevel(client, NSSelectorFromString("setBrightness:forKeyboard:"), 0, id)
        }
    }

    /// Covered again before the light was back: what counts is where it was
    /// going, not the 0 it may still show.
    func coverAgain() {
        if let returning { original = returning }
        returning = nil
    }

    /// The cover is gone: back to what `note` found, if the light was touched.
    func putBack() {
        if let original { putBack(original) }
        original = nil
        reading = PanelBrightness()
    }

    /// Also for a record left by an earlier version, which can hold a level of
    /// 0: then only automatic brightness is turned back on.
    func putBack(_ state: State) {
        restore(state)
        returning = state.level > 0 ? state : nil
    }

    /// Looks whether the light is on again and sets it once more if not. True
    /// when nothing is left to put back; `last` ends the watching then.
    func isBack(last: Bool) -> Bool {
        guard let returning else { return true }
        if !isLit { restore(returning) }
        guard isLit else { return false }
        if last { self.returning = nil }
        return true
    }

    /// Without an answer there is nothing to wait for either.
    private var isLit: Bool { state().map { $0.level > 0 } ?? true }

    private func restore(_ state: State) {
        guard let client else { return }
        if state.level > 0, let setLevel = call("setBrightness:forKeyboard:", as: SetLevel.self) {
            _ = setLevel(client, NSSelectorFromString("setBrightness:forKeyboard:"), state.level, state.id)
        }
        if state.auto, let setAuto = call("enableAutoBrightness:forKeyboard:", as: SetAuto.self) {
            _ = setAuto(client, NSSelectorFromString("enableAutoBrightness:forKeyboard:"), true, state.id)
        }
    }
}
