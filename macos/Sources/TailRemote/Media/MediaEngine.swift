import AppKit
import CoreGraphics
import Foundation

struct MediaTransportOfferOptions {
    var sdp: String
    var fps: Int
    var dataSaver: Bool = false
    var maxBitrateMbps: Int? = nil
    var codec: String? = nil
    var preferredCodec: String? = nil
    var hdr: Bool = false
    var hevcLevel: Int? = nil
    var audio: Bool = false
    var hostIPs: [String]
    var direct: Bool = false
    /// Remote (native P2P) viewer: add a STUN public candidate to the answer.
    var publicCandidate: Bool = false
    var allowLAN: Bool = false
    var fixedBenchmarkBitrateBps: Int? = nil
}

struct MediaTransportAnswerResult {
    let sdp: String
    let captureLimits: CaptureLimits
}

struct MediaTransportSessionSnapshot {
    let connectionState: String
    let iceState: String
    let encoder: String?
    let width: Int?
    let height: Int?
    let framesEncoded: Int?
    let fps: Double?
    var dataSaver: Bool?
    var encoderFallbackReason: String?
    var qualityFields: [String: Any] = [:]
}

@MainActor
final class MediaEngine {
    private let backend: TailRTCBackend
    private var sessions: [String: ActiveSession] = [:]
    private var activity: NSObjectProtocol?
    private nonisolated(unsafe) var screenWakeObserver: NSObjectProtocol?
    private nonisolated(unsafe) var displayReconfigRegistered = false
    private var captureRestartTask: Task<Void, Never>?
    var onAllSessionsClosed: (() -> Void)?
    var onSessionCountChanged: ((Int) -> Void)?
    /// Another device operates the Mac now, or none.
    var onOperatorChanged: (() -> Void)?
    /// The name a paired phone has in the Mac's list; its id in small letters.
    var phoneName: ((_ phoneID: String) -> String?)?
    let desk = ControlDesk()
    private var lastOperator: String?

