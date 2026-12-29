import AppKit
import CryptoKit
import Foundation
import OpenDirectory
import Security

// Passkey unlock (opt-in, off until the Mac password is saved
// on the Mac itself).
//
// - The Mac password is typed once, on the Mac (main window, "Unlock From Your
//   Phone", or the same switch in the menu bar icon's menu) or
//   on the viewing device over the Tailscale address, checked against the
//   account, and kept in the login Keychain. The remote page (access without
//   Tailscale) never asks for it.
// - A phone or tablet registers a passkey (WebAuthn, platform authenticator,
//   user verification required). Only its public key is kept, in
//   unlock-devices.json next to settings.json.
// - To unlock, the viewer signs a one-time challenge with Face ID or the
//   fingerprint. The host checks the signature, origin, relying party, user
//   verification flag and counter, makes sure the Mac really shows the Lock
//   Screen, and then types the saved password and Return.
// - The same works for macOS's own password dialogs (SecurityAgent: installing
//   software, System Settings, Keychain access) while the Mac is unlocked; see
//   PlatformAuthPrompt for which dialogs qualify and how typing is guarded.
// Allow list: a device that sets up a passkey is kept as waiting until
// someone at the Mac allows it (a prompt on the Mac, or the main window); until then
// it can't unlock. Devices from before the allow list count as allowed.
// Turn it off or remove devices in the main window; a viewer can
// also remove its own device.
@MainActor
final class PlatformUnlock {
    struct Device: Codable {
        var id: String          // credential ID, base64url
        var publicKey: String   // SubjectPublicKeyInfo (P-256), base64
        var rpID: String
        var signCount: UInt32
        var name: String
        var created: Date
        /// nil: added before the allow list existed, counts as allowed.
        var approved: Bool?

        var isApproved: Bool { approved ?? true }
    }

    /// Asks the person at the Mac to allow a device that just set up a
    /// passkey (set by the app; shown again for waiting devices after the
    /// Mac is unlocked).
    var onApprovalNeeded: ((Device) -> Void)?

    private struct Pending {
        var challenge: Data
        var rpID: String
        var expires: Date
        var kind: String
    }

    nonisolated static let keychainService = AppIdentity.bundleIdentifier + ".unlock"
    nonisolated static let keychainAccount = "mac-password"

    nonisolated static let enabledKey = "unlockPasswordSaved"

    /// Called when the password is saved or forgotten, here or from a phone,
    /// and when a device is added, allowed or removed.
    var onSwitch: (() -> Void)?

    private(set) var devices: [Device] = []
    /// The saved password, read from the Keychain while the Mac is unlocked
    /// and kept in memory: at the Lock Screen a read can fail, because an
    /// ad-hoc signed rebuild has to be allowed to read its Keychain item
    /// again, and nobody can answer that prompt on the Lock Screen.
    private var cachedPassword: String?
    private var unlockObserver: NSObjectProtocol?
    private var pending: [String: Pending] = [:]   // challenge (base64url) -> pending
    private var failures: [Date] = []
    private let file: URL
    private let epoch = String(UUID().uuidString.prefix(8))

