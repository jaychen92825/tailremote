import AppKit
import IOKit

@MainActor
final class HostController {
    static var localDeviceID: String? { SettingsStore.localDeviceID }
    static let localDeviceType: String = {
        let battery = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("AppleSmartBattery"))
        if battery != IO_OBJECT_NULL {
            IOObjectRelease(battery)
            return "laptop"
        }
        return "desktop"
    }()
    let displays: PlatformDisplays
    let transfer = PlatformTransfer()
    let dropProbe = DropTargetProbe()
    let windows = PlatformWindows()
    let mainDisplay = PlatformMainDisplay()
    let hostBlank = PlatformHostBlank()
    let stayAwake = PlatformStayAwake()
    let lockAfter = PlatformLockAfter()
    let hostMute = PlatformHostMute()
    /// One of the three switches above, or what they depend on, changed.
    var onAwayChanged: (() -> Void)?

    var awayPayload: [String: Any] {
        [
            "stayAwake": stayAwake.enabled, "onPower": stayAwake.onPower,
            "lockAfter": lockAfter.enabled, "canUnlock": canUnlockFromAfar,
            "mute": hostMute.enabled, "canMute": hostMute.canMute,
        ]
    }

    /// Some phone or computer can open the Lock Screen by itself.
    var canUnlockFromAfar: Bool { unlock.passwordSaved && unlock.devices.contains(where: \.isApproved) }

    /// nil leaves a switch as it is.
    func setAway(stayAwake awake: Bool? = nil, lockAfter lock: Bool? = nil, mute: Bool? = nil) {
        if let awake { stayAwake.setEnabled(awake) }
        if let lock { lockAfter.setEnabled(lock) }
        if let mute {
            hostMute.setEnabled(mute)
            refreshMainDisplay()
        }
        onAwayChanged?()
    }
    let unlock = PlatformUnlock()
    var nativeFileDrag = NativeFileDrag()

    let directDenyList: DirectDenyList

    init(displays: PlatformDisplays? = nil, directDenyList: DirectDenyList = .process) {
        self.directDenyList = directDenyList
        self.displays = displays ?? PlatformDisplays()
        windows.currentShift = { [mainDisplay] in mainDisplay.shift }
        hostBlank.excluded = { [weak self] in
            Set(self?.displays.resolve("virtual").map { [$0] } ?? [])
        }
        hostBlank.hideFromCapture = { [weak self] in
            await self?.media.refreshCaptureExclusions() ?? true
        }
        windows.paused = { [weak self] in self?.media.sessionCount == 0 }
        lockAfter.viewers = { [weak self] in self?.media.sessionCount ?? 0 }
        windows.isVirtualDisplay = { [weak self] id in
            self?.displays.resolve("virtual") == id
        }
        windows.resolveDisplay = { [weak self] key in
            self?.displays.resolve(key)
        }
        // Wider modes for windows that will not fit: same shape, same scale.
        windows.resizeDisplay = { [weak self] id, width, height in
            guard let self, self.displays.resolve("virtual") == id else { return false }
            let hiDPI = CGDisplayCopyDisplayMode(id).map { $0.pixelWidth > $0.width } ?? true
            do {
                try await self.displays.match(id, width: width, height: height, hiDPI: hiDPI)
                await self.media.refreshDisplayGeometry(displayID: id)
                return true
            } catch {
                return false
            }
        }
    }

    /// Re-checks whether the virtual display should be the main display
    /// (only when the automatic main display setting is on), and which of the
    /// Mac's screens to cover (only when the blackout setting is on).
    func refreshMainDisplay() {
        let count = media.sessionCount
        let countChanged = count != lastSessionCount
        // A new viewer connecting ends an escape from the Mac's keyboard.
        if count > lastSessionCount { localEscape = false }
        lastSessionCount = count
        if count > 0 {
            cancelBackgroundHold()
            dropRestoreTask?.cancel()
            dropRestoreTask = nil
            lockAfter.viewerIsHere()
        } else if countChanged, !localEscape, BackgroundHold.enabled, let hold = holdTime(after: media.lastClose?.kind) {
            startBackgroundHold(for: hold)
        }
        // Holding for a backgrounded phone: cover, main display and silence stay.
        if backgroundHoldTask != nil { return }
        if localEscape {
            mainDisplay.update(viewedVirtual: nil)
            hostBlank.update(viewers: 0, viewed: [])
            hostMute.update(viewers: 0)
            return
        }
        let viewed = media.viewedDisplayIDs()
        // The Mac follows the device that operates it, not one that watches.
        let operated = media.operatedDisplayIDs()
        let virtual = displays.resolve("virtual").flatMap { operated.contains($0) ? $0 : nil }
        mainDisplay.update(viewedVirtual: virtual)
        hostBlank.update(viewers: count, viewed: viewed)
        hostMute.update(viewers: count)
    }

    private var lastSessionCount = 0

    /// Running while the last viewer's page went to the background and then
    /// went silent (see BackgroundHold): the phone may only be frozen by the
    /// system, so nothing on the Mac changes until it comes back. When the
    /// time runs out the page was most likely killed, and the Mac is given
    /// back as the Disconnect button would.
    private(set) var backgroundHoldTask: Task<Void, Never>?

    /// How long a viewer that is reconnecting is waited for. Setting up a
    /// direct connection again can take longer than the 15 seconds a lost
    /// connection gets.
    static let reconnectHold: Duration = .seconds(60)

    private func holdTime(after kind: MediaEngine.CloseKind?) -> Duration? {
        switch kind {
        case .background: return .seconds(BackgroundHold.minutes * 60)
        case .replaced: return Self.reconnectHold
        case .lost, .finished, nil: return nil
        }
    }

    /// The viewer dropped its connection to make a new one. Its old connection
    /// may have been noticed as closed a moment before it said so; then the
    /// restores that started are called off here.
    func replaceViewer(sessionID: String) {
        guard !media.close(sessionID: sessionID, as: .replaced) else { return }
        guard media.sessionCount == 0, backgroundHoldTask == nil, dropRestoreTask != nil, !localEscape,
              media.lastClose?.sessionID == sessionID, BackgroundHold.enabled else { return }
        dropRestoreTask?.cancel()
        dropRestoreTask = nil
        cancelDisplayRestore()
        mainDisplay.cancelRevert()
        hostBlank.cancelRelease()
        hostMute.cancelRelease()
        startBackgroundHold(for: Self.reconnectHold)
    }

    private func startBackgroundHold(for time: Duration) {
        backgroundHoldTask?.cancel()
        media.holdAwake = true
        backgroundHoldTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: time)
            guard let self, !Task.isCancelled else { return }
            self.backgroundHoldTask = nil
            self.media.holdAwake = false
            guard self.media.sessionCount == 0 else { return }
            _ = await self.giveMacBack()
        }
    }

    private func cancelBackgroundHold() {
        backgroundHoldTask?.cancel()
        backgroundHoldTask = nil
        media.holdAwake = false
    }

    /// Everything back now, after the last viewer is gone: main display and
    /// cover (as the Mac keyboard escape does, until the next viewer
    /// connects), the Mac's own displays' modes and windows moved by the app
    /// manager. Returns how many windows were put back.
    ///
    /// The virtual display keeps the size the phone fitted: only TailRemote
    /// shows it, and keeping it means the same phone connecting again needs
    /// no resize (nothing on it re-laid out) and its picture starts at once.
    /// `mainWasSwitched`: whether the main display was on the virtual display
    /// before this, when a caller already switched it back (the key combo on
    /// the Mac does that first); nil means look now. It takes a few seconds: a
    /// viewer that connects meanwhile keeps what isn't put back yet, unless
    /// `regardless` (the person at the Mac wants it back, or quitting).
    ///
    /// Last of all the Mac locks, when that is switched on: windows can't be
    /// moved behind the Lock Screen.
    func giveMacBack(mainWasSwitched: Bool? = nil, regardless: Bool = false, lockAfter delay: Duration = .zero) async -> Int {
        let restored = await putBack(mainWasSwitched: mainWasSwitched, regardless: regardless)
        if media.sessionCount == 0, !quitting { lockAfter.remoteEnded(after: delay) }
        return restored
    }

    private func putBack(mainWasSwitched: Bool?, regardless: Bool) async -> Int {
        cancelBackgroundHold()
        dropRestoreTask?.cancel()
        dropRestoreTask = nil
        let switched = mainWasSwitched ?? (mainDisplay.switchedTo != nil)
        escapeFromMacKeyboard()
        windows.setFollow(nil)
        windows.setAutoFit(displayKey: nil)
        await waitForCancelledDisplayRestore()
        displays.restorePhysicalModes()
        // The main display just moved back: let macOS finish rearranging the
        // screens (and the windows on them) before putting windows back, or
        // its own moves undo ours.
        if switched { try? await Task.sleep(for: .milliseconds(800)) }
        let nobody = { @MainActor [weak self] in regardless || self?.media.sessionCount == 0 }
        let restored = await windows.restoreAll(while: nobody)
        guard nobody() else { return restored }
        // Windows with no record (opened on the virtual display while it was
        // the main display, for one) would stay on a screen nobody sees.
        var evacuated = await windows.evacuateVirtualDisplays()
        if evacuated > 0 {
            // macOS may still be settling the screens: look once more.
            try? await Task.sleep(for: .milliseconds(600))
            guard nobody() else { return restored + evacuated }
            evacuated += await windows.evacuateVirtualDisplays()
        }
        return restored + evacuated
    }

    /// A connection that went silent without the page saying it went to the
    /// background (network gone, browser crashed, hold turned off): after the
    /// same wait as the main display, the phone is taken as gone and windows
    /// moved onto the virtual display go back too. Before, they stayed there
    /// until the next Disconnect.
    private var dropRestoreTask: Task<Void, Never>?

    func scheduleDropRestore() {
        dropRestoreTask?.cancel()
        let delay = mainDisplay.revertDelay
        dropRestoreTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: delay)
            guard let self, !Task.isCancelled else { return }
            self.dropRestoreTask = nil
            guard self.media.sessionCount == 0, self.backgroundHoldTask == nil else { return }
            // The page was closed: done. A connection that broke may come back.
            let done = self.media.lastClose?.kind == .finished
            _ = await self.giveMacBack(lockAfter: done ? .zero : PlatformLockAfter.lostGrace)
        }
    }
    /// Set by Control-Option-Command-Escape on the Mac: whoever sits at the Mac
    /// gets the screen back (cover off, main display back) at once, until the
    /// next viewer connects, even if a session that went away was never
    /// noticed as closed.
    private(set) var localEscape = false
    func escapeFromMacKeyboard() {
        cancelBackgroundHold()
        localEscape = true
        mainDisplay.revertNow()
        hostBlank.releaseNow()
        hostMute.releaseNow()
    }

    /// Control-Option-Command-Escape on the Mac's own keyboard: the person at
    /// the Mac takes it back. Viewers are told (so they don't reconnect by
    /// themselves) and disconnected, and everything is put back now: cover,
    /// keyboard light, main display, the Mac's display modes and windows
    /// moved by the app manager (see giveMacBack).
    func takeBackFromMacKeyboard() {
        media.broadcast("local-takeover")
        // Noted before the escape switches the main display back, so
        // giveMacBack still waits for macOS to settle the screens before it
        // moves windows (before 2.4.58 it didn't, and macOS's own moves undid
        // the restore).
        let mainWasSwitched = mainDisplay.switchedTo != nil
        escapeFromMacKeyboard()
        Task { @MainActor [weak self] in
            // Give the notice a moment to leave before the sessions close.
            try? await Task.sleep(for: .milliseconds(300))
            guard let self else { return }
            self.media.closeAll()
            _ = await self.giveMacBack(mainWasSwitched: mainWasSwitched, regardless: true)
        }
    }
    /// Files on their way from this Mac to the viewer.
    let sentFiles = PlatformSentFiles()
    /// The name a paired phone has in the Mac's list (set by the app).
    var pairedPhoneName: ((_ phoneID: String) -> String?)?

    lazy var pasteAtAction: @MainActor (_ normX: Double, _ normY: Double, _ displayID: CGDirectDisplayID) async -> Bool = { [weak self] normX, normY, displayID in
        guard let self else { return false }
        return await self.dropProbe.pasteAt(normX: normX, normY: normY, displayID: displayID)
    }
    /// Helps another Mac past its disk password.
    var diskUnlock = DiskUnlock()
    var unlockingDisk = false

    /// The Mac's name, looked up at most once a minute: every status request
    /// asks for it, and `Host.current()` also collects the Mac's addresses.
    var deviceName: String {
        if let known = knownName, known.at.duration(to: .now) < .seconds(60) { return known.name }
        let name = Host.current().localizedName ?? "Mac"
        knownName = (name, .now)
        return name
    }
    private var knownName: (name: String, at: ContinuousClock.Instant)?

    /// Whether a viewer is connected or changed something on this Mac that
    /// isn't back yet.
    var isInUse: Bool {
        media.sessionCount > 0 || backgroundHoldTask != nil || dropRestoreTask != nil
            || mainDisplay.switchedTo != nil || !windows.placements.isEmpty
    }

    /// Serves the login window, where there is nothing to arrange or put back
    /// (see LoginWindowHost).
    var atLoginWindow = false

    /// Set once TailRemote is quitting: a viewer that reconnects by itself
    /// must not switch the displays again while they are put back.
    private(set) var quitting = false

    /// Quitting: everything back where it was, as when the Mac is taken back
    /// from its own keyboard. Without this the windows moved onto the virtual
    /// display stayed wherever macOS put them when that display went away.
    func putBackForQuit() async {
        quitting = true
        lockAfter.forget()
        let mainWasSwitched = mainDisplay.switchedTo != nil
        escapeFromMacKeyboard()
        media.closeAll()
        _ = await giveMacBack(mainWasSwitched: mainWasSwitched, regardless: true)
    }
    var access: TSAccess?
    private(set) var retainsRemoteOrigin = false

    func applyTailnetResult(_ result: Result<TSAccess, Error>, server: HostHTTPServer) async {
        switch result {
        case .success(let access):
            await server.setRemoteURL(access.url)
            retainsRemoteOrigin = true
            self.access = access
            networkError = access.online ? nil : TSAccess.AccessError.reconnecting.errorDescription
        case .failure(let error):
            if TSAccess.preservesRemoteOriginOnError(error) {
                await server.markRemoteUnavailable()
            } else {
                await server.setRemoteURL(nil)
                retainsRemoteOrigin = false
            }
            access = nil
            networkError = error.localizedDescription
        }
    }

    var peersDiscoverer: (@Sendable ([TSAccess.Node], Bool) async throws -> [[String: Any]])?
    var networkError: String?
    var displayError: String?
    var directConfig: DirectNetworkConfig = SettingsStore.loadDirectNetwork()
    private var directListening = false
    var directError: String?
    var onDirectConfigChanged: ((DirectNetworkConfig, @escaping @MainActor (Error?) -> Void) -> Void)?
    var onDirectEnabledChanged: ((Bool) -> Void)?
    private var directUpdating = false
    private var directWaiters: [@MainActor () -> Void] = []
    var restoreTask: Task<Void, Never>?
    private var restoreTaskID: UInt64 = 0
    var displayRestoreDelay: Duration = .seconds(3)
    lazy var media: MediaEngine = {
        let engine = MediaEngine()
        engine.onAllSessionsClosed = { [weak self] in
            // A backgrounded phone that went silent: keep everything as it
            // is until it comes back or the hold runs out.
            guard let self, self.backgroundHoldTask == nil else { return }
            // Following and fitting pause while nobody watches (see
            // PlatformWindows.paused) and end with the restore below, so a
            // short drop doesn't silently turn them off.
            if self.media.lastClose?.kind == .finished {
                self.windows.setFollow(nil)
                self.windows.setAutoFit(displayKey: nil)
            }
            self.scheduleDisplayRestore()
            self.scheduleDropRestore()
        }
        engine.onSessionCountChanged = { [weak self] count in
            if count > 0 { self?.cancelDisplayRestore() }
            self?.transfer.setWatching(count > 0)
            self?.refreshMainDisplay()
        }
        engine.onOperatorChanged = { [weak self] in
            guard let self, self.media.sessionCount > 0 else { return }
            self.refreshMainDisplay()
        }
        engine.phoneName = { [weak self] id in self?.pairedPhoneName?(id) }
        transfer.onClipboardEvent = { [weak engine] frame in
            engine?.tellOperator(frame)
        }
        AppUpdater.shared.onStateChanged = { [weak engine] update in
            if let frame = BinaryControlFrame.encodeHostUpdate(from: update) {
                engine?.broadcastBinary(frame)
            }
        }
        return engine
    }()

    private func cancelDisplayRestore() {
        restoreTask?.cancel()
    }

    func waitForCancelledDisplayRestore() async {
        while let task = restoreTask {
            task.cancel()
            await task.value
        }
    }

    func scheduleDisplayRestore() {
        let previous = restoreTask
        previous?.cancel()
        restoreTaskID &+= 1
        let id = restoreTaskID
        let delay = displayRestoreDelay
        restoreTask = Task { @MainActor [weak self] in
            defer {
                if self?.restoreTaskID == id { self?.restoreTask = nil }
            }
            if let previous { await previous.value }
            try? await Task.sleep(for: delay)
            guard let self, !Task.isCancelled, self.restoreTaskID == id, self.media.sessionCount == 0 else { return }
            // A dropped connection (the phone went to another app, lost its
            // network) puts physical displays back, but keeps the virtual
            // display at the size the phone fitted: only TailRemote shows it,
            // and changing it now meant resizing it twice (back, then to the
            // phone again on return), with every window on it re-laid out.
            // The viewer's Disconnect button restores it too.
            self.displays.restorePhysicalModes()
        }
    }

    @inline(never)
    private func buildNextDirectConfig(enabled: Bool?, port: UInt16?, rotateToken: Bool) throws -> DirectNetworkConfig {
        var next = directConfig
        if let enabled { next.enabled = enabled }
        if let port {
            guard DirectNetworkConfig.isValidPort(port) else {
                throw PlatformError("Direct port must be between 1024 and 65535 (excluding 7443 and 17581).", status: 400)
            }
            next.port = port
        }
        if rotateToken || (next.enabled && !DirectNetworkConfig.isShortToken(next.token)) {
            next.token = DirectNetworkConfig.generateToken()
        }
        return next
    }

    func updateDirect(
        enabled: Bool? = nil,
        port: UInt16? = nil,
        rotateToken: Bool = false,
        completion: @escaping @MainActor (Result<DirectNetworkConfig, Error>) -> Void
    ) {
        if directUpdating {
            directWaiters.append { [weak self] in
                guard let self else {
                    completion(.failure(PlatformError("Host unavailable.", status: 500)))
                    return
                }
                self.runUpdateDirect(enabled: enabled, port: port, rotateToken: rotateToken, completion: completion)
            }
            return
        }
        directUpdating = true
        runUpdateDirect(enabled: enabled, port: port, rotateToken: rotateToken, completion: completion)
    }

    private func finishDirectUpdate() {
        if directWaiters.isEmpty {
            directUpdating = false
        } else {
            let next = directWaiters.removeFirst()
            next()
        }
    }

    private func runUpdateDirect(
        enabled: Bool?,
        port: UInt16?,
        rotateToken: Bool,
        completion: @escaping @MainActor (Result<DirectNetworkConfig, Error>) -> Void
    ) {
        let next: DirectNetworkConfig
        do {
            next = try buildNextDirectConfig(enabled: enabled, port: port, rotateToken: rotateToken)
        } catch {
            directError = error.localizedDescription
            finishDirectUpdate()
            completion(.failure(error))
            return
        }
        let applySave: @MainActor (Error?) -> Void = { [weak self] changeError in
            guard let self else {
                completion(.failure(changeError ?? PlatformError("Host unavailable.", status: 500)))
                return
            }
            if let changeError {
                self.directError = changeError.localizedDescription
                self.finishDirectUpdate()
                completion(.failure(changeError))
                return
            }
            do {
                try SettingsStore.saveDirectNetwork(next)
                if !next.enabled || next.token != self.directConfig.token {
                    self.media.endDirectViewers()
                }
                let wasEnabled = self.directConfig.enabled
                self.directListening = next.enabled
                self.directConfig = next
                self.directError = nil
                if next.enabled != wasEnabled {
                    self.onDirectEnabledChanged?(next.enabled)
                }
                self.finishDirectUpdate()
                completion(.success(next))
            } catch {
                let saveError = error
                let rollbackDone: @MainActor (Error?) -> Void = { [weak self] _ in
                    self?.directError = saveError.localizedDescription
                    self?.finishDirectUpdate()
                    completion(.failure(saveError))
                }
                if let onChanged = self.onDirectConfigChanged {
                    onChanged(self.directConfig, rollbackDone)
                } else {
                    rollbackDone(nil)
                }
            }
        }
        if let onChanged = onDirectConfigChanged {
            onChanged(next, applySave)
        } else {
            applySave(nil)
        }
    }

    func directStatusPayload(includeToken: Bool) -> [String: Any] {
        let ifaces = DirectNetwork.shareInterfaces()
        let addresses = ifaces.map { iface -> [String: Any] in
            var row: [String: Any] = [
                "interface": iface.name,
                "address": iface.address,
                "label": iface.label,
                "url": DirectNetwork.baseURL(ip: iface.address, port: directConfig.port)
            ]
            if includeToken && !directConfig.token.isEmpty {
                row["shareUrl"] = DirectNetwork.shareURL(ip: iface.address, port: directConfig.port, token: directConfig.token)
                row["qrUrl"] = DirectNetwork.qrURL(ip: iface.address, port: directConfig.port, token: directConfig.token)
            }
            return row
        }
        var payload: [String: Any] = [
            "enabled": directConfig.enabled,
            "listening": directListening,
            "port": Int(directConfig.port),
            "addresses": addresses
        ]
        if let directError { payload["error"] = directError }
        if includeToken && !directConfig.token.isEmpty {
            payload["token"] = directConfig.token
            payload["urls"] = ifaces.map { DirectNetwork.shareURL(ip: $0.address, port: directConfig.port, token: directConfig.token) }
        }
        return payload
    }

    func isSameDeviceRequest(_ req: HostRequest) -> Bool {
        if req.local { return true }
        if req.direct { return false }
        return req.clientIP.map { access?.addresses.contains($0) == true } == true
    }

    /// What a device that only watches may still ask for: its own picture, and
    /// what leaves this Mac as it is. Reading is free, but for the clipboard.
    nonisolated static func needsControl(_ method: String, _ path: String) -> Bool {
        if method == "GET" { return path == "/api/clipboard" }
        return !(path.hasPrefix("/api/sessions/") || path.hasPrefix("/api/disk-unlock")
            || ["/api/offer", "/api/wake", "/api/files/offers"].contains(path))
    }

    static let watchingOnly = HostResponse.error("Another device is operating this Mac.", status: 409, code: "watching")

    func mayOperate(clientIP: String?, direct: Bool) -> Bool {
        media.mayOperate(callerIP: Self.normalizeClientIP(clientIP), direct: direct)
    }

    func handle(_ req: HostRequest) async -> HostResponse {
        if req.direct {
            guard let clientIP = Self.normalizeClientIP(req.clientIP), !directDenyList.contains(clientIP) else {
                return .error("Direct access denied.", status: 403)
            }
        }
        if !req.local, Self.needsControl(req.method, req.path), !mayOperate(clientIP: req.clientIP, direct: req.direct) { return Self.watchingOnly }
        do {
            if let syncPayload = try handleSyncRoute(req) {
                return try .json(syncPayload)
            }
            if let windowsResponse = try await handleWindowsRoute(req) {
                return windowsResponse
            }
            if let unlockResponse = try await handleUnlockRoute(req) {
                return unlockResponse
            }
            if let diskResponse = try await handleDiskUnlockRoute(req) {
                return diskResponse
            }
            if let micResponse = try await handleMicRoute(req) {
                return micResponse
            }
            if let filesResponse = try handleFilesRoute(req) {
                return filesResponse
            }
            let response: Any
            switch (req.method, req.path) {
            case ("GET", "/api/status"):
                AppUpdater.shared.checkIfStale()
                let system = await PlatformStatusCache.shared.snapshot()
                let sessions = await media.sessionSummaries(displayKey: displays.stableID)
                response = buildStatusPayload(req, sessions: sessions, system: system)
            case ("GET", "/api/peers"):
                guard !req.direct else { throw PlatformError("Tailnet access required.", status: 403) }
                guard let access, access.online else {
                    response = [[String: Any]]()
                    break
                }
                let forceRefresh = req.query["refresh"] == "1"
                if let peersDiscoverer {
                    response = try await peersDiscoverer(access.peers, forceRefresh)
                } else {
                    response = try await PeerDiscovery.discoverJSONPayload(
                        nodes: access.peers,
                        forceRefresh: forceRefresh
                    )
                }
            case ("POST", "/api/wake"):
                response = try await handleWake(req)
            case ("POST", "/api/update/check"):
                guard req.local else { throw PlatformError("Local access required.", status: 403) }
                let checkError: String? = await withCheckedContinuation { cont in
                    AppUpdater.shared.checkForUpdates(manual: true, showAlerts: false) { cont.resume(returning: $0) }
                }
                var payload: [String: Any] = ["ok": checkError == nil, "update": AppUpdater.shared.remoteStatusPayload()]
                if let checkError { payload["error"] = checkError }
                response = payload
            case ("POST", "/api/direct"):
                let parsed = try parseDirectPost(req)
                _ = try await withCheckedThrowingContinuation { (cont: CheckedContinuation<DirectNetworkConfig, Error>) in
                    updateDirect(enabled: parsed.enabled, port: parsed.port, rotateToken: parsed.rotateToken) { cont.resume(with: $0) }
                }
                response = directStatusPayload(includeToken: true)
            case ("POST", "/api/offer"):
                AppUpdater.shared.checkIfStale()
                response = try await handleOffer(req)
            case ("POST", let p) where p.hasPrefix("/api/sessions/"):
                response = try await handleSessionPost(req)
            case ("GET", let p) where p.hasPrefix("/api/sessions/") && p.hasSuffix("/stats"):
                let path = p.split(separator: "/")
                guard path.count == 4 else {
                    throw PlatformError("Session closed.", status: 404)
                }
                let sessionID = String(path[2])
                try authorizeSessionAccess(req, sessionID: sessionID)
                guard let stats = await media.stats(sessionID: sessionID) else {
                    throw PlatformError("Session closed.", status: 404)
                }
                response = stats
            case ("GET", "/api/drop-target"), ("POST", "/api/drop-target"):
                response = try await handleDropTarget(req)
            case ("POST", "/api/clipboard"):
                response = try await handleClipboardPost(req)
            case ("POST", "/api/displays"):
                response = try await handleDisplaysPost(req)
            case ("DELETE", let p) where p.hasPrefix("/api/displays/"):
                response = try await handleDisplayDelete(req)
            case ("POST", let p) where p.hasPrefix("/api/displays/") && p.hasSuffix("/mode"):
                response = try await handleDisplayModePost(req)
            default:
                throw PlatformError("Unknown endpoint.", status: 404)
            }
            return try .json(response)
        } catch is ReverseControlActive {
            return .error("Another device is already controlling this host.", status: 409, code: "reverse-control")
        } catch is TooManyDevices {
            return .error("\(ControlDesk.maxDevices) devices are connected to this Mac already.", status: 409, code: "too-many-devices")
        } catch let error as PlatformError {
            return .error(error.localizedDescription, status: error.status)
        } catch {
            return .error(error.localizedDescription, status: 500)
        }
    }

    func wakeablePeersPayload(localLANs: [LANInterface], wolCacheURL: URL = SettingsStore.defaultURL) -> [[String: Any]] {
        guard !localLANs.isEmpty else { return [] }
        let cached = WakeOnLAN.loadCachedPeers(from: wolCacheURL)
        guard !cached.isEmpty else { return [] }
        let peersByID = Dictionary(uniqueKeysWithValues: (access?.peers ?? []).map { ($0.ID, $0) })
        return cached.values
            .compactMap { entry -> [String: Any]? in
                let node = peersByID[entry.id]
                guard node?.Online != true else { return nil }
                var matchedTarget: LANInterface?
                var matchedLocal: LANInterface?
                for iface in entry.lan {
                    if let local = WakeOnLAN.findMatchingLAN(interfaces: localLANs, subnet: iface.subnet, ip: iface.ip) {
                        matchedTarget = iface
                        matchedLocal = local
                        break
                    }
                }
                guard let matched = matchedTarget, let local = matchedLocal else { return nil }
                let broadcast = local.broadcast.isEmpty ? matched.broadcast : local.broadcast
                var item: [String: Any] = [
                    "id": entry.id,
                    "name": entry.name,
                    "mac": matched.mac,
                    "broadcast": broadcast,
                    "subnet": matched.subnet
                ]
                if let dt = entry.deviceType, !dt.isEmpty { item["deviceType"] = dt }
                if let rawLastSeen = node?.LastSeen, PeerDiscovery.parseRFC3339(rawLastSeen) != nil {
                    item["lastSeen"] = rawLastSeen
                }
                return item
            }
            .insertionSorted {
                let lhs = ($0["name"] as? String) ?? ""
                let rhs = ($1["name"] as? String) ?? ""
                return lhs.localizedStandardCompare(rhs) == .orderedAscending
            }
    }
}
