import Foundation

/// Native P2P remote access (no Tailscale), behind RemoteSettings.enabled.
/// Owns this Mac's identity, the paired phones, the signaling connection and
/// the phones' control sessions. Security model and message formats:
/// docs/NATIVE_P2P_IMPLEMENTATION.md (D4, section 4).
@MainActor
final class RemoteConnect {
    let devices = RemoteDevices()
    private(set) var identity: RemoteIdentity?
    private var signaling: RemoteSignalingClient?
    private var sessions: [String: RemoteControlSession] = [:]   // peer -> session
    private var peerKeys: [String: (phoneId: String, publicKey: String)] = [:]
    private var usedNonces: [String: Date] = [:]
    private let dispatch: @Sendable (RemoteTunnelRequest) async -> HostResponse

    /// Asks the person at the Mac whether to pair a phone (set by the app).
    /// Call the completion with true to allow.
    var onPairingRequest: ((_ name: String, _ completion: @escaping (Bool) -> Void) -> Void)?
    var onChange: (() -> Void)?

    static let maxSessions = 4
    static let clockSkew: TimeInterval = 120

    init(dispatch: @escaping @Sendable (RemoteTunnelRequest) async -> HostResponse) {
        self.dispatch = dispatch
    }

    var signalingState: RemoteSignalingClient.State { signaling?.state ?? .stopped }
    var activeSessions: [RemoteControlSession] { Array(sessions.values) }

    /// Starts or stops according to the settings. Safe to call repeatedly.
    func apply() {
        guard RemoteSettings.enabled, let url = RemoteSettings.signalURL else {
            stop()
            return
        }
        do {
            if identity == nil { identity = try RemoteIdentity.loadOrCreate() }
        } catch {
            NSLog("TailRemote remote: can't load identity: %@", error.localizedDescription)
            return
        }
        guard let identity, signaling == nil else { return }
        let client = RemoteSignalingClient(identity: identity, url: url)
        client.onStateChange = { [weak self] _ in self?.onChange?() }
        client.onPeerJoined = { [weak self] peer, phoneId, pub in
            // The server checked that this socket holds the key; keep it to
            // match the signed messages that follow.
            guard RemoteCrypto.b64urlDecode(pub).map({ RemoteCrypto.deviceID(publicKeyRaw: $0) }) == phoneId else { return }
            self?.peerKeys[peer] = (phoneId, pub)
        }
        client.onPeerLeft = { [weak self] peer in self?.peerKeys[peer] = nil }
        client.onMessage = { [weak self] peer, body in self?.handle(peer: peer, body: body) }
        signaling = client
        client.start()
    }

    func stop() {
        signaling?.stop()
        signaling = nil
        for session in sessions.values { session.close() }
        sessions.removeAll()
        peerKeys.removeAll()
        onChange?()
    }

