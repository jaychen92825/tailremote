import Foundation
import os

/// Native P2P log category: `log stream --predicate 'category == "NativeP2P"' --info`.
let remoteLog = Logger(subsystem: AppIdentity.bundleIdentifier, category: "NativeP2P")

/// First 6 characters of an id, for logs.
func shortID(_ id: String) -> String { String(id.prefix(6)) }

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
    var onPairingRequest: ((_ name: String, _ requestID: String, _ completion: @escaping (Bool) -> Void) -> Void)?
    var onChange: (() -> Void)?
    /// A phone may not go on (all of them: nil): end what it has open.
    var onRevoked: ((_ phoneId: String?) -> Void)?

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
        client.onStateChange = { [weak self] state in
            remoteLog.info("signaling: \(String(describing: state), privacy: .public)")
            self?.onChange?()
        }
        client.onPeerJoined = { [weak self] peer, phoneId, pub in
            // The server checked that this socket holds the key; keep it to
            // match the signed messages that follow.
            guard RemoteCrypto.b64urlDecode(pub).map({ RemoteCrypto.deviceID(publicKeyRaw: $0) }) == phoneId else {
                remoteLog.error("peer-joined with a key that doesn't match its id: \(shortID(phoneId), privacy: .public)")
                return
            }
            self?.peerKeys[peer] = (phoneId, pub)
            let paired = self?.devices.device(id: phoneId) != nil
            remoteLog.info("peer joined: phone \(shortID(phoneId), privacy: .public) (paired: \(paired, privacy: .public))")
        }
        client.onPeerLeft = { [weak self] peer in
            remoteLog.info("peer left: \(shortID(peer), privacy: .public)")
            self?.peerKeys[peer] = nil
        }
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
        // The code on show names this server, which may be about to change.
        devices.cancelPairing()
        onRevoked?(nil)
        onChange?()
    }

    /// The code on show in the main window: the same one until it was used or
    /// ran out, so looking away and back doesn't make a scanned code useless.
    func currentPairingLink(macName: String) -> String? {
        if let offer = devices.offer, offer.expires > Date(), let shown = shownPairing, shown.secret == offer.secret {
            return shown.link
        }
        return makePairingLink(macName: macName)
    }

    private var shownPairing: (secret: Data, link: String)?

    /// Pairing link for the QR code. The secret is in the URL fragment, which
    /// browsers don't send to the server.
    private func makePairingLink(macName: String) -> String? {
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
        let link = origin + "/#pair=" + RemoteCrypto.b64url(json)
        shownPairing = (offer.secret, link)
        return link
    }

    func removeDevice(id: String) {
        devices.remove(id: id)
        for (peer, session) in sessions where session.phoneId == id {
            session.close()
            sessions[peer] = nil
        }
        onRevoked?(id)
        onChange?()
    }

    /// The Mac woke up or changed networks: see at once whether the signaling
    /// connection still works.
    func checkConnection() { signaling?.check() }

    // MARK: - Signed messages from phones

    private func handle(peer: String, body: [String: Any]) {
        let kind = (body["k"] as? String) ?? "?"
        let nonce = body["nonce"] as? String
        guard let key = peerKeys[peer] else {
            remoteLog.error("message \(kind, privacy: .public) from peer \(shortID(peer), privacy: .public) with no known key")
            if let nonce { reply(peer, ["k": "error", "nonce": nonce, "code": "unknown-peer"]) }
            return
        }
        remoteLog.info("message \(kind, privacy: .public) from phone \(shortID(key.phoneId), privacy: .public)")
        switch kind {
        case "pair-req": handlePairRequest(peer: peer, key: key, body: body)
        case "offer": handleOffer(peer: peer, key: key, body: body)
        default:
            if let nonce { reply(peer, ["k": "error", "nonce": nonce, "code": "bad-request"]) }
        }
    }

    private enum NonceCheck: String { case ok, stale, replayed, malformed }

    private func checkNonce(_ nonce: String, ts: Double) -> NonceCheck {
        let now = Date()
        usedNonces = usedNonces.filter { now.timeIntervalSince($0.value) < 600 }
        guard nonce.count >= 16, nonce.count <= 64 else { return .malformed }
        guard abs(now.timeIntervalSince1970 - ts / 1000) <= Self.clockSkew else { return .stale }
        guard usedNonces[nonce] == nil else { return .replayed }
        usedNonces[nonce] = now
        return .ok
    }

    private func reply(_ peer: String, _ body: [String: Any]) {
        signaling?.send(to: peer, body: body)
    }

    private func handlePairRequest(peer: String, key: (phoneId: String, publicKey: String), body: [String: Any]) {
        let phone = shortID(key.phoneId)
        guard let identity else { return }
        guard let nonce = body["nonce"] as? String else {
            remoteLog.error("pair-req from \(phone, privacy: .public) without nonce")
            return
        }
        guard let ts = (body["ts"] as? NSNumber)?.doubleValue,
              let proofB64 = body["proof"] as? String, let proof = RemoteCrypto.b64urlDecode(proofB64),
              let sig = body["sig"] as? String else {
            remoteLog.error("pair-req from \(phone, privacy: .public): missing fields")
            return reply(peer, ["k": "error", "nonce": nonce, "code": "bad-request"])
        }
        let rawName = (body["name"] as? String) ?? "Phone"
        let name = String(rawName.filter { !$0.isNewline }.prefix(60))
        let message = "tr-pair-v1|\(identity.id)|\(key.publicKey)|\(nonce)|\(Int64(ts))"
        let signatureOK = RemoteCrypto.verify(publicKeyB64: key.publicKey, signatureB64: sig, message: message)
        remoteLog.info("pair-req from \(phone, privacy: .public): signature \(signatureOK ? "ok" : "bad", privacy: .public)")
        guard signatureOK else { return reply(peer, ["k": "error", "nonce": nonce, "code": "bad-signature"]) }
        let nonceCheck = checkNonce(nonce, ts: ts)
        remoteLog.info("pair-req from \(phone, privacy: .public): timestamp/nonce \(nonceCheck.rawValue, privacy: .public)")
        guard nonceCheck == .ok else {
            return reply(peer, ["k": "error", "nonce": nonce, "code": nonceCheck == .stale ? "stale" : "bad-request"])
        }
        let proofCheck = devices.checkPairingProof(proof, message: message)
        remoteLog.info("pair-req from \(phone, privacy: .public): pairing code \(proofCheck.rawValue, privacy: .public)")
        switch proofCheck {
        case .ok: break
        case .noOffer, .expired, .wrong:
            return reply(peer, ["k": "error", "nonce": nonce, "code": "pairing-expired"])
        case .closed:
            return reply(peer, ["k": "error", "nonce": nonce, "code": "pairing-closed"])
        }
        let phoneId = key.phoneId
        let publicKey = key.publicKey
        guard let ask = onPairingRequest else {
            remoteLog.error("pair-req from \(phone, privacy: .public): no confirmation handler")
            return reply(peer, ["k": "pair-denied", "nonce": nonce])
        }
        // Tell the phone the request arrived and passed the checks, so it can
        // say "confirm on your Mac" only now.
        let acked = signaling?.send(to: peer, body: ["k": "pair-ack", "nonce": nonce]) ?? false
        remoteLog.info("pair-req from \(phone, privacy: .public): ack sent \(acked, privacy: .public); asking at the Mac")
        ask(name, nonce) { [weak self] allowed in
            guard let self, let identity = self.identity else { return }
            remoteLog.info("pair-req from \(phone, privacy: .public): \(allowed ? "allowed" : "denied", privacy: .public) at the Mac")
            if allowed {
                self.devices.add(id: phoneId, publicKey: publicKey, name: name)
                let okSig = (try? identity.sign("tr-pair-ok-v1|\(identity.id)|\(phoneId)|\(nonce)")) ?? ""
                let sent = self.signaling?.send(to: peer, body: ["k": "pair-ok", "nonce": nonce, "sig": okSig]) ?? false
                remoteLog.info("pair-ok to \(phone, privacy: .public): sent \(sent, privacy: .public)")
            } else {
                self.devices.cancelPairing()
                let sent = self.signaling?.send(to: peer, body: ["k": "pair-denied", "nonce": nonce]) ?? false
                remoteLog.info("pair-denied to \(phone, privacy: .public): sent \(sent, privacy: .public)")
            }
            self.onChange?()
        }
    }

    private func handleOffer(peer: String, key: (phoneId: String, publicKey: String), body: [String: Any]) {
        guard let identity, let nonce = body["nonce"] as? String else { return }
        guard let ts = (body["ts"] as? NSNumber)?.doubleValue,
              let sdp = body["sdp"] as? String, sdp.utf8.count < 12_000,
              let sig = body["sig"] as? String else {
            return reply(peer, ["k": "error", "nonce": nonce, "code": "bad-request"])
        }
        let phoneId = key.phoneId
        guard devices.isPaired(id: phoneId, publicKey: key.publicKey) else {
            return reply(peer, ["k": "error", "nonce": nonce, "code": "not-paired"])
        }
        let message = "tr-offer-v1|\(identity.id)|\(phoneId)|\(nonce)|\(Int64(ts))|\(RemoteCrypto.sha256B64(sdp))"
        guard RemoteCrypto.verify(publicKeyB64: key.publicKey, signatureB64: sig, message: message) else {
            remoteLog.error("offer from \(shortID(phoneId), privacy: .public): bad signature")
            return reply(peer, ["k": "error", "nonce": nonce, "code": "bad-signature"])
        }
        let nonceCheck = checkNonce(nonce, ts: ts)
        guard nonceCheck == .ok else {
            remoteLog.error("offer from \(shortID(phoneId), privacy: .public): \(nonceCheck.rawValue, privacy: .public)")
            return reply(peer, ["k": "error", "nonce": nonce, "code": nonceCheck == .stale ? "stale" : "bad-request"])
        }
        remoteLog.info("offer from \(shortID(phoneId), privacy: .public): accepted, answering")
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

    /// This Mac's own Tailscale addresses (IPv4); empty while Tailscale is off.
    static func tailscaleAddresses() -> [String] {
        DirectNetwork.interfaces()
            .filter { $0.name.hasPrefix("utun") && isTailscale($0.address) }
            .map(\.address)
    }

    /// Turns the Tailscale candidates of an answer into lines browsers skip.
    /// The phone page tries the local network and the direct path first and
    /// adds these only when neither works in time (remote.js, heldBack). They
    /// stay inside the answer, so the Mac's signature covers them; a page from
    /// before this ignores them.
    static func holdBackTailscale(_ sdp: String) -> String {
        let candidate = "a=candidate:"
        return sdp.components(separatedBy: "\r\n").map { line in
            guard line.hasPrefix(candidate) else { return line }
            let fields = line.split(separator: " ")
            guard fields.count > 4, isTailscale(String(fields[4])) else { return line }
            return "a=x-tr-tailscale:" + line.dropFirst(candidate.count)
        }.joined(separator: "\r\n")
    }

    static func isTailscale(_ ip: String) -> Bool {
        let parts = ip.split(separator: ".").compactMap { Int($0) }
        if parts.count == 4 { return parts[0] == 100 && (64...127).contains(parts[1]) }
        return ip.lowercased().hasPrefix("fd7a:115c:a1e0")
    }

    /// Removes the phone's Tailscale candidates from an offer, so the Mac
    /// doesn't start on Tailscale while a direct path is still being tried.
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