    deinit {
        if let observer = screenWakeObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(observer)
            screenWakeObserver = nil
        }
        if displayReconfigRegistered {
            CGDisplayRemoveReconfigurationCallback(
                Self.displayReconfigurationCallback,
                Unmanaged.passUnretained(self).toOpaque()
            )
            displayReconfigRegistered = false
        }
    }

    private func startDisplayObservers() {
        if screenWakeObserver == nil {
            screenWakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
                forName: NSWorkspace.screensDidWakeNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                Task { @MainActor [weak self] in
                    self?.scheduleCaptureRestart()
                }
            }
        }
        if !displayReconfigRegistered {
            let status = CGDisplayRegisterReconfigurationCallback(
                Self.displayReconfigurationCallback,
                Unmanaged.passUnretained(self).toOpaque()
            )
            if status == .success {
                displayReconfigRegistered = true
            }
        }
    }

    private func stopDisplayObservers() {
        captureRestartTask?.cancel()
        captureRestartTask = nil
        if let observer = screenWakeObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(observer)
            screenWakeObserver = nil
        }
        if displayReconfigRegistered {
            CGDisplayRemoveReconfigurationCallback(
                Self.displayReconfigurationCallback,
                Unmanaged.passUnretained(self).toOpaque()
            )
            displayReconfigRegistered = false
        }
    }

    private nonisolated static let displayReconfigurationCallback: CGDisplayReconfigurationCallBack = { _, flags, userInfo in
        guard let userInfo, !flags.contains(.beginConfigurationFlag) else { return }
        let relevant: CGDisplayChangeSummaryFlags = [
            .addFlag, .removeFlag, .enabledFlag, .disabledFlag, .mirrorFlag, .unMirrorFlag
        ]
        guard !flags.intersection(relevant).isEmpty else { return }
        let engine = Unmanaged<MediaEngine>.fromOpaque(userInfo).takeUnretainedValue()
        Task { @MainActor [weak engine] in
            engine?.scheduleCaptureRestart()
        }
    }

    private func scheduleCaptureRestart() {
        guard !sessions.isEmpty else { return }
        captureRestartTask?.cancel()
        captureRestartTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(300))
            guard let self, !Task.isCancelled, !self.sessions.isEmpty else { return }
            await self.restartActiveCaptures()
        }
    }

    private func restartActiveCaptures() async {
        let activeSessions = Array(sessions)
        for (id, session) in activeSessions {
            guard !Task.isCancelled, sessions[id] === session else { continue }
            await session.restartCapture()
        }
    }

    /// Keeps the Mac awake with no viewer connected, while it is being held
    /// for a phone that is expected back (see HostController's hold). A Mac
    /// that fell asleep, or locked with its display, would not be as it was.
    var holdAwake = false {
        didSet { if holdAwake != oldValue { updatePower() } }
    }

    private func updatePower() {
        let active = !sessions.isEmpty || holdAwake
        PlatformPower.setSessionActive(active)
        if active {
            if activity == nil {
                activity = ProcessInfo.processInfo.beginActivity(
                    options: [.userInitiated, .latencyCritical],
                    reason: "Active TailRemote remote desktop session"
                )
            }
        } else if let token = activity {
            ProcessInfo.processInfo.endActivity(token)
            activity = nil
        }
    }

    private func updateActivity() {
        if sessions.isEmpty {
            stopDisplayObservers()
            // The host decides here whether to hold for the viewer, before the
            // power assertions are let go.
            onSessionCountChanged?(sessions.count)
            updatePower()
        } else {
            updatePower()
            onSessionCountChanged?(sessions.count)
            startDisplayObservers()
        }
    }

    init(backend: TailRTCBackend = TailRTCBackend(useSystemAudioCapture: true)) {
        self.backend = backend
        desk.isIdle = { [weak self] key in
            self?.sessions.values.contains { $0.deviceKey == key && !$0.asleep && !$0.inBackground } != true
        }
        desk.onReply = { [weak self] key, reply in
            for session in self?.sessions.values.filter({ $0.deviceKey == key }) ?? [] {
                session.sendMessage("control:" + reply.rawValue)
            }
        }
        desk.onChange = { [weak self] in self?.controlChanged() }
    }

    // MARK: Who operates the Mac (see ControlDesk)

    /// What is the same device: this browser on this phone or computer. With
    /// where it connects from, so that knowing another's client id is no use.
    private static func deviceKey(viewer: TSAccess.Node?, owner: String?, clientID: String?) -> String {
        (viewer?.ID ?? owner ?? "") + "|" + (clientID ?? "")
    }

    private func controlChanged() {
        for session in sessions.values {
            // One that isn't at the desk yet still negotiates.
            guard desk.devices[session.deviceKey] != nil else { continue }
            session.setWatching(desk.operating != session.deviceKey)
            tellControl(session)
        }
        guard desk.operating != lastOperator else { return }
        lastOperator = desk.operating
        PlatformRemoteMic.shared.stop()
        onOperatorChanged?()
    }

    /// `control:{…}`: whether this device operates the Mac, who does otherwise,
    /// who else is here, and who is asking.
    private func tellControl(_ session: ActiveSession) {
        let key = session.deviceKey
        let operates = desk.operating == key
        var state: [String: Any] = ["operates": operates]
        if operates {
            state["others"] = desk.devices.filter { $0.key != key }.map { ["id": $0.value.id, "name": $0.value.name ?? ""] }
        } else if let name = desk.operating.map({ desk.devices[$0]?.name ?? "" }) {
            state["by"] = name
        }
        if let asking = desk.asking, operates || asking.key == key {
            let left = (asking.until - .now).components
            state["asking"] = ["name": desk.devices[asking.key]?.name ?? "",
                               "ms": max(0, Int(left.seconds) * 1000 + Int(left.attoseconds / 1_000_000_000_000_000))] as [String: Any]
        }
        guard let data = try? JSONSerialization.data(withJSONObject: state), let text = String(data: data, encoding: .utf8) else { return }
        session.sendMessage("control:" + text)
    }

    private func controlMessage(_ word: String, from session: ActiveSession) {
        let key = session.deviceKey
        switch word {
        case "hello": if desk.devices[key] != nil { tellControl(session) }
        case "ask": desk.ask(key)
        case "cancel": desk.withdraw(key)
        case "yes": desk.answer(key, handOver: true)
        case "no": desk.answer(key, handOver: false)
        default: if word.hasPrefix("give:") { desk.give(key, to: String(word.dropFirst(5))) }
        }
    }

    /// Whether a request from this address may change something on the Mac: not
    /// while another device operates it.
    func mayOperate(callerIP: String?, direct: Bool) -> Bool {
        let keys = sessions.values.filter { $0.direct == direct && $0.isReached(from: callerIP) }.map(\.deviceKey)
        return desk.mayOperate(address: callerIP, keys: Set(keys))
    }

    private func makeRoom(for key: String) throws {
        guard desk.isFull(for: key) else { return }
        guard let spare = desk.spare else { throw TooManyDevices() }
        for (id, session) in Array(sessions) where session.deviceKey == spare {
            session.sendMessage("control:full")
            close(sessionID: id, as: .finished)
        }
    }

    /// Several devices may be connected, each with more than one session.
    var deviceCount: Int { max(desk.devices.count, sessions.isEmpty ? 0 : 1) }
    /// The device that operates the Mac, when others watch.
    var operatorName: String? { desk.devices.count > 1 ? desk.operating.flatMap { desk.devices[$0]?.name } : nil }

    /// Displays the operating device looks at; without one, what anybody does.
    func operatedDisplayIDs() -> Set<CGDirectDisplayID> {
        let own = sessions.values.filter { $0.deviceKey == desk.operating }
        return Set((own.isEmpty ? Array(sessions.values) : own).map(\.displayID))
    }

    var supportedCodecs: [String] { backend.supportedCodecs }
    func capture(sessionID: String) -> MediaCapture? { sessions[sessionID]?.capture }
    var sessionCount: Int { sessions.count }
    var lastSessionError: String?

    func sessionSummaries(displayKey: (CGDirectDisplayID) -> String) async -> [[String: Any]] {
        var summaries: [[String: Any]] = []
        for (id, session) in Array(sessions).insertionSorted(by: { $0.key < $1.key }) {
            let snap = await session.transport.snapshot()
            guard sessions[id] === session else { continue }
            var summary: [String: Any] = [
                "id": id,
                "direct": session.direct,
                "connectionState": snap.connectionState,
                "iceState": snap.iceState
            ]
            summary.merge(snap.qualityFields) { _, new in new }
            summary["displayId"] = displayKey(session.displayID)
            if session.capture.nativePixelSize.width > 0 {
                summary["sourceWidth"] = session.capture.nativePixelSize.width
                summary["sourceHeight"] = session.capture.nativePixelSize.height
            }
            if let saver = snap.dataSaver { summary["dataSaver"] = saver }
            if let reason = snap.encoderFallbackReason { summary["encoderFallbackReason"] = reason }
            if let encoder = snap.encoder { summary["encoder"] = encoder }
            if let width = snap.width { summary["width"] = width }
            if let height = snap.height { summary["height"] = height }
            if let framesEncoded = snap.framesEncoded { summary["framesEncoded"] = framesEncoded }
            if desk.devices.count > 1 { summary["watching"] = desk.operating != session.deviceKey }
            if session.asleep { summary["asleep"] = true } else if let fps = snap.fps { summary["fps"] = fps }
            if !session.direct, let viewerID = session.viewer?.ID,
               let path = TSAccess.connectionPath(for: viewerID, fallback: session.viewer?.networkPath) {
                summary["networkPath"] = path
            }
            summaries.append(summary)
        }
        return summaries
    }

    func isControlled(by nodeID: String) -> Bool {
        sessions.values.contains { $0.viewer?.ID == nodeID }
    }

    func hasViewer(address: String?) -> Bool {
        guard let address else { return false }
        return sessions.values.contains { $0.viewer?.TailscaleIPs?.contains(address) == true }
    }

    func revoke(_ id: String) {
        for (sessionID, session) in sessions where session.authorization?.credentialID == id {
            close(sessionID: sessionID)
        }
    }

    /// Viewers on the Mac's direct address (not paired phones on remote
    /// access, whose sessions are marked direct too).
    func endDirectViewers(from ip: String? = nil) {
        for (id, session) in sessions where session.direct && session.ownerClientIP?.hasPrefix(Self.remoteOwner) != true
            && (ip == nil || session.ownerClientIP == ip) {
            close(sessionID: id)
        }
    }

    /// The client id of a paired phone on remote access is this and its id.
    nonisolated static let remoteOwner = "p2p:"

    /// Ends the sessions of a paired phone (all of them without an id): it was
    /// removed, or remote access was turned off. Not left to its page.
    func endRemoteViewers(phoneID: String? = nil) {
        for (id, session) in sessions {
            // The owner is kept in small letters, like an address.
            guard let owner = session.ownerClientIP, owner.hasPrefix(Self.remoteOwner),
                  phoneID == nil || owner == (Self.remoteOwner + phoneID!).lowercased() else { continue }
            close(sessionID: id, as: .finished)
        }
    }

    func endViewers(address: String?) {
        guard let address else { return }
        for (id, session) in sessions where session.viewer?.TailscaleIPs?.contains(address) == true {
            session.notifyDirectionChange()
            close(sessionID: id)
        }
    }

    enum SessionAccess {
        case notFound
        case allowed
        case forbidden
    }

    func sessionAccess(sessionID: String, callerIP: String?, direct: Bool, authorization: DirectAuthorization?) -> SessionAccess {
        guard let session = sessions[sessionID] else { return .notFound }
        guard session.direct == direct else { return .forbidden }
        // A paired phone on remote access has no Direct Network permission:
        // its tunnel says which phone it is.
        if direct, session.ownerClientIP?.hasPrefix(Self.remoteOwner) != true {
            guard let authorization, authorization.active, session.authorization?.id == authorization.id else { return .forbidden }
            return .allowed
        }
        return session.isReached(from: callerIP) ? .allowed : .forbidden
    }

    func answer(sdp: String, displayID: CGDirectDisplayID, fps: Int, dataSaver: Bool = false,
                maxBitrateMbps: Int? = nil, showCursor: Bool = false, codec: String?,
                preferredCodec: String? = nil, hdr: Bool = false, hevcLevel: Int? = nil, maxCaptureSize: (width: Int, height: Int)? = nil, audio: Bool, hostIPs: [String], viewer: TSAccess.Node?, direct: Bool = false, publicCandidate: Bool = false, ownerClientIP: String? = nil,
                authorization: DirectAuthorization? = nil, allowLAN: Bool = false, switchDirection: Bool, clientID: String? = nil, trace: Bool = false) async throws -> (sessionID: String, sdp: String) {
        let id = UUID().uuidString
        let deviceKey = Self.deviceKey(viewer: viewer, owner: ownerClientIP, clientID: clientID)
        guard !desk.isFull(for: deviceKey) || desk.spare != nil else { throw TooManyDevices() }
        let transport = try backend.makeSession()
        // One whose connection broke without the Mac being told yet makes way
        // for the one its viewer makes now.
        if let old = authorization?.boundSession, let stale = sessions[old], stale.transport.silentSeconds > 3 {
            close(sessionID: old, as: .replaced)
        }
        try authorization?.bind(id)
        let capture = MediaCapture(transport: transport)
        #if !TAILREMOTE_RELEASE_APP
        if trace, FrameTrace.directory != nil {
            capture.trace = FrameTrace(file: id + ".capture.csv", columns: "ptsMs,callbackMs,returnedMs,status,displayMs")
        }
        #endif
        let session = ActiveSession(
            transport: transport,
            capture: capture,
            displayID: displayID,
            viewer: viewer,
            direct: direct,
            ownerClientIP: ownerClientIP, authorization: authorization,
            deviceKey: deviceKey
        )
        session.didFinish = { [weak self] in Task { @MainActor in self?.close(sessionID: id) } }
        session.didCaptureStop = { [weak self] in self?.scheduleCaptureRestart() }
        session.didStart = { [weak self] in self?.lastSessionError = nil }
        session.didFail = { [weak self] error in self?.lastSessionError = error.localizedDescription }
        session.onControl = { [weak self, weak session] word in
            if let self, let session { self.controlMessage(word, from: session) }
        }
        session.wireCallbacks()

        sessions[id] = session
        updateActivity()
        do {
            // The opposite host can see this reservation before either side starts capture.
            if let viewer {
                try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                    PeerDiscovery.checkControlDirection(viewer, switchDirection: switchDirection) { err in
                        if let err { cont.resume(throwing: err) } else { cont.resume() }
                    }
                }
            }
            guard sessions[id] != nil else { throw MediaError("Session closed.") }

            #if !TAILREMOTE_RELEASE_APP
            let fixedRateBps: Int? = capture.trace != nil &&
                ProcessInfo.processInfo.environment["TAILREMOTE_BENCHMARK_RATE"] == "fixed-6m" ? 6_000_000 : nil
            #else
            let fixedRateBps: Int? = nil
            #endif
            let options = MediaTransportOfferOptions(
                sdp: sdp,
                fps: fps,
                dataSaver: dataSaver,
                maxBitrateMbps: maxBitrateMbps,
                codec: codec,
                preferredCodec: preferredCodec,
                hdr: hdr && MediaColor.supportsHDR(displayID),
                hevcLevel: hevcLevel,
                audio: audio,
                hostIPs: hostIPs,
                direct: direct,
                publicCandidate: publicCandidate,
                allowLAN: allowLAN,
                fixedBenchmarkBitrateBps: fixedRateBps
            )
            let result = try await transport.negotiateOffer(options) { limits in
                session.startPreparing(displayID: displayID, fps: fps, limits: limits, maxSize: maxCaptureSize, showCursor: showCursor)
            }
            guard sessions[id] != nil else { throw MediaError("Session closed.") }
            try makeRoom(for: deviceKey)
            let addresses = session.addresses
            let phone = ownerClientIP.flatMap { $0.hasPrefix(Self.remoteOwner) ? String($0.dropFirst(Self.remoteOwner.count)) : nil }
            desk.arrive(deviceKey, name: phone.flatMap { phoneName?($0) } ?? viewer?.HostName, addresses: addresses)
            return (id, result.sdp)
        } catch {
            close(sessionID: id)
            throw error
        }
    }

    func updateStream(sessionID: String, dataSaver: Bool? = nil, maxBitrateMbps: Int?, updateBitrate: Bool, fps: Int?, showCursor: Bool? = nil,
                      updateMaxSize: Bool = false, maxSize: (width: Int, height: Int)? = nil) async throws -> Bool {
        guard let session = sessions[sessionID] else { return false }
        if fps != nil || showCursor != nil || updateMaxSize {
            return try await session.serializedSwitch { [weak self] in
                guard let self, self.sessions[sessionID] === session else { return false }
                guard session.transport.updateStream(dataSaver: dataSaver, maxBitrateMbps: maxBitrateMbps, updateBitrate: updateBitrate, fps: fps) else {
                    return false
                }
                try await session.waitUntilPrepared()
                guard self.sessions[sessionID] === session else { return false }
                try await session.capture.update(fps: fps, showCursor: session.watching ? true : showCursor, updateMaxSize: updateMaxSize, maxSize: maxSize)
                return true
            }
        }
        return session.transport.updateStream(dataSaver: dataSaver, maxBitrateMbps: maxBitrateMbps, updateBitrate: updateBitrate, fps: fps)
    }

    func switchDisplay(sessionID: String, displayID: CGDirectDisplayID, dataSaver: Bool? = nil,
                       maxBitrateMbps: Int?, updateBitrate: Bool,
                       fps: Int?, showCursor: Bool? = nil) async throws -> Bool {
        guard let session = sessions[sessionID] else { return false }
        return try await session.serializedSwitch { [weak self] in
            guard let self, self.sessions[sessionID] === session else { return false }
            let showCursor = session.watching ? true : showCursor
            try await session.waitUntilPrepared()
            guard self.sessions[sessionID] === session else { return false }
            if session.asleep {
                try await session.setDisplayAsleep(displayID, fps: fps, showCursor: showCursor)
            } else if session.capture.stream == nil {
                try await session.startMissingStream(displayID: displayID, fps: fps, showCursor: showCursor)
            } else {
                try await session.capture.switchDisplay(to: displayID, fps: fps, showCursor: showCursor)
            }
            guard self.sessions[sessionID] === session else { return false }
            guard session.transport.updateStream(dataSaver: dataSaver, maxBitrateMbps: maxBitrateMbps, updateBitrate: updateBitrate, fps: fps) else {
                return false
            }
            session.setDisplay(displayID)
            return true
        }
    }

    /// Re-applies every stream's filter after CaptureExclusions changed.
    /// Returns false when a running stream could not be updated.
    func refreshCaptureExclusions() async -> Bool {
        var ok = true
        for (id, session) in Array(sessions) {
            do {
                try await session.serializedSwitch { [weak self] in
                    guard let self, self.sessions[id] === session else { return }
                    try await session.waitUntilPrepared()
                    guard self.sessions[id] === session else { return }
                    try await session.capture.refreshExclusions()
                }
            } catch {
                ok = false
            }
        }
        return ok
    }

    func modeNeedsReconnect(sessionID: String, displayID: CGDirectDisplayID, width: Int, height: Int) -> Bool {
        guard let session = sessions[sessionID], session.displayID == displayID else { return false }
        return session.capture.exceedsCodecLevel(width: width, height: height)
    }

    func refreshDisplayGeometry(displayID: CGDirectDisplayID) async {
        for (id, session) in Array(sessions) where session.displayID == displayID {
            _ = try? await session.serializedSwitch { [weak self] in
                guard let self, self.sessions[id] === session else { return }
                try await session.waitUntilPrepared()
                guard self.sessions[id] === session else { return }
                try await session.capture.refreshGeometry()
            }
        }
    }

    func broadcast(_ text: String) {
        for session in sessions.values {
            session.sendMessage(text)
        }
    }

    /// The viewer that is connected (the one that operates the Mac, of
    /// several): the addresses its requests come from, and what is known of its
    /// name. A phone's id is in small letters here.
    var currentViewer: (addresses: Set<String>, phoneID: String?, name: String?)? {
        let known = sessions.values.filter { $0.ownerClientIP != nil }
        guard let session = known.first(where: { $0.deviceKey == desk.operating }) ?? known.first,
              let owner = session.ownerClientIP else { return nil }
        let phone = owner.hasPrefix(Self.remoteOwner) ? String(owner.dropFirst(Self.remoteOwner.count)) : nil
        return (session.addresses, phone, session.viewer?.HostName)
    }

    /// Sends a word to the viewer with one of these addresses.
    func tell(_ addresses: Set<String>, _ text: String) {
        for session in sessions.values where session.ownerClientIP.map(addresses.contains) == true {
            session.sendMessage(text)
        }
    }

    /// Ends every viewer's session (the person at the Mac took it back).
    func closeAll() {
        for id in Array(sessions.keys) { close(sessionID: id, as: .finished) }
    }

    func broadcastBinary(_ data: Data) {
        for session in sessions.values {
            session.sendBinary(data)
        }
    }

    /// To the device that operates the Mac only: what is copied here, say.
    func tellOperator(_ data: Data) {
        for session in sessions.values where session.deviceKey == desk.operating {
            session.sendBinary(data)
        }
    }

    func enableAudio(sessionID: String, sdp: String) async throws -> String? {
        guard let session = sessions[sessionID] else { return nil }
        guard let answer = try await session.transport.renegotiateAudio(offerSDP: sdp) else { return nil }
        guard sessions[sessionID] != nil else { return nil }
        return answer
    }

    func stats(sessionID: String) async -> [String: Any]? {
        guard let session = sessions[sessionID] else { return nil }
        // The counters cost nothing to read, and without them a report from a
        // slow connection says nothing about what the Mac did.
        var result = await session.transport.stats(includeExtended: true)
        guard sessions[sessionID] === session else { return nil }
        if !session.direct, let viewerID = session.viewer?.ID,
           let path = TSAccess.connectionPath(for: viewerID, fallback: session.viewer?.networkPath) {
            result["networkPath"] = path
        }
        #if !TAILREMOTE_RELEASE_APP
        if session.capture.trace != nil {
            result["hostMonoMs"] = FrameTrace.nowMs
            result["hostWallMs"] = Date().timeIntervalSince1970 * 1000
        }
        #endif
        return result
    }

    /// Displays that at least one session is streaming.
    func viewedDisplayIDs() -> Set<CGDirectDisplayID> {
        Set(sessions.values.map(\.displayID))
    }

    /// How a session ended, which decides how long the Mac stays as it is.
    enum CloseKind: Equatable {
        /// The connection went silent, or broke.
        case lost
        /// It went silent while the page was in the background, or had only
        /// just come back: the phone may only be frozen or still reconnecting.
        case background
        /// The viewer dropped it to make a new one (a reconnect): it is
        /// expected back within moments.
        case replaced
        /// The viewer or the Mac ended it on purpose (page closed, Disconnect,
        /// the Mac keyboard).
        case finished
    }

    /// The last session to go when no other was left, and how it ended.
    private(set) var lastClose: (sessionID: String, kind: CloseKind)?

    /// Closes a session. `kind` is what the caller knows; a session that was
    /// merely lost counts as backgrounded when its page had said so.
    /// Returns whether the session was still there.
    @discardableResult
    func close(sessionID: String, as kind: CloseKind = .lost) -> Bool {
        let removed = sessions.removeValue(forKey: sessionID)
        if let removed {
            let why = switch kind {
            case .lost, .background: removed.transport.ending ?? "ended by this Mac"
            case .replaced: "the viewer makes a new connection"
            case .finished: "ended on purpose"
            }
            remoteLog.notice("picture session: ended after \(Int(Date().timeIntervalSince(removed.startedAt)), privacy: .public) s, round trip \(Int(removed.transport.lastRttMs), privacy: .public) ms: \(why, privacy: .public)")
            // A connection that broke, or makes way for a new one, comes back on
            // the same permission; one that ended on purpose used it up.
            removed.authorization?.end(sessionID, grace: kind == .finished ? .zero : DirectAuthorization.reconnectGrace)
        }
        removed?.shutdown()
        let lastOne = removed != nil && sessions.isEmpty
        let backgrounded = kind == .lost && (removed?.recentlyBackgrounded ?? false)
        if lastOne { lastClose = (sessionID, backgrounded ? .background : kind) }
        updateActivity()
        if let key = removed?.deviceKey, !sessions.values.contains(where: { $0.deviceKey == key }) {
            desk.leave(key, kind == .finished ? .finished : backgrounded ? .background : .lost)
        }
        if lastOne { onAllSessionsClosed?() }
        return removed != nil
    }
}