    /// Pairing link for the QR code. The secret is in the URL fragment, which
    /// browsers don't send to the server.
    func makePairingLink(macName: String) -> String? {
        guard let identity, let url = RemoteSettings.signalURL,
              let origin = RemoteSettings.bootstrapOrigin(for: url) else { return nil }
        let offer = devices.startPairing()
        let payload: [String: Any] = [
            "v": 1,
            "m": identity.id,
            "k": identity.publicKeyB64,
            "c": RemoteCrypto.b64url(offer.secret),
            "n": macName,
            "e": Int(offer.expires.timeIntervalSince1970),
        ]
        guard let json = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]) else { return nil }
        return origin + "/#pair=" + RemoteCrypto.b64url(json)
    }

    func removeDevice(id: String) {
        devices.remove(id: id)
        for (peer, session) in sessions where session.phoneId == id {
            session.close()
            sessions[peer] = nil
        }
        onChange?()
    }

    // MARK: - Signed messages from phones

    private func handle(peer: String, body: [String: Any]) {
        guard let kind = body["k"] as? String, let key = peerKeys[peer] else { return }
        switch kind {
        case "pair-req": handlePairRequest(peer: peer, key: key, body: body)
        case "offer": handleOffer(peer: peer, key: key, body: body)
        default: break
        }
    }

    private func freshNonce(_ nonce: String, ts: Double) -> Bool {
        let now = Date()
        usedNonces = usedNonces.filter { now.timeIntervalSince($0.value) < 600 }
        guard nonce.count >= 16, nonce.count <= 64,
              abs(now.timeIntervalSince1970 - ts / 1000) <= Self.clockSkew,
              usedNonces[nonce] == nil else { return false }
        usedNonces[nonce] = now
        return true
    }

    private func reply(_ peer: String, _ body: [String: Any]) {
        signaling?.send(to: peer, body: body)
    }

    private func handlePairRequest(peer: String, key: (phoneId: String, publicKey: String), body: [String: Any]) {
        guard let identity,
              let nonce = body["nonce"] as? String, let ts = body["ts"] as? Double,
              let proofB64 = body["proof"] as? String, let proof = RemoteCrypto.b64urlDecode(proofB64),
              let sig = body["sig"] as? String else { return }
        let rawName = (body["name"] as? String) ?? "Phone"
        let name = String(rawName.filter { !$0.isNewline }.prefix(60))
        let message = "tr-pair-v1|\(identity.id)|\(key.publicKey)|\(nonce)|\(Int64(ts))"
        guard freshNonce(nonce, ts: ts),
              RemoteCrypto.verify(publicKeyB64: key.publicKey, signatureB64: sig, message: message) else {
            return reply(peer, ["k": "error", "nonce": nonce, "code": "bad-request"])
        }
        guard devices.checkPairingProof(proof, message: message) else {
            return reply(peer, ["k": "error", "nonce": nonce, "code": "pairing-expired"])
        }
        let phoneId = key.phoneId
        let publicKey = key.publicKey
        guard let ask = onPairingRequest else { return reply(peer, ["k": "pair-denied", "nonce": nonce]) }
        ask(name) { [weak self] allowed in
            guard let self, let identity = self.identity else { return }
            if allowed {
                self.devices.add(id: phoneId, publicKey: publicKey, name: name)
                let okSig = (try? identity.sign("tr-pair-ok-v1|\(identity.id)|\(phoneId)|\(nonce)")) ?? ""
                self.reply(peer, ["k": "pair-ok", "nonce": nonce, "sig": okSig])
            } else {
                self.devices.cancelPairing()
                self.reply(peer, ["k": "pair-denied", "nonce": nonce])
            }
            self.onChange?()
        }
    }

    private func handleOffer(peer: String, key: (phoneId: String, publicKey: String), body: [String: Any]) {
        guard let identity,
              let nonce = body["nonce"] as? String, let ts = body["ts"] as? Double,
              let sdp = body["sdp"] as? String, sdp.utf8.count < 12_000,
              let sig = body["sig"] as? String else { return }
        let phoneId = key.phoneId
        guard devices.isPaired(id: phoneId, publicKey: key.publicKey) else {
            return reply(peer, ["k": "error", "nonce": nonce, "code": "not-paired"])
        }
        let message = "tr-offer-v1|\(identity.id)|\(phoneId)|\(nonce)|\(Int64(ts))|\(RemoteCrypto.sha256B64(sdp))"
        guard RemoteCrypto.verify(publicKeyB64: key.publicKey, signatureB64: sig, message: message),
              freshNonce(nonce, ts: ts) else {
            return reply(peer, ["k": "error", "nonce": nonce, "code": "bad-signature"])
        }
        sessions[peer]?.close()
        guard sessions.count < Self.maxSessions else {
            return reply(peer, ["k": "error", "nonce": nonce, "code": "busy"])
        }
        let session: RemoteControlSession
        do {
            session = try RemoteControlSession(phoneId: phoneId, peer: peer, dispatch: dispatch)
        } catch {
            return reply(peer, ["k": "error", "nonce": nonce, "code": "internal"])
        }
        session.onClosed = { [weak self] closed in
            guard let self, self.sessions[closed.peer] === closed else { return }
            self.sessions[closed.peer] = nil
            self.onChange?()
        }
        sessions[peer] = session
        devices.touch(id: phoneId)
        Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                let answer = try await session.answer(offer: sdp)
                let answerSig = try identity.sign("tr-answer-v1|\(identity.id)|\(phoneId)|\(nonce)|\(RemoteCrypto.sha256B64(answer))")
                self.reply(peer, ["k": "answer", "nonce": nonce, "sdp": answer, "sig": answerSig])
            } catch {
                session.close()
                self.reply(peer, ["k": "error", "nonce": nonce, "code": "internal"])
            }
            self.onChange?()
        }
    }

    // MARK: - Helpers

    /// IPv4 addresses to offer as host candidates: active LAN interfaces,
    /// never Tailscale or other VPN interfaces.
    static func lanAddresses() -> [String] {
        DirectNetwork.interfaces()
            .filter { !$0.label.hasPrefix("VPN") && !isTailscale($0.address) }
            .map(\.address)
    }

    static func isTailscale(_ ip: String) -> Bool {
        let parts = ip.split(separator: ".").compactMap { Int($0) }
        if parts.count == 4 { return parts[0] == 100 && (64...127).contains(parts[1]) }
        return ip.lowercased().hasPrefix("fd7a:115c:a1e0")
    }

    /// Removes the phone's Tailscale candidates from an offer, so a remote
    /// session never runs over Tailscale even when the phone has it on.
    static func stripTailscaleCandidates(_ sdp: String) -> String {
        let lines = sdp.components(separatedBy: "\r\n")
        let kept = lines.filter { line in
            guard line.hasPrefix("a=candidate:") else { return true }
            let fields = line.split(separator: " ")
            return fields.count < 5 || !isTailscale(String(fields[4]))
        }
        return kept.joined(separator: "\r\n")
    }

    /// "Tailscale", "LAN" or "Direct P2P" for a selected peer "ip:port".
    static func pathKind(_ peer: String) -> String {
        let ip = peer.split(separator: ":").dropLast().joined(separator: ":")
        if isTailscale(ip) { return "Tailscale" }
        let parts = ip.split(separator: ".").compactMap { Int($0) }
        if parts.count == 4 {
            if parts[0] == 10 || parts[0] == 192 && parts[1] == 168 || parts[0] == 172 && (16...31).contains(parts[1]) {
                return "LAN"
            }
        }
        return "Direct P2P"
    }
}
