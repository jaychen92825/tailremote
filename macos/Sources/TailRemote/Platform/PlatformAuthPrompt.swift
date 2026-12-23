import AppKit
import ApplicationServices

// macOS's own password dialogs, for passkey unlock: installing software,
// unlocking a System Settings pane, allowing an app into the Keychain. They
// all come from one system process, SecurityAgent, so they can be told apart
// from any app's own password field.
//
// Only a SecurityAgent window that has exactly one password field qualifies
// (a new password with its confirmation doesn't). If it also has a user name
// field, that field must hold the logged-in user's account or full name;
// otherwise the dialog asks for another account and nothing is typed. Terminal
// sudo prompts and password fields in apps or web pages are never touched.
//
// Before every key, the focused element must still be that password field in
// SecurityAgent; the dialog's default button is pressed through Accessibility
// at the end, after the same check.
//
// On a Mac with Touch ID the same dialogs first show a fingerprint view with a
// "Use Password…" button and no password field. After the viewer's passkey
// check, that button (found by its title, and only in a SecurityAgent window
// without a password field) is pressed to switch to the password view, which
// then has to pass all the checks above before anything is typed. Touch ID
// sheets drawn by LocalAuthentication for apps (and for sudo) aren't covered.
@MainActor
enum PlatformAuthPrompt {
    static let bundleID = "com.apple.SecurityAgent"

    struct Dialog {
        let pid: pid_t
        let window: AXUIElement
        let password: AXUIElement
    }