/// As many devices are connected as may be at a time.
struct TooManyDevices: Error {}

@MainActor
private final class ActiveSession {
    private static let pictureReady = "video-ready".data(using: .utf8)!
    private static let requestKeyframe = "request-keyframe".data(using: .utf8)!
    private static let viewerPaused = "viewer-paused".data(using: .utf8)!
    private static let viewerResumed = "viewer-resumed".data(using: .utf8)!
    private static let videoSleep = "video-sleep".data(using: .utf8)!
    private static let videoWake = "video-wake".data(using: .utf8)!
    private static let control = "control-".data(using: .utf8)!

    let startedAt = Date()
    let transport: TailRTCSession
    let capture: MediaCapture
    private(set) var displayID: CGDirectDisplayID
    let viewer: TSAccess.Node?
    let direct: Bool
    let ownerClientIP: String?
    let authorization: DirectAuthorization?
    let deviceKey: String
    private let controls: PlatformInputSession

    var didFinish: (() -> Void)?
    var didCaptureStop: (() -> Void)?
    var didStart: (() -> Void)?
    var didFail: ((Error) -> Void)?
    var onControl: ((String) -> Void)?
    private(set) var watching = false

    private var connected = false
    /// The viewer's page said it went to the background (and not back yet).
    private var backgrounded = false
    var inBackground: Bool { backgrounded }
    /// When the page last said it was back.
    private var resumedAt: ContinuousClock.Instant?
    /// A phone that comes back often finds its connection dead only after it
    /// said it was back (the direct link, or the page itself, is then set up
    /// again, which takes a while): a session lost this soon after coming back
    /// is still a phone returning, not one that left.
    static let resumeGrace: Duration = .seconds(30)
    var recentlyBackgrounded: Bool {
        if backgrounded { return true }
        guard let resumedAt else { return false }
        return ContinuousClock.now - resumedAt < Self.resumeGrace
    }
    private var captureStarted = false
    /// Nobody looks at the picture (see pictureSleep): nothing is captured or
    /// encoded, while the connection, sound, microphone and input stay.
    private(set) var asleep = false
    private var sleepTask: Task<Void, Never>?
    private var closed = false
    private var prepareTask: Task<Void, Error>?
    private var lastSwitchTask: Task<Void, Never>?
    private var cursorTask: Task<Void, Never>?
    private var lastCursorShape: String?

