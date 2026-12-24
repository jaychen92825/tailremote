import Foundation

/// Phones paired for remote access, kept in remote-devices.json next to
/// settings.json. Only public keys are stored. A phone gets here only after
/// it proved the one-time pairing secret from the Mac's QR code and someone at
/// the Mac pressed Allow.
@MainActor
final class RemoteDevices {
    struct Device: Codable, Equatable {
        var id: String          // device id (hash of the key)
        var publicKey: String   // raw P-256, base64url
        var name: String
        var created: Date
        var lastSeen: Date?
    }

    /// One pairing offer at a time: the secret in the QR code, valid for 5 minutes.
    struct PairingOffer {
        let secret: Data
        let expires: Date
        var failures = 0
    }

    private(set) var devices: [Device] = []
    private(set) var offer: PairingOffer?
    private let file: URL

    static let pairingLifetime: TimeInterval = 5 * 60
    static let maxPairingFailures = 5

    init(file: URL = SettingsStore.defaultURL.deletingLastPathComponent().appending(path: "remote-devices.json")) {
        self.file = file
        if let data = try? Data(contentsOf: file),
           let saved = try? JSONDecoder().decode([Device].self, from: data) {
            devices = saved
        }
    }

    func device(id: String) -> Device? { devices.first { $0.id == id } }

    /// Checks a phone's key against the paired list.
    func isPaired(id: String, publicKey: String) -> Bool {
        devices.contains { $0.id == id && $0.publicKey == publicKey }
    }

    func startPairing() -> PairingOffer {
        let next = PairingOffer(secret: RemoteCrypto.randomBytes(16), expires: Date().addingTimeInterval(Self.pairingLifetime))
        offer = next
        return next
    }

    func cancelPairing() { offer = nil }

    enum ProofResult: String {
        case ok
        case noOffer = "pairing-expired"      // no code open (never made, used, cancelled or closed)
        case expired = "pairing-expired-time" // the 5 minutes ran out
        case wrong = "pairing-wrong"
        case closed = "pairing-closed"        // too many wrong proofs
    }

    /// Checks the phone's proof of the pairing secret. Too many wrong proofs
    /// close the offer, so the secret can't be guessed online.
    func checkPairingProof(_ proof: Data, message: String) -> ProofResult {
        guard var current = offer else { return .noOffer }
        guard Date() < current.expires else { offer = nil; return .expired }
        let expected = RemoteCrypto.hmacSHA256(key: current.secret, message: message)
        if RemoteCrypto.constantTimeEqual(expected, proof) { return .ok }
        current.failures += 1
        if current.failures >= Self.maxPairingFailures {
            offer = nil
            return .closed
        }
        offer = current
        return .wrong
    }

    func add(id: String, publicKey: String, name: String) {
        devices.removeAll { $0.id == id }
        devices.append(Device(id: id, publicKey: publicKey, name: name, created: Date(), lastSeen: Date()))
        offer = nil
        save()
    }

    func touch(id: String) {
        guard let i = devices.firstIndex(where: { $0.id == id }) else { return }
        devices[i].lastSeen = Date()
        save()
    }

    func remove(id: String) {
        devices.removeAll { $0.id == id }
        save()
    }

    func removeAll() {
        devices = []
        save()
    }

    private func save() {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        guard let data = try? encoder.encode(devices) else { return }
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: file, options: [.atomic])
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: file.path)
    }
}
