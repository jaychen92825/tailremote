import CoreGraphics
import IOKit
import IOKit.hidsystem

// Mouse and keyboard at the login window.
//
// CGEvent.post doesn't work there: it asks for the window server's port for
// the whole system, which macOS gives to nobody before a login ("This program
// is not permitted to connect to or launch Window Server before login"), and
// then waits for it, so the program hangs. The same goes for making a
// CGEventSource. Events made without a source are fine, so the input code
// stays the same up to the last step: here they go to the HID system in the
// kernel, the way a keyboard's own events do (measured on macOS 27.3).
struct LoginWindowEvent {
    let type: UInt32
    var location = IOGPoint()
    var data = NXEventData()
    let flags: IOOptionBits
    var options = IOOptionBits(kIOHIDSetGlobalEventFlags)

    /// Shift, Control and so on, with which side they are on.
    static let modifierBits: UInt64 = 0x00FF_0000 | 0x20FF

    /// nil for what the HID system can't take: gestures, and characters
    /// without a key.
    init?(_ event: CGEvent) {
        // The numbers are the same in both.
        type = event.type.rawValue
        flags = IOOptionBits(event.flags.rawValue & Self.modifierBits)
        func field(_ field: CGEventField) -> Int64 { event.getIntegerValueField(field) }
        switch event.type {
        case .keyDown, .keyUp, .flagsChanged:
            data.key.keyCode = UInt16(clamping: field(.keyboardEventKeycode))
            data.key.repeat = field(.keyboardEventAutorepeat) != 0 ? 1 : 0
        case .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged:
            data.mouseMove.dx = Int32(clamping: field(.mouseEventDeltaX))
            data.mouseMove.dy = Int32(clamping: field(.mouseEventDeltaY))
            place(event)
        case .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp:
            let down = [.leftMouseDown, .rightMouseDown, .otherMouseDown].contains(event.type)
            data.mouse.click = Int32(clamping: field(.mouseEventClickState))
            data.mouse.buttonNumber = UInt8(clamping: field(.mouseEventButtonNumber))
            data.mouse.pressure = down ? 255 : 0
            place(event)
        case .scrollWheel:
            data.scrollWheel.deltaAxis1 = Int16(clamping: field(.scrollWheelEventDeltaAxis1))
            data.scrollWheel.deltaAxis2 = Int16(clamping: field(.scrollWheelEventDeltaAxis2))
            data.scrollWheel.pointDeltaAxis1 = Int32(clamping: field(.scrollWheelEventPointDeltaAxis1))
            data.scrollWheel.pointDeltaAxis2 = Int32(clamping: field(.scrollWheelEventPointDeltaAxis2))
        default:
            return nil
        }
    }

    private mutating func place(_ event: CGEvent) {
        location = IOGPoint(x: Int16(clamping: Int(event.location.x)), y: Int16(clamping: Int(event.location.y)))
        options |= IOOptionBits(kIOHIDSetCursorPosition)
    }
}

enum LoginWindowInput {
    /// Used from the input queue only.
    nonisolated(unsafe) private static var connection: io_connect_t = 0

    @discardableResult
    static func post(_ event: CGEvent) -> Bool {
        guard var hid = LoginWindowEvent(event) else { return false }
        if connection == 0 { connection = open() }
        guard connection != 0 else { return false }
        return IOHIDPostEvent(connection, hid.type, hid.location, &hid.data, UInt32(kNXEventDataVersion), hid.flags, hid.options) == KERN_SUCCESS
    }

    private static func open() -> io_connect_t {
        let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOHIDSystem"))
        guard service != IO_OBJECT_NULL else { return 0 }
        defer { IOObjectRelease(service) }
        var made: io_connect_t = 0
        return IOServiceOpen(service, mach_task_self_, UInt32(kIOHIDParamConnectType), &made) == KERN_SUCCESS ? made : 0
    }
}
