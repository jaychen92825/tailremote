import AppKit
import ApplicationServices

// Routes for the touch viewer's app manager (see PlatformWindows).
//   GET  /api/windows            running apps with their windows
//   GET  /api/apps               installed apps
//   GET  /api/apps/icon?bundle=  app icon (PNG)
//   POST /api/windows/move       {pid, window, display?, fill?, fontSteps?}
//   POST /api/windows/focus      {pid, window}
//   POST /api/windows/restore    {pid, window} or {display} or {all: true}
//   POST /api/apps/open          {bundleID, display?, fill?}
//   POST /api/windows/follow     {enabled, display?, fill?}  new windows follow to the display
//   POST /api/main-display/auto  {enabled}  make the virtual display main while it is viewed
//   POST /api/windows/autofit    {enabled, display?, fontSteps?, lock?, widenOnly?}  fill the front window on the display
//                                (touch mode); widenOnly: only make what is cut off fit (mouse mode)
//   POST /api/windows/widen      {display?, fontSteps?}  one step more width for the app in front, normal after the last
//   POST /api/host-blank         {enabled}  cover the Mac's own screens while someone is connected
//   POST /api/away               {stayAwake?, lockAfter?, mute?}  awake while plugged in; lock after remote use; silent while used
//   POST /api/host-blank/picture {image: base64 JPEG or PNG, or null}  picture shown on the cover
// display defaults to the virtual display.
extension HostController {
    private func displayTarget(_ raw: String?) throws -> (id: CGDirectDisplayID, key: String) {
        let requested = (raw?.isEmpty == false ? raw : nil) ?? "virtual"
        guard let id = displays.resolve(requested) else {
            throw PlatformError(requested == "virtual" ? "There is no virtual display." : "This display is unavailable.", status: 404)
        }
        return (id, displays.stableID(id))
    }

    private func windowRef(_ body: [String: Any]) throws -> (pid: Int32, window: UInt32) {
        guard let pid = JSONObject.int(body, "pid"), pid > 0,
              let window = JSONObject.int(body, "window"), window > 0, window <= Int(UInt32.max) else {
            throw PlatformError("Supply pid and window.", status: 400)
        }
        return (Int32(pid), UInt32(window))
    }

    private func displayKeysAndIDs() -> [(key: String, id: CGDirectDisplayID)] {
        displays.list().compactMap { row -> (key: String, id: CGDirectDisplayID)? in
            guard let key = row["id"] as? String, let id = displays.resolve(key) else { return nil }
            return (key, id)
        }
    }