    init(transport: TailRTCSession, capture: MediaCapture, displayID: CGDirectDisplayID, viewer: TSAccess.Node?, direct: Bool, ownerClientIP: String? = nil, authorization: DirectAuthorization?, deviceKey: String) {
        self.transport = transport
        self.capture = capture
        self.displayID = displayID
        self.viewer = viewer
        self.direct = direct
        self.ownerClientIP = ownerClientIP
        self.authorization = authorization
        self.deviceKey = deviceKey
        self.controls = PlatformInputSession(display: displayID)
    }

    /// Whether requests from this address are its viewer's.
    func isReached(from callerIP: String?) -> Bool {
        guard let callerIP else { return false }
        return ownerClientIP == callerIP || viewer?.TailscaleIPs?.contains { $0.lowercased() == callerIP } == true
    }

    /// The addresses its requests come from.
    var addresses: Set<String> {
        Set([ownerClientIP].compactMap { $0 } + (viewer?.TailscaleIPs ?? []).map { $0.lowercased() })
    }

    func setWatching(_ watching: Bool) {
        guard watching != self.watching else { return }
        self.watching = watching
        controls.setWatching(watching)
        // A viewer draws its own pointer where it is; the other device's can
        // only be seen in the picture.
        Task { @MainActor in
            _ = try? await serializedSwitch { [weak self] in
                guard let self, !self.closed, self.prepareTask != nil else { return }
                try await self.waitUntilPrepared()
                guard !self.closed, self.watching == watching else { return }
                try await self.capture.update(showCursor: watching)
            }
        }
    }