    init() {
        file = SettingsStore.defaultURL.deletingLastPathComponent().appending(path: "unlock-devices.json")
        if let data = try? Data(contentsOf: file),
           let saved = try? JSONDecoder().decode([Device].self, from: data) {
            devices = saved
        }
        // Read the password while the Mac is unlocked: now, and every time
        // the screen is unlocked.
        unlockObserver = DistributedNotificationCenter.default().addObserver(
            forName: Notification.Name("com.apple.screenIsUnlocked"), object: nil, queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.warmUp()
                self?.askForWaitingDevices()
            }
        }
        warmUp()
    }

    /// Prompts again for every device still waiting to be allowed.
    func askForWaitingDevices() {
        guard !Self.screenLocked else { return }
        for device in devices where !device.isApproved { onApprovalNeeded?(device) }
    }

    /// Whether the password was saved (a flag, so it doesn't depend on the
    /// Keychain answering at the Lock Screen).
    var passwordSaved: Bool { Self.isPasswordSaved }

    nonisolated static var isPasswordSaved: Bool {
        (SettingsStore.readDictionary()[enabledKey] as? Bool) == true
    }

    /// macOS is asking on the Mac whether this build may read the item.
    private var asking = false

    /// allowPrompt: let macOS ask on the Mac whether this build may read the
    /// item (after an update that couldn't hand it over, see UnlockHandover);
    /// only on launch and when the screen unlocks, never from a viewer's poll.
    /// The answer can take hours when nobody is there, so nothing waits for
    /// it: TailRemote goes online, and whoever connects can answer.
    func warmUp(allowPrompt: Bool = true) {
        guard cachedPassword == nil, !asking, !Self.screenLocked, !LoginWindowHost.active else { return }
        if let saved = Self.readPassword() { return keep(saved) }
        guard allowPrompt, Self.keychainItemExists else { return }
        asking = true
        DispatchQueue.global(qos: .utility).async {
            let saved = Self.readPassword(allowPrompt: true)
            Task { @MainActor in
                self.asking = false
                // Saved again or forgotten while macOS was asking: that counts.
                guard let saved, self.cachedPassword == nil else { return }
                // Allow was clicked, not Always Allow: once is enough.
                if Self.deleteKeychainItem() == errSecSuccess { _ = Self.addKeychainItem(saved) }
                self.keep(saved)
            }
        }
    }

    private func keep(_ saved: String) {
        guard Self.keychainItemExists else { return }
        cachedPassword = saved
        // Saved by an earlier build, before the flag existed.
        if !passwordSaved { try? SettingsStore.update { $0[Self.enabledKey] = true } }
    }

    /// The saved password, without asking anybody.
    private func savedPassword() -> String? { cachedPassword ?? (asking ? nil : Self.readPassword()) }

    /// Checks the password against this Mac account, saves it in the Keychain
    /// and turns the feature on.
    func savePassword(_ password: String) throws {
        try Self.verify(password)
        try store(password)
    }

    /// Throws a PlatformError (a wrong password is OpenDirectory's error).
    private func store(_ password: String) throws {
        // Deleted and added, not changed: the new item belongs to this build,
        // so macOS doesn't ask whether it may use it.
        Self.deleteKeychainItem()
        var status = Self.addKeychainItem(password)
        if status == errSecDuplicateItem {
            status = SecItemUpdate(Self.keychainItem as CFDictionary, [kSecValueData as String: Data(password.utf8)] as CFDictionary)
        }
        guard status == errSecSuccess else {
            // The old one is gone too: don't say unlocking is on.
            if !Self.keychainItemExists { forgetPassword() }
            throw PlatformError("The Mac couldn't save the password in its Keychain (\(status)).", status: 500)
        }
        cachedPassword = password
        try? SettingsStore.update { $0[Self.enabledKey] = true }
        onSwitch?()
    }

    func forgetPassword() {
        Self.deleteKeychainItem()
        cachedPassword = nil
        try? SettingsStore.update { $0.removeValue(forKey: Self.enabledKey) }
        onSwitch?()
    }

    func statusPayload(rpID: String?) -> [String: Any] {
        warmUp(allowPrompt: false)
        return [
            "enabled": passwordSaved,
            "ready": cachedPassword != nil,
            "locked": Self.screenLocked,
            // Challenges handed out before a restart are gone: a page that kept
            // one throws it away when this changes.
            "epoch": epoch,
            "prompt": !Self.screenLocked && (PlatformAuthPrompt.find() != nil || PlatformAuthPrompt.findTouchID() != nil),
            "devices": devices.filter { $0.rpID == rpID }.map { ["id": $0.id, "name": $0.name, "pending": !$0.isApproved] },
        ]
    }

    // MARK: Registration

    /// Always given: the rules are checked when the passkey comes back.
    func registrationOptions(rpID: String, deviceName: String) throws -> [String: Any] {
        let challenge = newChallenge(rpID: rpID, kind: "create")
        var userID = Data(count: 16)
        _ = userID.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, 16, $0.baseAddress!) }
        return [
            "challenge": challenge,
            "rp": ["id": rpID, "name": "TailRemote"],
            "user": ["id": Self.b64url(userID), "name": Host.current().localizedName ?? "Mac",
                     "displayName": "TailRemote · " + (Host.current().localizedName ?? "Mac")],
            "excludeCredentials": devices.filter { $0.rpID == rpID }.map { $0.id },
        ]
    }

    /// pairedPhone: asked over the remote page's direct link, which only a
    /// phone allowed on this Mac before can open.
    func register(_ body: [String: Any], rpID: String, origin: String, pairedPhone: Bool = false) throws -> [String: Any] {
        guard let id = body["id"] as? String, !id.isEmpty, id.count <= 1024,
              let clientB64 = body["clientDataJSON"] as? String, let clientData = Self.unb64url(clientB64),
              let keyB64 = body["publicKey"] as? String, let keyDER = Self.unb64url(keyB64),
              let client = try? JSONSerialization.jsonObject(with: clientData) as? [String: Any] else {
            throw PlatformError("Incomplete passkey.", status: 400)
        }
        try checkClient(client, type: "webauthn.create", rpID: rpID, origin: origin)
        // P-256 only (COSE -7), the default for Face ID, Touch ID and Android.
        guard (try? P256.Signing.PublicKey(derRepresentation: keyDER)) != nil else {
            throw PlatformError("This passkey type isn't supported.", status: 400)
        }
        // Adding a device needs the Mac password in the same request when the
        // password isn't saved yet (setup from the phone) or the Mac is
        // locked (so nobody can add a device at the Lock Screen without it).
        // An unlocked Mac with the password saved needs no password. Nor does
        // a paired phone while the Mac is locked: that page may not ask for
        // it, and the device can do nothing before someone unlocks the Mac and
        // clicks Allow. Refusing it left the Unlock button, which shows only
        // while the Mac is locked, with nothing to offer.
        if let password = body["password"] as? String, !password.isEmpty {
            try limitFailures()
            do {
                try Self.verify(password)
            } catch {
                failures.append(Date())
                throw PlatformError("That isn't the password of this Mac account.", status: 401)
            }
            try store(password)
        } else if !passwordSaved || (Self.screenLocked && !pairedPhone) {
            throw PlatformError("Enter the Mac password to set up unlock.", status: 409)
        }
        let name = String(((body["name"] as? String) ?? "Phone").prefix(60))
        devices.removeAll { $0.id == id }
        let device = Device(id: id, publicKey: keyDER.base64EncodedString(), rpID: rpID, signCount: 0,
                            name: name, created: Date(), approved: false)
        devices.append(device)
        save()
        // Not usable until someone at the Mac allows it.
        if !Self.screenLocked { onApprovalNeeded?(device) }
        return ["id": id, "name": name, "pending": true]
    }

    // MARK: Unlock

    func unlockOptions(rpID: String) throws -> [String: Any] {
        guard passwordSaved else { throw PlatformError("Passkey unlock is off on this Mac.", status: 409) }
        let all = devices.filter { $0.rpID == rpID }
        let mine = all.filter(\.isApproved)
        guard !mine.isEmpty else {
            if !all.isEmpty {
                throw PlatformError("This device is waiting to be allowed on the Mac.", status: 403)
            }
            throw PlatformError("This device isn't set up for passkey unlock.", status: 404)
        }
        return ["challenge": newChallenge(rpID: rpID, kind: "get"), "rpId": rpID, "allowCredentials": mine.map { $0.id }]
    }

    func unlock(_ body: [String: Any], rpID: String, origin: String) async throws -> [String: Any] {
        try limitFailures()
        do {
            try verifyAssertion(body, rpID: rpID, origin: origin)
        } catch {
            failures.append(Date())
            throw error
        }
        if Self.screenLocked {
            guard let password = savedPassword() else {
                throw PlatformError("The Mac can't read the saved password while locked. Unlock it once by typing, or save the password again; after that passkey unlock works.", status: 409)
            }
            cachedPassword = password
            await Self.typeAtLockScreen(password)
            return ["typed": true, "target": "lockScreen"]
        }
        guard let password = savedPassword() else {
            throw PlatformError("The Mac can't read the saved password. Save it again in the TailRemote window.", status: 409)
        }
        var found = PlatformAuthPrompt.find()
        if found == nil, let touchID = PlatformAuthPrompt.findTouchID() {
            // Touch ID view: switch it to the password view first.
            found = await PlatformAuthPrompt.switchToPassword(touchID)
            if found == nil {
                throw PlatformError("The system dialog didn't switch to its password field, so nothing was typed.", status: 409)
            }
        }
        guard let dialog = found else {
            throw PlatformError("The Mac shows neither the Lock Screen nor a system password dialog.", status: 409)
        }
        cachedPassword = password
        guard await PlatformAuthPrompt.fill(dialog, password: password) else {
            throw PlatformError("The password dialog wasn't in front, so nothing was typed. Click it on the Mac and try again.", status: 409)
        }
        return ["typed": true, "target": "prompt"]
    }

    private func verifyAssertion(_ body: [String: Any], rpID: String, origin: String) throws {
        guard let id = body["id"] as? String,
              let index = devices.firstIndex(where: { $0.id == id && $0.rpID == rpID && $0.isApproved }),
              let clientData = (body["clientDataJSON"] as? String).flatMap(Self.unb64url),
              let authData = (body["authenticatorData"] as? String).flatMap(Self.unb64url),
              let signature = (body["signature"] as? String).flatMap(Self.unb64url),
              let client = try? JSONSerialization.jsonObject(with: clientData) as? [String: Any],
              authData.count >= 37 else {
            throw PlatformError("Verification failed.", status: 401)
        }
        try checkClient(client, type: "webauthn.get", rpID: rpID, origin: origin)
        // rpIdHash, then flags: user present (0x01) and user verified (0x04) are required.
        guard authData.prefix(32) == Data(SHA256.hash(data: Data(rpID.utf8))) else {
            throw PlatformError("Verification failed.", status: 401)
        }
        let flags = authData[authData.startIndex + 32]
        guard flags & 0x01 != 0, flags & 0x04 != 0 else {
            throw PlatformError("Face ID, a fingerprint or the device passcode is required.", status: 401)
        }
        let counter = authData.subdata(in: (authData.startIndex + 33)..<(authData.startIndex + 37))
            .reduce(UInt32(0)) { ($0 << 8) | UInt32($1) }
        let device = devices[index]
        guard let keyDER = Data(base64Encoded: device.publicKey),
              let key = try? P256.Signing.PublicKey(derRepresentation: keyDER),
              let sig = try? P256.Signing.ECDSASignature(derRepresentation: signature) else {
            throw PlatformError("Verification failed.", status: 401)
        }
        var signed = authData
        signed.append(Data(SHA256.hash(data: clientData)))
        guard key.isValidSignature(sig, for: signed) else {
            throw PlatformError("Verification failed.", status: 401)
        }
        // A counter that goes backwards means a cloned key; passkeys that
        // sync (iCloud Keychain) always report 0.
        if counter != 0 || device.signCount != 0 {
            guard counter > device.signCount else { throw PlatformError("Verification failed.", status: 401) }
        }
        devices[index].signCount = counter
        save()
    }

    /// At most 5 failed tries in 5 minutes (signatures and passwords).
    private func limitFailures() throws {
        failures.removeAll { $0 < Date().addingTimeInterval(-300) }
        guard failures.count < 5 else { throw PlatformError("Too many tries. Wait a few minutes.", status: 429) }
    }

    private func checkClient(_ client: [String: Any], type: String, rpID: String, origin: String) throws {
        guard client["type"] as? String == type,
              client["origin"] as? String == origin,
              let challenge = client["challenge"] as? String,
              let entry = pending.removeValue(forKey: challenge),
              entry.kind == (type == "webauthn.create" ? "create" : "get"),
              entry.rpID == rpID, entry.expires > Date() else {
            throw PlatformError("Verification failed. Try again.", status: 401)
        }
    }

    private func newChallenge(rpID: String, kind: String) -> String {
        pending = pending.filter { $0.value.expires > Date() }
        var bytes = Data(count: 32)
        _ = bytes.withUnsafeMutableBytes { SecRandomCopyBytes(kSecRandomDefault, 32, $0.baseAddress!) }
        let key = Self.b64url(bytes)
        pending[key] = Pending(challenge: bytes, rpID: rpID, expires: Date().addingTimeInterval(120), kind: kind)
        return key
    }

    // MARK: Devices

    /// Allows a waiting device (from the prompt or the menu).
    func approveDevice(id: String) {
        guard let index = devices.firstIndex(where: { $0.id == id }) else { return }
        devices[index].approved = true
        save()
    }

    func removeDevice(id: String) {
        devices.removeAll { $0.id == id }
        save()
    }

    private func save() {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .prettyPrinted
        guard let data = try? encoder.encode(devices) else { return }
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: file, options: [.atomic])
        chmod(file.path, 0o600)
        onSwitch?()
    }

    // MARK: Password (Keychain)

    static func verify(_ password: String) throws {
        let node = try ODNode(session: ODSession.default(), type: ODNodeType(kODNodeTypeLocalNodes))
        let record = try node.record(withRecordType: kODRecordTypeUsers, name: NSUserName(), attributes: nil)
        try record.verifyPassword(password)
    }

    nonisolated private static var keychainItem: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount,
        ]
    }

    /// Never asks: only reading the password itself does.
    nonisolated static var keychainItemExists: Bool {
        SecItemCopyMatching(keychainItem as CFDictionary, nil) == errSecSuccess
    }

    /// SecItemDelete leaves an item that another build saved where it is
    /// (errSecInvalidOwnerEdit); this deletes it, and doesn't ask either.
    @discardableResult
    nonisolated static func deleteKeychainItem() -> OSStatus {
        var found: CFTypeRef?
        let status = SecItemCopyMatching(keychainItem.merging([kSecReturnRef as String: true]) { $1 } as CFDictionary, &found)
        guard status == errSecSuccess, let found, CFGetTypeID(found) == SecKeychainItemGetTypeID() else { return status }
        return SecKeychainItemDelete(found as! SecKeychainItem)
    }

    /// The new item belongs to this build, which may then read it unasked.
    nonisolated static func addKeychainItem(_ password: String) -> OSStatus {
        SecItemAdd(keychainItem.merging([
            kSecAttrLabel as String: "TailRemote passkey unlock",
            kSecValueData as String: Data(password.utf8),
        ]) { $1 } as CFDictionary, nil)
    }

    nonisolated static func readPassword(allowPrompt: Bool = false) -> String? {
        // kSecUseAuthenticationUIFail doesn't keep this Keychain from asking
        // (measured on macOS 27.3); this does, for the whole program.
        if !allowPrompt { SecKeychainSetUserInteractionAllowed(false) }
        defer { if !allowPrompt { SecKeychainSetUserInteractionAllowed(true) } }
        let query = keychainItem.merging([
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]) { $1 }
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data, let password = String(data: data, encoding: .utf8), !password.isEmpty else { return nil }
        return password
    }

    // MARK: Lock Screen

    nonisolated static var screenLocked: Bool {
        guard let session = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        return (session["CGSSessionScreenIsLocked"] as? Bool) == true
            || (session["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue == true
    }

    /// Wakes the Lock Screen, types the password and presses Return. Checks
    /// right before typing that the Lock Screen is still up, so the password
    /// never goes into an app.
    static func typeAtLockScreen(_ password: String) async {
        let source = CGEventSource(stateID: .hidSystemState)
        func key(_ code: CGKeyCode) {
            for down in [true, false] {
                CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down)?.post(tap: .cghidEventTap)
            }
        }
        key(0x38) // Shift: wakes the display and focuses the password field
        try? await Task.sleep(for: .milliseconds(600))
        guard screenLocked else { return }
        for scalar in password.unicodeScalars {
            var units = Array(String(scalar).utf16)
            for down in [true, false] {
                guard let event = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down) else { continue }
                event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: &units)
                event.post(tap: .cghidEventTap)
            }
            try? await Task.sleep(for: .milliseconds(12))
        }
        guard screenLocked else { return }
        key(0x24) // Return
    }

    // MARK: base64url

    nonisolated static func b64url(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    nonisolated static func unb64url(_ text: String) -> Data? {
        var s = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while s.count % 4 != 0 { s += "=" }
        return Data(base64Encoded: s)
    }
}