    /// Returns nil when the request is not an app-manager route.
    @inline(never)
    func handleWindowsRoute(_ req: HostRequest) async throws -> HostResponse? {
        switch (req.method, req.path) {
        case ("GET", "/api/windows"):
            windows.pruneQuitApps()
            let apps = try await windows.runningApps(displays: displayKeysAndIDs())
            let virtual = displays.resolve("virtual").map { displays.stableID($0) }
            let payload: [String: Any] = [
                "apps": apps,
                "virtualDisplay": virtual as Any,
                "follow": windows.follow?.key as Any,
                "autoMainDisplay": mainDisplay.statusPayload,
                "blankHost": hostBlank.statusPayload,
                "backgroundHold": BackgroundHold.statusPayload,
                "away": awayPayload,
            ]
            return try .json(payload)
        case ("GET", "/api/apps"):
            return try .json(["apps": await windows.installedAppsPayload()])
        case ("GET", "/api/apps/icon"):
            guard let bundle = req.query["bundle"], !bundle.isEmpty, bundle.count <= 255 else {
                throw PlatformError("Supply bundle.", status: 400)
            }
            guard let png = await windows.iconPNG(bundleID: bundle) else {
                throw PlatformError("No icon for that app.", status: 404)
            }
            return HostResponse(status: 200, type: "image/png", body: png, extraHeaders: ["cache-control": "private, max-age=86400"])
        case ("POST", "/api/windows/move"):
            let body = try JSONObject.decode(req.body)
            let ref = try windowRef(body)
            let target = try displayTarget(try JSONObject.optString(body, "display"))
            let fill = try JSONObject.optBool(body, "fill") ?? false
            let fontSteps = try JSONObject.optInt(body, "fontSteps") ?? 0
            let moved = try await windows.move(pid: ref.pid, window: ref.window, to: target.id, displayKey: target.key,
                                               fill: fill, fontSteps: fontSteps)
            return try .json(moved)
        case ("POST", "/api/windows/focus"):
            let ref = try windowRef(try JSONObject.decode(req.body))
            try await windows.focus(pid: ref.pid, window: ref.window)
            return try .json([:] as [String: String])
        case ("POST", "/api/windows/restore"):
            let body = try JSONObject.decode(req.body)
            if try JSONObject.optBool(body, "all") == true {
                let restored = await windows.restoreAll()
                return try .json(["restored": restored])
            }
            if body["pid"] == nil, let display = try JSONObject.optString(body, "display") {
                let key = try displayTarget(display).key
                let restored = await windows.restoreAll(displayKey: key)
                return try .json(["restored": restored])
            }
            let ref = try windowRef(body)
            let restored = await windows.restore(pid: ref.pid, window: ref.window)
            return try .json(["restored": restored ? 1 : 0])
        case ("POST", "/api/windows/follow"):
            let body = try JSONObject.decode(req.body)
            guard let enabled = try JSONObject.optBool(body, "enabled") else {
                throw PlatformError("Supply enabled.", status: 400)
            }
            if enabled {
                let target = try displayTarget(try JSONObject.optString(body, "display"))
                let fill = try JSONObject.optBool(body, "fill") ?? false
                let fontSteps = try JSONObject.optInt(body, "fontSteps") ?? 0
                guard AXIsProcessTrusted() else {
                    throw PlatformError("TailRemote needs Accessibility access to move windows.", status: 403)
                }
                windows.setFollow(.init(displayID: target.id, key: target.key, fill: fill, fontSteps: fontSteps))
            } else {
                windows.setFollow(nil)
            }
            let state: [String: Any] = ["follow": windows.follow?.key as Any]
            return try .json(state)
        case ("POST", "/api/windows/autofit"):
            let body = try JSONObject.decode(req.body)
            guard let enabled = try JSONObject.optBool(body, "enabled") else {
                throw PlatformError("Supply enabled.", status: 400)
            }
            if enabled {
                let target = try displayTarget(try JSONObject.optString(body, "display"))
                guard AXIsProcessTrusted() else {
                    throw PlatformError("TailRemote needs Accessibility access to move windows.", status: 403)
                }
                windows.setAutoFit(displayKey: target.key, fontSteps: try JSONObject.optInt(body, "fontSteps") ?? 0,
                                   lock: try JSONObject.optBool(body, "lock") ?? false,
                                   widenOnly: try JSONObject.optBool(body, "widenOnly") ?? false)
            } else {
                windows.setAutoFit(displayKey: nil)
            }
            return try .json(["autofit": windows.autoFit?.key as Any])
        case ("POST", "/api/windows/widen"):
            let body = try JSONObject.decode(req.body)
            let target = try displayTarget(try JSONObject.optString(body, "display"))
            return try .json(try await windows.widenFront(displayID: target.id, displayKey: target.key,
                                                          fontSteps: try JSONObject.optInt(body, "fontSteps") ?? 0))
        case ("POST", "/api/main-display/auto"):
            let body = try JSONObject.decode(req.body)
            guard let enabled = try JSONObject.optBool(body, "enabled") else {
                throw PlatformError("Supply enabled.", status: 400)
            }
            mainDisplay.setEnabled(enabled)
            refreshMainDisplay()
            return try .json(mainDisplay.statusPayload)
        case ("POST", "/api/host-blank"):
            let body = try JSONObject.decode(req.body)
            guard let enabled = try JSONObject.optBool(body, "enabled") else {
                throw PlatformError("Supply enabled.", status: 400)
            }
            hostBlank.setEnabled(enabled)
            refreshMainDisplay()
            return try .json(hostBlank.statusPayload)
        case ("POST", "/api/away"):
            let body = try JSONObject.decode(req.body)
            let awake = try JSONObject.optBool(body, "stayAwake")
            let lock = try JSONObject.optBool(body, "lockAfter")
            let mute = try JSONObject.optBool(body, "mute")
            guard awake != nil || lock != nil || mute != nil else {
                throw PlatformError("Supply stayAwake, lockAfter or mute.", status: 400)
            }
            setAway(stayAwake: awake, lockAfter: lock, mute: mute)
            return try .json(awayPayload)
        case ("POST", "/api/background-hold"):
            let body = try JSONObject.decode(req.body)
            let enabled = try JSONObject.optBool(body, "enabled")
            let minutes = try JSONObject.optInt(body, "minutes")
            guard enabled != nil || minutes != nil else {
                throw PlatformError("Supply enabled or minutes.", status: 400)
            }
            try BackgroundHold.set(enabled: enabled, minutes: minutes)
            return try .json(BackgroundHold.statusPayload)
        case ("POST", "/api/host-blank/picture"):
            let body = try JSONObject.decode(req.body)
            if let encoded = try JSONObject.optString(body, "image") {
                guard let data = Data(base64Encoded: encoded) else {
                    throw PlatformError("That picture can't be used.", status: 400)
                }
                try hostBlank.setPicture(data)
            } else {
                try hostBlank.setPicture(nil)
            }
            return try .json(hostBlank.statusPayload)
        case ("POST", "/api/apps/quit"):
            // The app manager's × on an app: asks the app to quit the normal
            // way, so an app with unsaved work shows its own dialog.
            let body = try JSONObject.decode(req.body)
            guard let pid = try JSONObject.optInt(body, "pid"), pid > 0 else {
                throw PlatformError("Supply pid.", status: 400)
            }
            guard Int32(pid) != ProcessInfo.processInfo.processIdentifier,
                  let app = NSRunningApplication(processIdentifier: Int32(pid)),
                  app.activationPolicy == .regular else {
                throw PlatformError("That app can't be quit from here.", status: 400)
            }
            return try .json(["requested": app.terminate()])
        case ("POST", "/api/apps/open"):
            let body = try JSONObject.decode(req.body)
            guard let bundleID = try JSONObject.optString(body, "bundleID"), !bundleID.isEmpty, bundleID.count <= 255 else {
                throw PlatformError("Supply bundleID.", status: 400)
            }
            let target = try displayTarget(try JSONObject.optString(body, "display"))
            let fill = try JSONObject.optBool(body, "fill") ?? false
            let fontSteps = try JSONObject.optInt(body, "fontSteps") ?? 0
            let opened = try await windows.open(bundleID: bundleID, to: target.id, displayKey: target.key,
                                                fill: fill, fontSteps: fontSteps)
            return try .json(opened)
        default:
            return nil
        }
    }
}