    func setDisplay(_ newDisplayID: CGDirectDisplayID) {
        displayID = newDisplayID
        controls.setDisplay(newDisplayID)
    }

    func serializedSwitch<T>(_ body: @escaping @MainActor () async throws -> T) async throws -> T {
        let previous = lastSwitchTask
        let task = Task<T, Error> { @MainActor in
            _ = await previous?.value
            return try await body()
        }
        lastSwitchTask = Task { @MainActor in
            _ = try? await task.value
        }
        return try await task.value
    }

    func startPreparing(displayID: CGDirectDisplayID, fps: Int, limits: CaptureLimits, maxSize: (width: Int, height: Int)? = nil, showCursor: Bool) {
        prepareTask = Task { @MainActor [weak self] in
            guard let self, !self.closed else { throw MediaError("Session closed.") }
            do {
                try await self.capture.prepare(displayID: displayID, fps: fps, limits: limits, maxSize: maxSize, showCursor: showCursor)
                guard !self.closed, let stream = self.capture.stream else {
                    if let orphan = self.capture.detachStream() {
                        self.capture.removeOutput(from: orphan)
                    }
                    throw MediaError("Session closed.")
                }
                try await stream.startCapture()
                if self.closed {
                    try? await stream.stopCapture()
                    let detached = self.capture.detachStream() ?? stream
                    self.capture.removeOutput(from: detached)
                    throw MediaError("Session closed.")
                }
                self.captureStarted = true
                if self.connected {
                    self.capture.requestKeyframe()
                    self.didStart?()
                }
            } catch {
                if !self.closed {
                    self.didFail?(error)
                    NSLog("Capture start failed: %@", error.localizedDescription)
                    self.didFinish?()
                }
                throw error
            }
        }
    }

