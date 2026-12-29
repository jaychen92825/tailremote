import Foundation

// Routes for helping another Mac past its disk password (see DiskUnlock).
//   GET  /api/disk-unlock         {id, card}  this Mac's own card, null when nobody could help it
//   POST /api/disk-unlock/look    {card, thorough}  -> {state}
//   POST /api/disk-unlock         {card, password}  -> {state}
// The card and the password are used for the one request and forgotten.
//
// Unlike this Mac's own unlock password (HostControllerUnlock), the remote
// page may send this one: nobody can go and save it on a Mac that waits for
// its disk password, and typing it on the page is what the page is for at the
// login window too.
extension HostController {
    /// Returns nil when the request is not one of these routes.
    @inline(never)
    func handleDiskUnlockRoute(_ req: HostRequest) async throws -> HostResponse? {
        switch (req.method, req.path) {
        case ("GET", "/api/disk-unlock"):
            let name = deviceName
            let loginWindow = LoginWindowService.available && LoginWindowService.state == .on && RemoteSettings.enabled
            // The id pairing links and the remote page know this Mac by.
            let id = FileManager.default.fileExists(atPath: RemoteIdentity.fileURL.path) ? try? RemoteIdentity.loadOrCreate().id : nil
            var card: [String: Any]?
            if let own = await DiskUnlock.offMain({ DiskUnlock.ownCard() }) {
                card = ["name": name, "user": own.user, "hosts": own.hosts, "keys": own.keys, "loginWindow": loginWindow]
            }
            return try .json(["id": id ?? NSNull(), "card": card ?? NSNull()] as [String: Any])
        case ("POST", "/api/disk-unlock/look"):
            let body = try JSONObject.decode(req.body)
            let card = try DiskUnlock.card(from: body["card"])
            let thorough = try JSONObject.optBool(body, "thorough") == true
            return try .json(["state": await diskUnlock.look(for: card, thorough: thorough).rawValue])
        case ("POST", "/api/disk-unlock"):
            let body = try JSONObject.decode(req.body)
            let card = try DiskUnlock.card(from: body["card"])
            guard !unlockingDisk else { throw PlatformError("Still busy with the last password.", status: 409) }
            unlockingDisk = true
            defer { unlockingDisk = false }
            let password = try JSONObject.optString(body, "password") ?? ""
            return try .json(["state": try await diskUnlock.unlock(card, password: password).rawValue])
        default:
            return nil
        }
    }
}
