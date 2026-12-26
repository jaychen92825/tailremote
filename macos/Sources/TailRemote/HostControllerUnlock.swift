import Foundation

// Routes for passkey unlock (see PlatformUnlock).
//   GET  /api/unlock                    {enabled, locked, devices, available, passwordHere, epoch}
//   POST /api/unlock/register/options   {name}  -> creation options
//   POST /api/unlock/register           {id, clientDataJSON, publicKey, name}
//   POST /api/unlock/options            -> request options
//   POST /api/unlock                    {id, clientDataJSON, authenticatorData, signature}
//   POST /api/unlock/remove             {id}
// Only where the page has an HTTPS name, since passkeys need a domain, not an
// IP or the local loopback address: the Tailscale name, or the remote page a
// paired phone opens (remote access without Tailscale). Each name has its own
// passkeys, so a phone that uses both sets up once on each.
extension HostController {
    private func unlockRelyingParty(_ req: HostRequest) throws -> (rpID: String, origin: String) {
        if req.remotePeer != nil {
            // The tunnel carries no Host header. The page's address is the one
            // this Mac puts in its pairing links, never something the phone says.
            guard let page = RemoteSettings.signalURL.flatMap(RemoteSettings.passkeyParty) else {
                throw PlatformError("Passkey unlock needs a remote page with an HTTPS name.", status: 400)
            }
            return page
        }
        guard !req.local, !req.direct, let host = req.hostHeader, !host.isEmpty else {
            throw PlatformError("Passkey unlock works over the Tailscale address only.", status: 400)
        }
        let name = host.split(separator: ":").first.map(String.init) ?? host
        guard name.contains("."), name.rangeOfCharacter(from: .letters) != nil, !name.contains("[") else {
            throw PlatformError("Passkey unlock needs the Tailscale name, not an IP address.", status: 400)
        }
        return (name.lowercased(), "https://" + host)
    }

    /// Returns nil when the request is not an unlock route.
    @inline(never)
    func handleUnlockRoute(_ req: HostRequest) async throws -> HostResponse? {
        guard req.path == "/api/unlock" || req.path.hasPrefix("/api/unlock/") else { return nil }
        switch (req.method, req.path) {
        case ("GET", "/api/unlock"):
            let rp = try? unlockRelyingParty(req)
            // available: this address can have passkeys at all. passwordHere: the
            // Mac password may be typed on this page; never on the remote page,
            // which a server outside the tailnet hands out.
            var payload = unlock.statusPayload(rpID: rp?.rpID)
            payload["available"] = rp != nil
            payload["passwordHere"] = req.remotePeer == nil
            return try .json(payload)
        case ("POST", "/api/unlock/register/options"):
            let rp = try unlockRelyingParty(req)
            let body = try JSONObject.decode(req.body)
            return try .json(try unlock.registrationOptions(rpID: rp.rpID, deviceName: (try JSONObject.optString(body, "name")) ?? ""))
        case ("POST", "/api/unlock/register"):
            let rp = try unlockRelyingParty(req)
            let body = try JSONObject.decode(req.body)
            if req.remotePeer != nil, body["password"] != nil {
                throw PlatformError("Save the Mac password on the Mac itself, then set up this device.", status: 403)
            }
            return try .json(try unlock.register(body, rpID: rp.rpID, origin: rp.origin,
                                                   pairedPhone: req.remotePeer != nil))
        case ("POST", "/api/unlock/options"):
            let rp = try unlockRelyingParty(req)
            return try .json(try unlock.unlockOptions(rpID: rp.rpID))
        case ("POST", "/api/unlock"):
            let rp = try unlockRelyingParty(req)
            return try .json(try await unlock.unlock(try JSONObject.decode(req.body), rpID: rp.rpID, origin: rp.origin))
        case ("POST", "/api/unlock/remove"):
            let body = try JSONObject.decode(req.body)
            guard let id = try JSONObject.optString(body, "id"), !id.isEmpty else {
                throw PlatformError("Supply id.", status: 400)
            }
            unlock.removeDevice(id: id)
            return try .json(["removed": true])
        default:
            return nil
        }
    }
}