    func waitUntilPrepared() async throws {
        try await prepareTask?.value
    }

    func restartCapture() async {
        guard !closed, prepareTask != nil else { return }
        _ = try? await serializedSwitch { [weak self] in
            guard let self, !self.closed, self.prepareTask != nil else { return }
            try await self.waitUntilPrepared()
            // Asleep, the picture starts afresh on waking anyway.
            guard !self.closed, !self.asleep else { return }
            try await self.recreateCaptureStream()
        }
    }

    /// The viewer says nobody looks at its picture. With a delay (its page
    /// went to the background) the Mac counts the time: a phone freezes a page
    /// in the background, which then can't. Waking takes a sleep that is still
    /// to come back as well.
    private func sleepPicture(after delay: Duration) {
        sleepTask?.cancel()
        sleepTask = Task { @MainActor [weak self] in
            if delay > .zero { try? await Task.sleep(for: delay) }
            guard !Task.isCancelled else { return }
            self?.setAsleep(true)
        }
    }

    private func wakePicture() {
        sleepTask?.cancel()
        sleepTask = nil
        // Not asleep after all: the viewer still waits for a new picture to
        // know that what it shows is current, and a still screen sends none.
        if asleep { setAsleep(false) } else { capture.requestKeyframe() }
    }

    private func setAsleep(_ sleep: Bool) {
        guard !closed, asleep != sleep else { return }
        asleep = sleep
        Task { @MainActor in
            _ = try? await serializedSwitch { [weak self] in
                guard let self, !self.closed, self.prepareTask != nil else { return }
                try await self.waitUntilPrepared()
                // Only the last word counts, when several came in a row.
                guard !self.closed, self.asleep == sleep else { return }
                if sleep {
                    await self.stopCaptureStream()
                } else if self.capture.stream == nil {
                    try await self.recreateCaptureStream()
                } else {
                    self.capture.requestKeyframe()
                }
            }
        }
    }

