import CTailRTC
import Foundation

/// A request that came through the remote tunnel, for HostHTTPServer.
struct RemoteTunnelRequest: Sendable {
    let method: String
    let path: String
    let query: [String: String]
    let headers: [String: String]
    let body: Data
    let phoneId: String
    /// No direct path worked and the phone's link runs over Tailscale.
    var overTailscale = false
}

/// The data-only TailRTC session a paired phone opens through the signaling
/// service ("control session", design D1/D2). Everything the viewer asks the
/// Mac for, including POST /api/offer for the video session, travels over its
/// DataChannel as framed HTTP requests and responses:
///
///   byte 0      frame type
///   bytes 1..4  request id (big endian)
///   bytes 5..   payload
///
///   0x01 request head  JSON {"m": method, "p": path?query, "h": {headers}}
///   0x02 request body  bytes (repeat)
///   0x03 request end
///   0x11 response head JSON {"s": status, "h": {headers}}
///   0x12 response body bytes (repeat, <= 16 KB each; answers may interleave)
///   0x13 response end
///   0x20 ping / 0x21 pong (id 0); a ping may carry a note for this Mac's log
@MainActor
final class RemoteControlSession {
    let phoneId: String
    let peer: String
    /// The phone reaches this Mac through the relay.
    let relayed: Bool
    let createdAt = Date()
    private(set) var connected = false
    private(set) var selectedPeer = ""

    var onClosed: ((RemoteControlSession) -> Void)?
    var onConnected: ((RemoteControlSession) -> Void)?

    private var rtc: OpaquePointer?
    private var box: Unmanaged<Box>?
    private let dispatch: @Sendable (RemoteTunnelRequest) async -> HostResponse
    private var incoming: [UInt32: Incoming] = [:]
    private var outgoing = RemoteSendQueue()
    private var window = RemoteSendWindow()
    private var flushScheduled = false
    private var closed = false
    private var connectedAt: TimeInterval = 0
    private var lastHeard: TimeInterval = 0
    private var connectTimeout: DispatchWorkItem?

    private struct Incoming {
        var method: String
        var target: String
        var headers: [String: String]
        var body = Data()
    }

    static let maxRequestBody = 13 * 1024 * 1024
    static let maxConcurrentRequests = 32

    final class Box: @unchecked Sendable {
        private let lock = NSLock()
        private weak var _owner: RemoteControlSession?
        init(_ owner: RemoteControlSession) { _owner = owner }
        var owner: RemoteControlSession? { lock.withLock { _owner } }
        func detach() { lock.withLock { _owner = nil } }
    }

    /// "LAN", "Direct P2P", "Tailscale" or "Relay".
    var path: String { relayed ? "Relay" : RemoteConnect.pathKind(selectedPeer) }

    init(phoneId: String, peer: String, relayed: Bool = false, dispatch: @escaping @Sendable (RemoteTunnelRequest) async -> HostResponse) throws {
        self.phoneId = phoneId
        self.peer = peer
        self.relayed = relayed
        self.dispatch = dispatch
        var cfg = tailrtc_config_t()
        let box = Unmanaged.passRetained(Box(self))
        self.box = box
        cfg.user_data = box.toOpaque()
        cfg.on_connected = { user in
            guard let user, let owner = Unmanaged<Box>.fromOpaque(user).takeUnretainedValue().owner else { return }
            Task { @MainActor in owner.handleConnected() }
        }
        cfg.on_disconnected = { user in
            guard let user, let owner = Unmanaged<Box>.fromOpaque(user).takeUnretainedValue().owner else { return }
            Task { @MainActor in owner.close(RemoteControlSession.ending(silentFor: ProcessInfo.processInfo.systemUptime - owner.lastHeard)) }
        }
        cfg.on_datachannel_message = { user, ptr, len in
            guard let user, let owner = Unmanaged<Box>.fromOpaque(user).takeUnretainedValue().owner,
                  let ptr, len > 0 else { return }
            let data = Data(bytes: ptr, count: len)
            Task { @MainActor in owner.handleFrame(data) }
        }
        cfg.tailscale_only = 0
        cfg.mtu = 1200
        guard let created = tailrtc_create(&cfg) else {
            box.release()
            self.box = nil
            throw MediaError("Failed to start a remote session.")
        }
        rtc = created
    }