    /// SecurityAgent's pid when it shows a window on screen right now. This
    /// asks the window server only (cheap, never blocks), so the Accessibility
    /// look into SecurityAgent, which can wait on it, runs only while a dialog
    /// is really up. SecurityAgent stays running in the background after a
    /// dialog, and the viewer asks every few seconds.
    static func visibleAgentPID() -> pid_t? {
        guard let app = NSRunningApplication.runningApplications(withBundleIdentifier: bundleID).first(where: { !$0.isTerminated })
        else { return nil }
        let pid = app.processIdentifier
        guard let info = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]
        else { return nil }
        let shown = info.contains { window in
            (window[kCGWindowOwnerPID as String] as? Int).map { pid_t($0) == pid } == true
                && ((window[kCGWindowAlpha as String] as? Double) ?? 1) > 0
                && ((window[kCGWindowBounds as String] as? [String: Any])?["Width"] as? Double ?? 0) > 40
        }
        return shown ? pid : nil
    }

    /// The system password dialog that passkey unlock may fill, if one is up.
    static func find() -> Dialog? {
        guard AXIsProcessTrusted(), let pid = visibleAgentPID() else { return nil }
        let axApp = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(axApp, 0.25)
        guard let windows = attribute(axApp, kAXWindowsAttribute) as? [AXUIElement] else { return nil }
        for window in windows {
            var names: [AXUIElement] = []
            var secrets: [AXUIElement] = []
            collect(window, depth: 0, names: &names, secrets: &secrets)
            guard secrets.count == 1, names.count <= 1 else { continue }
            if let name = names.first {
                let value = (attribute(name, kAXValueAttribute) as? String) ?? ""
                guard userNameMatches(value, short: NSUserName(), full: NSFullUserName()) else { continue }
            }
            return Dialog(pid: pid, window: window, password: secrets[0])
        }
        return nil
    }

    struct TouchIDView {
        let pid: pid_t
        let window: AXUIElement
        let usePassword: AXUIElement
    }

    /// A SecurityAgent dialog showing its Touch ID view, with a "Use
    /// Password…" button and no password field yet.
    static func findTouchID() -> TouchIDView? {
        guard AXIsProcessTrusted(), let pid = visibleAgentPID() else { return nil }
        let axApp = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(axApp, 0.25)
        guard let windows = attribute(axApp, kAXWindowsAttribute) as? [AXUIElement] else { return nil }
        for window in windows {
            var names: [AXUIElement] = []
            var secrets: [AXUIElement] = []
            collect(window, depth: 0, names: &names, secrets: &secrets)
            guard secrets.isEmpty else { continue }
            var buttons: [AXUIElement] = []
            collectButtons(window, depth: 0, into: &buttons)
            let matches = buttons.filter { isUsePasswordTitle((attribute($0, kAXTitleAttribute) as? String) ?? "") }
            if matches.count == 1 { return TouchIDView(pid: pid, window: window, usePassword: matches[0]) }
        }
        return nil
    }

    /// Presses "Use Password…" and waits for the password view, which must
    /// qualify like any other dialog.
    static func switchToPassword(_ view: TouchIDView) async -> Dialog? {
        AXUIElementPerformAction(view.usePassword, kAXPressAction as CFString)
        for _ in 0..<20 {
            try? await Task.sleep(for: .milliseconds(150))
            if let dialog = find(), dialog.pid == view.pid { return dialog }
        }
        return nil
    }

    /// The title of the Touch ID view's button that switches to a password,
    /// in the languages macOS ships most; "…" and case don't matter.
    nonisolated static func isUsePasswordTitle(_ title: String) -> Bool {
        let plain = title.replacingOccurrences(of: "…", with: "").replacingOccurrences(of: "...", with: "")
            .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return [
            "use password", "使用密码", "使用密碼", "パスワードを使用", "암호 사용", "passwort verwenden",
            "utiliser le mot de passe", "usar contraseña", "usar senha", "usa password", "usa la password",
            "wachtwoord gebruiken", "использовать пароль", "använd lösenord",
        ].contains(plain)
    }

    /// A user name field holds the logged-in user when it shows the account
    /// name or the full name. An empty field means another account may be
    /// meant, so it doesn't match.
    nonisolated static func userNameMatches(_ value: String, short: String, full: String) -> Bool {
        let shown = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !shown.isEmpty else { return false }
        return [short, full].contains { !$0.isEmpty && $0.compare(shown, options: [.caseInsensitive]) == .orderedSame }
    }

    /// Brings the dialog forward, focuses its password field, types the
    /// password and presses the default button. Returns false, having typed
    /// nothing more, as soon as the focus is anywhere else.
    static func fill(_ dialog: Dialog, password: String) async -> Bool {
        NSRunningApplication(processIdentifier: dialog.pid)?.activate(options: [.activateIgnoringOtherApps])
        AXUIElementPerformAction(dialog.window, kAXRaiseAction as CFString)
        AXUIElementSetAttributeValue(dialog.password, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        try? await Task.sleep(for: .milliseconds(350))
        guard focusIsPassword(of: dialog) else { return false }

        let source = CGEventSource(stateID: .hidSystemState)
        func key(_ code: CGKeyCode, flags: CGEventFlags = []) {
            for down in [true, false] {
                guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { continue }
                event.flags = flags
                event.post(tap: .cghidEventTap)
            }
        }
        // Select whatever is in the field, so the password replaces it.
        key(0x00, flags: .maskCommand) // Command-A
        try? await Task.sleep(for: .milliseconds(40))
        for scalar in password.unicodeScalars {
            guard focusIsPassword(of: dialog) else { return false }
            var units = Array(String(scalar).utf16)
            for down in [true, false] {
                guard let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down) else { continue }
                event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
                event.post(tap: .cghidEventTap)
            }
            try? await Task.sleep(for: .milliseconds(12))
        }
        try? await Task.sleep(for: .milliseconds(80))
        guard focusIsPassword(of: dialog) else { return false }
        if let button = attribute(dialog.window, kAXDefaultButtonAttribute),
           CFGetTypeID(button) == AXUIElementGetTypeID() {
            AXUIElementPerformAction(button as! AXUIElement, kAXPressAction as CFString)
        } else {
            key(0x24) // Return
        }
        return true
    }

    /// The keyboard focus is a password field in SecurityAgent, in the
    /// dialog's own window.
    static func focusIsPassword(of dialog: Dialog) -> Bool {
        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, 0.5)
        guard let focusedValue = attribute(system, kAXFocusedUIElementAttribute),
              CFGetTypeID(focusedValue) == AXUIElementGetTypeID() else { return false }
        let focused = focusedValue as! AXUIElement
        var pid: pid_t = 0
        guard AXUIElementGetPid(focused, &pid) == .success, pid == dialog.pid,
              NSRunningApplication(processIdentifier: pid)?.bundleIdentifier == bundleID,
              (attribute(focused, kAXSubroleAttribute) as? String) == (kAXSecureTextFieldSubrole as String)
        else { return false }
        if let windowValue = attribute(focused, kAXWindowAttribute), CFGetTypeID(windowValue) == AXUIElementGetTypeID() {
            return CFEqual(windowValue, dialog.window)
        }
        return CFEqual(focused, dialog.password)
    }

    // MARK: Accessibility

    private static func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
        var value: AnyObject?
        return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
    }

    private static func collectButtons(_ element: AXUIElement, depth: Int, into buttons: inout [AXUIElement]) {
        guard depth < 8 else { return }
        if (attribute(element, kAXRoleAttribute) as? String) == (kAXButtonRole as String) {
            buttons.append(element)
            return
        }
        for child in (attribute(element, kAXChildrenAttribute) as? [AXUIElement]) ?? [] {
            collectButtons(child, depth: depth + 1, into: &buttons)
        }
    }

    private static func collect(_ element: AXUIElement, depth: Int, names: inout [AXUIElement], secrets: inout [AXUIElement]) {
        guard depth < 8 else { return }
        let role = attribute(element, kAXRoleAttribute) as? String
        let subrole = attribute(element, kAXSubroleAttribute) as? String
        if subrole == (kAXSecureTextFieldSubrole as String) {
            secrets.append(element)
            return
        }
        if role == (kAXTextFieldRole as String) {
            names.append(element)
            return
        }
        for child in (attribute(element, kAXChildrenAttribute) as? [AXUIElement]) ?? [] {
            collect(child, depth: depth + 1, names: &names, secrets: &secrets)
        }
    }
}
