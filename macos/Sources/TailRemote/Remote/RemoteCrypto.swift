import CryptoKit
import Foundation

// Native P2P (remote access without Tailscale): keys and signatures.
// Wire formats match signaling/core.mjs and web-remote/remote.js:
// public keys are raw uncompressed P-256 points (65 bytes), signatures are
// ECDSA P-256 / SHA-256 in raw r||s form (64 bytes), all base64url.
// See docs/NATIVE_P2P_IMPLEMENTATION.md, section 3 (D4).
enum RemoteCrypto {
    static func b64url(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    static func b64urlDecode(_ text: String) -> Data? {
        guard text.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }) else { return nil }
        var s = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        while s.count % 4 != 0 { s += "=" }
        return Data(base64Encoded: s)
    }

    /// Device id: first 22 base64url characters of SHA-256(raw public key).
    static func deviceID(publicKeyRaw: Data) -> String {
        String(b64url(Data(SHA256.hash(data: publicKeyRaw))).prefix(22))
    }

    static func sha256B64(_ text: String) -> String {
        b64url(Data(SHA256.hash(data: Data(text.utf8))))
    }

    static func verify(publicKeyB64: String, signatureB64: String, message: String) -> Bool {
        guard let raw = b64urlDecode(publicKeyB64), raw.count == 65,
              let sigData = b64urlDecode(signatureB64), sigData.count == 64,
              let key = try? P256.Signing.PublicKey(x963Representation: raw),
              let sig = try? P256.Signing.ECDSASignature(rawRepresentation: sigData) else { return false }
        return key.isValidSignature(sig, for: Data(message.utf8))
    }

    static func hmacSHA256(key: Data, message: String) -> Data {
        Data(HMAC<SHA256>.authenticationCode(for: Data(message.utf8), using: SymmetricKey(data: key)))
    }

    static func constantTimeEqual(_ a: Data, _ b: Data) -> Bool {
        guard a.count == b.count else { return false }
        var diff: UInt8 = 0
        for i in 0..<a.count { diff |= a[a.startIndex + i] ^ b[b.startIndex + i] }
        return diff == 0
    }

    static func randomBytes(_ count: Int) -> Data {
        var bytes = [UInt8](repeating: 0, count: count)
        _ = SecRandomCopyBytes(kSecRandomDefault, count, &bytes)
        return Data(bytes)
    }
}

/// This Mac's long-term identity for remote access. The private key is kept
/// in remote-identity.key next to settings.json (mode 0600). It isn't in the
/// Keychain because ad-hoc signed rebuilds would have to be allowed to read it
/// again after every build; move it there once builds are signed.
struct RemoteIdentity {
    let key: P256.Signing.PrivateKey

    var publicKeyRaw: Data { key.publicKey.x963Representation }
    var publicKeyB64: String { RemoteCrypto.b64url(publicKeyRaw) }
    var id: String { RemoteCrypto.deviceID(publicKeyRaw: publicKeyRaw) }

    func sign(_ message: String) throws -> String {
        RemoteCrypto.b64url(try key.signature(for: Data(message.utf8)).rawRepresentation)
    }

    static var fileURL: URL {
        SettingsStore.defaultURL.deletingLastPathComponent().appending(path: "remote-identity.key")
    }

    static func loadOrCreate() throws -> RemoteIdentity {
        let url = fileURL
        if let data = try? Data(contentsOf: url), data.count == 32,
           let key = try? P256.Signing.PrivateKey(rawRepresentation: data) {
            return RemoteIdentity(key: key)
        }
        let key = P256.Signing.PrivateKey()
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try key.rawRepresentation.write(to: url, options: [.atomic])
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        return RemoteIdentity(key: key)
    }
}