    /// `video-sleep` (now) or `video-sleep:<seconds>`; nil for anything else.
    static func sleepDelay(_ message: Data) -> Duration? {
        guard message.starts(with: videoSleep) else { return nil }
        let rest = message.dropFirst(videoSleep.count)
        if rest.isEmpty { return .zero }
        guard rest.first == UInt8(ascii: ":"), let text = String(data: rest.dropFirst(), encoding: .utf8),
              let seconds = Int(text), (0...3600).contains(seconds) else { return nil }
        return .seconds(seconds)
    }

    /// The display to show from the next waking on.
    func setDisplayAsleep(_ newDisplayID: CGDirectDisplayID, fps: Int?, showCursor: Bool?) async throws {
        try await capture.update(fps: fps, showCursor: showCursor)
        setDisplay(newDisplayID)
    }

    func startMissingStream(displayID: CGDirectDisplayID, fps: Int?, showCursor: Bool?) async throws {
        guard !closed else { throw MediaError("Session closed.") }
        if fps != nil || showCursor != nil {
            try await capture.update(fps: fps, showCursor: showCursor)
        }
        capture.resetFrameStateForRestart()
        try await createAndStartStream(displayID: displayID)
    }

    private func createAndStartStream(displayID: CGDirectDisplayID) async throws {
        do {
            try await capture.reprepare(displayID: displayID)
            guard !closed, let newStream = capture.stream else {
                if let orphan = capture.detachStream() {
                    capture.removeOutput(from: orphan)
                }
                return
            }
            try await newStream.startCapture()
            if closed {
                try? await newStream.stopCapture()
                let detached = capture.detachStream() ?? newStream
                capture.removeOutput(from: detached)
                return
            }
            captureStarted = true
        } catch {
            if let failed = capture.detachStream() {
                capture.removeOutput(from: failed)
            }
            throw error
        }
    }