    /// Answers the phone's offer: LAN candidates, a public (STUN) one, the
    /// IPv6 one, and this Mac's Tailscale addresses held back for when none
    /// of them works.
    func answer(offer: String) async throws -> String {
        guard let rtc, !closed else { throw MediaError("Session closed.") }
        let publicAddress = await RemoteSTUN.gatherPublicCandidate(rtc)
        guard !closed, let rtc = self.rtc else { throw MediaError("Session closed.") }
        remoteLog.info("control session \(shortID(self.phoneId), privacy: .public): public address \(publicAddress ?? "none (LAN only)", privacy: .public)")
        let hostIPs = RemoteConnect.directAddresses() + RemoteConnect.tailscaleAddresses()
        let (rc, sdp) = TailRTCSession.callOfferAPI(offerSDP: RemoteConnect.stripTailscaleCandidates(offer), hostIPs: hostIPs) { offerPtr, ips, count, buf, cap in
            tailrtc_handle_offer(rtc, offerPtr, ips, count, buf, cap)
        }
        guard rc == 0 else { throw MediaError("Couldn't answer the remote offer (rc=\(rc)).") }
        let timeout = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self, !self.connected else { return }
                remoteLog.error("control session \(shortID(self.phoneId), privacy: .public): no connection within 30 s")
                self.close()
            }
        }
        connectTimeout = timeout
        DispatchQueue.main.asyncAfter(deadline: .now() + 30, execute: timeout)
        return RemoteConnect.holdBackTailscale(RemoteConnect.rankIPv6Last(sdp))
    }

    /// `why` is for the log, which has only connections that were up.
    func close(_ why: String = "closed by this Mac") {
        guard !closed else { return }
        closed = true
        if connected {
            let lasted = Int(ProcessInfo.processInfo.systemUptime - connectedAt)
            remoteLog.notice("control session \(shortID(self.phoneId), privacy: .public): ended after \(lasted, privacy: .public) s over \(self.path, privacy: .public): \(why, privacy: .public)")
        }
        connectTimeout?.cancel()
        box?.takeUnretainedValue().detach()
        if let rtc { tailrtc_destroy(rtc) }
        rtc = nil
        box?.release()
        box = nil
        incoming.removeAll()
        outgoing.removeAll()
        onClosed?(self)
    }

    /// The engine doesn't say why a connection ended. The phone is heard at
    /// least every 15 s, and one that goes silent is given up after 30.
    nonisolated static func ending(silentFor seconds: TimeInterval) -> String {
        seconds < 20 ? "closed by the phone" : "nothing heard from the phone for \(Int(seconds)) s"
    }

    /// What a phone may write into the log: one short line of plain text.
    nonisolated static func note(_ payload: Data) -> String? {
        let text = String(decoding: payload.prefix(160), as: UTF8.self).filter { $0.isASCII && ($0.isLetter || $0.isNumber || " .,-".contains($0)) }
        return text.isEmpty ? nil : text
    }

    private func handleConnected() {
        guard !closed else { return }
        connected = true
        connectedAt = ProcessInfo.processInfo.systemUptime
        lastHeard = connectedAt
        connectTimeout?.cancel()
        if let rtc {
            let capacity = 80
            var buf = [CChar](repeating: 0, count: capacity)
            tailrtc_get_selected_peer(rtc, &buf, capacity)
            selectedPeer = String(cString: buf)
        }
        remoteLog.notice("control session \(shortID(self.phoneId), privacy: .public): connected via \(self.path, privacy: .public) \(self.selectedPeer, privacy: .private)")
        onConnected?(self)
    }

    // MARK: - Tunnel

    private func handleFrame(_ data: Data) {
        guard !closed, data.count >= 5 else { return }
        lastHeard = ProcessInfo.processInfo.systemUptime
        let bytes = [UInt8](data)
        let type = bytes[0]
        let id = UInt32(bytes[1]) << 24 | UInt32(bytes[2]) << 16 | UInt32(bytes[3]) << 8 | UInt32(bytes[4])
        let payload = data.subdata(in: 5..<data.count)
        switch type {
        case 0x01:
            guard incoming.count < Self.maxConcurrentRequests,
                  let head = (try? JSONSerialization.jsonObject(with: payload)) as? [String: Any],
                  let method = head["m"] as? String, let target = head["p"] as? String, target.hasPrefix("/") else {
                return respond(id: id, status: 400, headers: ["content-type": "text/plain"], body: Data("bad request".utf8))
            }
            var headers: [String: String] = [:]
            for (k, v) in (head["h"] as? [String: String]) ?? [:] { headers[k.lowercased()] = v }
            incoming[id] = Incoming(method: method.uppercased(), target: target, headers: headers)
        case 0x02:
            guard var req = incoming[id] else { return }
            guard req.body.count + payload.count <= Self.maxRequestBody else {
                incoming[id] = nil
                return respond(id: id, status: 413, headers: ["content-type": "text/plain"], body: Data("too large".utf8))
            }
            req.body.append(payload)
            incoming[id] = req
        case 0x03:
            guard let req = incoming.removeValue(forKey: id) else { return }
            run(id: id, req)
        case 0x20:
            if let note = Self.note(payload) {
                remoteLog.notice("control session \(shortID(self.phoneId), privacy: .public): the phone says: \(note, privacy: .public)")
            }
            outgoing.addUrgent(RemoteSendQueue.frame(0x21, 0, Data()))
            flush()
        default:
            break
        }
    }

    private func run(id: UInt32, _ req: Incoming) {
        let comps = URLComponents(string: "http://x" + req.target)
        var query: [String: String] = [:]
        for item in comps?.queryItems ?? [] { query[item.name] = item.value ?? "" }
        let request = RemoteTunnelRequest(
            method: req.method,
            path: comps?.percentEncodedPath.removingPercentEncoding ?? req.target,
            query: query,
            headers: req.headers,
            body: req.body,
            phoneId: phoneId,
            overTailscale: path == "Tailscale"
        )
        let dispatch = self.dispatch
        Task { @MainActor [weak self] in
            let response = await dispatch(request)
            var headers = response.headers
            var body = response.body
            if let packed = await Self.deflated(body, headers: headers, accept: request.headers["x-tr-accept"]) {
                body = packed
                headers["x-tr-encoding"] = "deflate-raw"
            }
            guard let self, !self.closed else { return }
            self.respond(id: id, status: response.status, headers: headers, body: body)
        }
    }

    /// Text shrinks to about a quarter, which on mobile data is most of the
    /// wait for the viewer page. Only for pages that say they can unpack it.
    nonisolated static func deflated(_ body: Data, headers: [String: String], accept: String?) async -> Data? {
        guard accept == "deflate-raw", body.count >= 1024 else { return nil }
        let type = headers.first { $0.key.lowercased() == "content-type" }?.value ?? ""
        guard ["text/", "application/json", "application/manifest+json", "image/svg+xml"].contains(where: type.hasPrefix) else { return nil }
        // NSData's zlib is raw DEFLATE (RFC 1951), the browser's "deflate-raw".
        guard let packed = try? (body as NSData).compressed(using: .zlib) as Data, packed.count < body.count else { return nil }
        return packed
    }

    private func respond(id: UInt32, status: Int, headers: [String: String], body: Data) {
        let head: [String: Any] = ["s": status, "h": headers]
        guard let headData = try? JSONSerialization.data(withJSONObject: head) else { return }
        outgoing.add(id: id, head: headData, body: body)
        flush()
    }

    /// Sends queued frames, but only a little ahead of what the phone has
    /// confirmed; when that is reached, or TailRTC's own queue is full (-3),
    /// tries again shortly.
    private func flush() {
        guard let rtc, !closed else { return }
        while let next = outgoing.next() {
            let unacked = tailrtc_datachannel_unacked_bytes(rtc)
            window.update(unacked: unacked, busy: true, now: ProcessInfo.processInfo.systemUptime)
            guard window.hasRoom(unacked: unacked) else { return flushSoon() }
            let rc = next.withUnsafeBytes { buf in
                tailrtc_send_datachannel_binary(rtc, buf.bindMemory(to: UInt8.self).baseAddress, buf.count)
            }
            if rc == -3 || rc == -2 { return flushSoon() }
            if rc == 0 {
                window.accept(next.count)
            } else {
                remoteLog.error("control session: dropping a frame (rc=\(rc, privacy: .public))")
            }
            outgoing.sent()
        }
        window.update(unacked: 0, busy: false, now: 0)
    }

    private func flushSoon() {
        guard !flushScheduled else { return }
        flushScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.01) { [weak self] in
            MainActor.assumeIsolated {
                self?.flushScheduled = false
                self?.flush()
            }
        }
    }
}
