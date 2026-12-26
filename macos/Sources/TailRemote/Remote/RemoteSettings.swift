import CTailRTC
import Foundation
import os

/// Settings for remote access without Tailscale (native P2P). Off by default;
/// the existing Tailscale, Direct Network and local paths don't use any of it.
enum RemoteSettings {
    static let enabledKey = "nativeP2PEnabled"
    static let signalURLKey = "nativeP2PSignalURL"
    static let stunKey = "nativeP2PStunServers"

    static var enabled: Bool {
        get { UserDefaults.standard.bool(forKey: enabledKey) }
        set { UserDefaults.standard.set(newValue, forKey: enabledKey) }
    }

    /// WebSocket URL of the signaling service, e.g. wss://signal.example.com/v1/ws.
    /// Plain ws:// is accepted only for localhost / 127.0.0.1 (development).
    static var signalURL: URL? {
        get { UserDefaults.standard.string(forKey: signalURLKey).flatMap(validatedSignalURL) }
        set { UserDefaults.standard.set(newValue?.absoluteString, forKey: signalURLKey) }
    }

    static func validatedSignalURL(_ text: String) -> URL? {
        guard var comps = URLComponents(string: text.trimmingCharacters(in: .whitespacesAndNewlines)),
              let scheme = comps.scheme?.lowercased(), let host = comps.host?.lowercased(), !host.isEmpty else { return nil }
        if scheme == "https" { comps.scheme = "wss" } else if scheme == "http" { comps.scheme = "ws" }
        guard let s = comps.scheme else { return nil }
        let local = host == "localhost" || host == "127.0.0.1" || host == "::1"
        guard s == "wss" || (s == "ws" && local) else { return nil }
        if comps.path.isEmpty || comps.path == "/" { comps.path = "/v1/ws" }
        return comps.url
    }

    /// Web origin of the bootstrap page that pairing links point at.
    static func bootstrapOrigin(for signal: URL) -> String? {
        guard var comps = URLComponents(url: signal, resolvingAgainstBaseURL: false) else { return nil }
        comps.scheme = comps.scheme == "wss" ? "https" : "http"
        comps.path = ""
        comps.query = nil
        return comps.url?.absoluteString
    }

    /// Who passkeys made on the remote page belong to: its host name and its
    /// origin, as the browser reports it. nil where the page can't have
    /// passkeys (plain http, an IP address, localhost).
    static func passkeyParty(for signal: URL) -> (rpID: String, origin: String)? {
        guard let origin = bootstrapOrigin(for: signal)?.lowercased(), origin.hasPrefix("https://"),
              let host = signal.host?.lowercased(), host.contains("."), !host.contains(":"),
              host.rangeOfCharacter(from: .letters) != nil else { return nil }
        // Browsers leave the default port out of the origin.
        return (host, origin.hasSuffix(":443") ? String(origin.dropLast(4)) : origin)
    }

    /// Public STUN servers, asked in this order (the later ones a moment after). Free public servers have no SLA,
    /// so the list is a setting ("host:port" strings).
    static var stunServers: [(host: String, port: UInt16)] {
        let raw = UserDefaults.standard.stringArray(forKey: stunKey) ?? ["stun.cloudflare.com:3478", "stun.l.google.com:19302"]
        return raw.compactMap { item in
            let parts = item.split(separator: ":")
            guard parts.count == 2, let port = UInt16(parts[1]), port > 0 else { return nil }
            return (String(parts[0]), port)
        }
    }
}

/// Asks STUN for the public address of a TailRTC session's own UDP socket and
/// adds it to the session's answer as a srflx candidate. Blocks a background
/// thread, never the main thread. Call before tailrtc_handle_offer.
enum RemoteSTUN {
    private struct RTCRef: @unchecked Sendable { let rtc: OpaquePointer }

    /// The server that answered last: asked first the next time, so a network
    /// where one of them is blocked pays for finding out only once.
    private static let lastGood = OSAllocatedUnfairLock<String?>(initialState: nil)

    static func gatherPublicCandidate(_ rtc: OpaquePointer, timeoutMs: Int32 = 2000) async -> String? {
        let ref = RTCRef(rtc: rtc)
        let known = lastGood.withLock { $0 }
        let all = RemoteSettings.stunServers
        let servers = all.filter { $0.host == known } + all.filter { $0.host != known }
        return await withCheckedContinuation { (cont: CheckedContinuation<String?, Never>) in
            DispatchQueue.global(qos: .userInitiated).async {
                let capacity = 64
                var ip = [CChar](repeating: 0, count: capacity)
                var port: UInt16 = 0
                var answered = 0
                let names = servers.map { strdup($0.host) }
                defer { names.forEach { free($0) } }
                let list = zip(names, servers).map { tailrtc_stun_server_t(host: $0, port: $1.port) }
                let rc = tailrtc_gather_srflx_any(ref.rtc, list, list.count, timeoutMs, &ip, capacity, &port, &answered)
                guard rc == 0 else { return cont.resume(returning: nil) }
                lastGood.withLock { $0 = servers[answered].host }
                cont.resume(returning: String(cString: ip) + ":" + String(port))
            }
        }
    }
}