    private func stopCaptureStream() async {
        if let oldStream = capture.detachStream() {
            if captureStarted {
                captureStarted = false
                try? await oldStream.stopCapture()
            }
            capture.removeOutput(from: oldStream)
        }
        capture.resetFrameStateForRestart()
    }

    private func recreateCaptureStream() async throws {
        await stopCaptureStream()
        guard !closed else { return }

        let retryDelaysMs = [0, 350, 750, 1500]
        var lastError: Error?
        for delayMs in retryDelaysMs {
            if delayMs > 0 {
                try? await Task.sleep(for: .milliseconds(delayMs))
            }
            guard !closed else { return }
            do {
                try await createAndStartStream(displayID: displayID)
                return
            } catch {
                lastError = error
            }
        }
        if let lastError, !closed {
            didFail?(lastError)
            NSLog("Screen capture restart failed: %@", lastError.localizedDescription)
            didFinish?()
        }
    }

    func wireCallbacks() {
        capture.didStop = { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, !self.closed else { return }
                self.didCaptureStop?()
            }
        }
        let capture = self.capture
        transport.onFrameDropped = { [weak capture] in
            capture?.noteFrameDropped()
        }
        transport.onKeyframeRequest = { [weak capture] in
            capture?.requestKeyframe()
        }
        transport.onConnected = { [weak self] in
            guard let self, !self.closed, !self.connected else { return }
            self.connected = true
            if self.captureStarted {
                self.capture.requestKeyframe()
                self.didStart?()
            }
        }
        transport.onDisconnected = { [weak self] in
            self?.didFinish?()
        }
        controls.onTextFocus = { [weak self] frame in
            Task { @MainActor [weak self] in
                guard let self, !self.closed, self.connected else { return }
                self.sendBinary(frame)
            }
        }
        transport.inputSession = controls
        transport.onDataChannelOpen = { [weak self] label in
            guard let self, !self.closed, label == "input" else { return }
            self.startCursorPolling()
        }
        transport.onDataChannelMessage = { [weak self] data in
            guard let self, !self.closed else { return }
            if self.watching, PlatformRemoteMic.isMessage(data) {
                return
            } else if PlatformRemoteMic.shared.handle(data) {
                // Remote microphone block, played into the loopback device.
            } else if data == Self.pictureReady {
                self.capture.viewerHasPicture()
            } else if data == Self.requestKeyframe {
                self.transport.requestKeyframeFromViewer()
            } else if data == Self.viewerPaused {
                self.backgrounded = true
                self.resumedAt = nil
            } else if data == Self.viewerResumed {
                if self.backgrounded { self.resumedAt = .now }
                self.backgrounded = false
            } else if data == Self.videoWake {
                self.wakePicture()
            } else if let delay = Self.sleepDelay(data) {
                self.sleepPicture(after: delay)
            } else if data.starts(with: Self.control), data.count < 80, let word = String(data: data.dropFirst(Self.control.count), encoding: .utf8) {
                self.onControl?(word)
            }
        }
    }

    func notifyDirectionChange() {
        sendMessage("direction-switched")
    }

    func sendMessage(_ text: String) {
        transport.sendDataChannelText(text)
    }

    func sendBinary(_ data: Data) {
        transport.sendDataChannelBinary(data)
    }

    func shutdown() {
        closed = true
        prepareTask?.cancel()
        prepareTask = nil
        sleepTask?.cancel()
        sleepTask = nil
        cursorTask?.cancel()
        cursorTask = nil
        capture.stop()
        transport.close()
        let stream = capture.detachStream()
        if captureStarted, let stream {
            captureStarted = false
            let capture = self.capture
            Task { @MainActor in
                try? await stream.stopCapture()
                capture.removeOutput(from: stream)
                #if !TAILREMOTE_RELEASE_APP
                capture.trace?.flush()
                #endif
            }
        } else if let stream {
            capture.removeOutput(from: stream)
        }
    }

    private func syncCursorShape() {
        let shape = MediaEngine.currentCursorShape()
        if shape != lastCursorShape,
           let frame = MediaEngine.cursorFrames[shape],
           transport.sendDataChannelBinary(frame) {
            lastCursorShape = shape
        }
    }

    /// The pointer mostly changes shape as it moves over something. Looking
    /// means reading and comparing its image on the main thread, so that is
    /// done quickly only while it moves and for a moment after, and a few
    /// times a second otherwise.
    private func startCursorPolling() {
        lastCursorShape = nil
        MediaEngine.resetCursorShapeCache()
        syncCursorShape()
        guard cursorTask == nil else { return }
        cursorTask = Task { @MainActor [weak self] in
            var place = NSEvent.mouseLocation
            var tick = 0
            var movedAt = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(25))
                guard let self, !self.closed else { return }
                tick += 1
                if self.asleep {
                    try? await Task.sleep(for: .milliseconds(475))
                    continue
                }
                let now = NSEvent.mouseLocation
                if now != place {
                    place = now
                    movedAt = tick
                }
                if tick - movedAt > 20, tick % 8 != 0 { continue }
                self.syncCursorShape()
            }
        }
    }
}
