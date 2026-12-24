import Foundation

// Routes for the remote microphone (see PlatformRemoteMic, PlatformMicDriver).
//   GET  /api/mic            {bundled, installed, ready, needsUpdate}
//   POST /api/mic/install    shows the Mac's password dialog, then installs
//   POST /api/mic/uninstall  shows the Mac's password dialog, then removes
//   POST /api/mic/auto-default {enabled}  make it the default input while on
extension HostController {
    /// Returns nil when the request is not a microphone route.
    @inline(never)
    func handleMicRoute(_ req: HostRequest) async throws -> HostResponse? {
        guard req.path == "/api/mic" || req.path.hasPrefix("/api/mic/") else { return nil }
        switch (req.method, req.path) {
        case ("GET", "/api/mic"):
            return try .json(micStatusPayload())
        case ("POST", "/api/mic/install"):
            try await PlatformMicDriver.install()
            return try .json(micStatusPayload())
        case ("POST", "/api/mic/auto-default"):
            let body = try JSONObject.decode(req.body)
            PlatformRemoteMic.autoDefault = (body["enabled"] as? Bool) ?? true
            if !PlatformRemoteMic.autoDefault { PlatformRemoteMic.restoreDefaultInput() }
            return try .json(micStatusPayload())
        case ("POST", "/api/mic/uninstall"):
            PlatformRemoteMic.shared.stop()
            try await PlatformMicDriver.uninstall()
            return try .json(micStatusPayload())
        default:
            throw PlatformError("Not found", status: 404)
        }
    }

    private func micStatusPayload() -> [String: Any] {
        [
            "bundled": PlatformMicDriver.bundledURL != nil,
            "installed": PlatformMicDriver.isInstalled,
            "ready": PlatformRemoteMic.deviceReady,
            "needsUpdate": PlatformMicDriver.needsUpdate,
            "autoDefault": PlatformRemoteMic.autoDefault,
        ]
    }
}
