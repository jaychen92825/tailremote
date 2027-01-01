import AppKit
import ServiceManagement

struct HubState: Equatable {
    enum AICopyTarget: Equatable {
        case tailscale, direct, discovery
    }

    let languageCode: String
    let deviceName: String
    let remoteURL: String?
    let networkError: String?
    let displayError: String?
    let screenRecording: Bool
    let accessibility: Bool
    let launchAtLogin: Bool
    let lockScreenAccess: Bool
    let connections: Int
    let peers: [DesktopPeer]
    let incomingPeerIDs: Set<String>
    let connectingPeerIDs: [String]
    let wakingPeerIDs: [String]
    let peerWakeFeedback: [String: HubViewModel.WakeFeedback]
    let copiedPeerID: String?
    let discovering: Bool
    let discoveryError: String?
    let copied: Bool
    let directEnabled: Bool
    let directPort: UInt16
    let directToken: String
    let directInterfaces: [DirectNetworkInterface]
    let selectedDirectAddress: String
    let directError: String?
    let directCopied: Bool
    let aiCopiedTarget: AICopyTarget?
    let updaterState: AppUpdater.State
    let appVersion: String
    var p2p = P2PState()
    var unlock = PhoneUnlockState()
    var away = AwayState()
    /// Whether the user opened or closed the other ways to connect; nil until then.
    var othersChoice: Bool?

    /// A way for a phone to reach this Mac.
    enum Way: CaseIterable {
        case p2p, tailscale, direct
    }

    /// The one the window shows first: the best that is set up. P2P picks
    /// among the local network, a direct path and Tailscale by itself, so it
    /// goes before the single ones.
    var mainWay: Way {
        switch p2p.link {
        case .connecting, .online, .waiting:
            if p2p.available { return .p2p }
        case .off, .noServer:
            break
        }
        switch networkError {
        case nil, TSAccess.AccessError.reconnecting.errorDescription: return .tailscale
        case TSAccess.AccessError.notInstalled.errorDescription: return .direct
        // Tailscale is there but doesn't work: a link that does goes first,
        // without one its card says what to fix.
        default: return directEnabled && directError == nil ? .direct : .tailscale
        }
    }

    var otherWays: [Way] {
        Way.allCases.filter { $0 != mainWay && ($0 != .p2p || p2p.available) }
    }

    /// Open by itself while nothing is set up, or P2P is only half set up.
    var othersShown: Bool {
        othersChoice ?? (p2p.link == .noServer || (mainWay == .direct && !directEnabled))
    }

    static func activeDirectIP(
        enabled: Bool,
        token: String,
        interfaces: [DirectNetworkInterface],
        selectedAddress: String
    ) -> String? {
        guard enabled, !token.isEmpty else { return nil }
        return interfaces.first(where: { $0.address == selectedAddress })?.address
            ?? interfaces.first?.address
    }

    var directShareURL: String? {
        Self.activeDirectIP(
            enabled: directEnabled, token: directToken,
            interfaces: directInterfaces, selectedAddress: selectedDirectAddress
        ).map { DirectNetwork.shareURL(ip: $0, port: directPort, token: directToken) }
    }

    var directQRURL: String? {
        Self.activeDirectIP(
            enabled: directEnabled, token: directToken,
            interfaces: directInterfaces, selectedAddress: selectedDirectAddress
        ).flatMap { DirectNetwork.qrURL(ip: $0, port: directPort, token: directToken) }
    }
}

@MainActor
final class HubViewModel {
    private let host: HostController
    let updater: AppUpdater
    private let onSyncTailnet: (@escaping @MainActor () -> Void) -> Void
    private let onOpenPeer: (DesktopPeer) -> Void
    private let onPeersUpdated: ([DesktopPeer]) -> Void
    private let readRecent: () -> [String: String]

    struct ServiceHooks {
        var launchAtLoginStatus: @MainActor () -> SMAppService.Status = { SMAppService.mainApp.status }
        var setLaunchAtLogin: @MainActor (Bool) async throws -> Void = { enabled in
            try await LoginItemService.setEnabled(enabled)
        }
        var lockScreenStatus: @MainActor () -> SMAppService.Status = {
            guard AppIdentity.isTouchExperiment else { return PrivilegedDaemonService.service.status }
            return PlatformUnlock.isPasswordSaved ? .enabled : .notRegistered
        }
        var setLockScreen: @MainActor (Bool) throws -> Void = { try PrivilegedDaemonService.setEnabled($0) }
        var openLoginItemsSettings: @MainActor () -> Void = { SMAppService.openSystemSettingsLoginItems() }
        var presentError: @MainActor (
            _ tag: String,
            _ title: String,
            _ summary: String,
            _ context: String,
            _ rawError: String,
            _ status: String
        ) -> Void = NonModalAlert.presentError
    }
    var serviceHooks = ServiceHooks()

    /// P2P access lives in the app (AppDelegate), not in the host.
    struct P2PHooks {
        /// Everything but the code on show.
        var state: @MainActor () -> P2PState
        var pairingLink: @MainActor () -> String?
        var setEnabled: @MainActor (Bool) -> Void
        var setServer: @MainActor () -> Void
        var askToRemove: @MainActor (P2PState.Phone) -> Void
        /// For the user's AI agent: how to deploy a signaling server.
        var serverPrompt: @MainActor () -> String? = { nil }
        var copyUpdatePrompt: @MainActor () -> Void = {}
    }
    var p2pHooks: P2PHooks? {
        didSet { refreshP2P() }
    }
    /// Asks before a device can no longer unlock this Mac.
    var askToRemoveUnlockDevice: (@MainActor (PhoneUnlockState.Device) -> Void)?
    /// Asks for the Mac password (on) or whether to forget it (off).
    var askToSwitchPhoneUnlock: (@MainActor (Bool) -> Void)?

    var onChange: ((HubState) -> Void)?
    private var batchDepth = 0
    private var pendingChange = false

    var deviceName = "" {
        didSet { if deviceName != oldValue { notifyChange() } }
    }
    var remoteURL: String? {
        didSet { if remoteURL != oldValue { notifyChange() } }
    }
    var networkError: String? {
        didSet { if networkError != oldValue { notifyChange() } }
    }
    var displayError: String? {
        didSet { if displayError != oldValue { notifyChange() } }
    }
    var screenRecording = false {
        didSet { if screenRecording != oldValue { notifyChange() } }
    }
    var accessibility = false {
        didSet { if accessibility != oldValue { notifyChange() } }
    }
    var launchAtLogin = false {
        didSet { if launchAtLogin != oldValue { notifyChange() } }
    }
    var lockScreenAccess = false {
        didSet { if lockScreenAccess != oldValue { notifyChange() } }
    }
    var connections = 0 {
        didSet { if connections != oldValue { notifyChange() } }
    }
    var peers: [DesktopPeer] = [] {
        didSet {
            guard peers != oldValue else { return }
            if let id = copiedPeerID, !peers.contains(where: { $0.id == id && $0.available && $0.url != nil }) {
                copiedPeerID = nil
            } else {
                notifyChange()
            }
        }
    }
    var connectingPeerIDs: [String] = [] {
        didSet { if connectingPeerIDs != oldValue { notifyChange() } }
    }
    var wakingPeerIDs: [String] = [] {
        didSet { if wakingPeerIDs != oldValue { notifyChange() } }
    }
    struct WakeFeedback: Equatable {
        let message: String
        let isError: Bool
        var detail: String? = nil
    }
    var peerWakeFeedback: [String: WakeFeedback] = [:] {
        didSet { if peerWakeFeedback != oldValue { notifyChange() } }
    }
    var copiedPeerID: String? {
        didSet { if copiedPeerID != oldValue { notifyChange() } }
    }
    var aiCopiedTarget: HubState.AICopyTarget? {
        didSet { if aiCopiedTarget != oldValue { notifyChange() } }
    }
    var discovering = false {
        didSet { if discovering != oldValue { notifyChange() } }
    }
    var discoveryError: String? {
        didSet { if discoveryError != oldValue { notifyChange() } }
    }
    var copied = false {
        didSet { if copied != oldValue { notifyChange() } }
    }
    var directEnabled = false {
        didSet { if directEnabled != oldValue { notifyChange() } }
    }
    var directPort: UInt16 = DirectNetworkConfig.defaultPort {
        didSet { if directPort != oldValue { notifyChange() } }
    }
    var directToken = "" {
        didSet { if directToken != oldValue { notifyChange() } }
    }
    var directInterfaces: [DirectNetworkInterface] = [] {
        didSet { if directInterfaces != oldValue { notifyChange() } }
    }
    var selectedDirectAddress = "" {
        didSet { if selectedDirectAddress != oldValue { notifyChange() } }
    }
    var directError: String? {
        didSet { if directError != oldValue { notifyChange() } }
    }
    var directCopied = false {
        didSet { if directCopied != oldValue { notifyChange() } }
    }
    var p2p = P2PState() {
        didSet { if p2p != oldValue { notifyChange() } }
    }
    var unlock = PhoneUnlockState() {
        didSet { if unlock != oldValue { notifyChange() } }
    }
    var away = AwayState() {
        didSet { if away != oldValue { notifyChange() } }
    }
    /// No pairing code is made for a window nobody can see.
    var windowVisible = false {
        didSet {
            guard windowVisible != oldValue else { return }
            refreshP2P()
        }
    }
    var othersChoice = UserDefaults.standard.object(forKey: "OtherWaysShown") as? Bool {
        didSet { if othersChoice != oldValue { notifyChange() } }
    }

    /// The user opened or closed the other ways to connect: remembered.
    func toggleOthers() {
        let shown = !makeState().othersShown
        othersChoice = shown
        #if !TAILREMOTE_RELEASE_APP || TAILREMOTE_UI_TEST
        if UITestHarness.isEnabled(CommandLine.arguments) { return }
        #endif
        UserDefaults.standard.set(shown, forKey: "OtherWaysShown")
    }

    /// Makes sure this way is on show, for now.
    func reveal(_ way: HubState.Way) {
        if makeState().mainWay != way { othersChoice = true }
    }

    private var directInFlight = false
    private var desiredDirectEnabled: Bool?
    private var copyResetWork: DispatchWorkItem?
    private var directCopyResetWork: DispatchWorkItem?
    private var peerCopyResetWork: DispatchWorkItem?
    private var aiCopyResetWork: DispatchWorkItem?
    private var pairingCopyResetWork: DispatchWorkItem?
    private var promptCopyResetWork: DispatchWorkItem?

    var directShareURL: String? {
        HubState.activeDirectIP(
            enabled: directEnabled, token: directToken,
            interfaces: directInterfaces, selectedAddress: selectedDirectAddress
        ).map { DirectNetwork.shareURL(ip: $0, port: directPort, token: directToken) }
    }

    var directQRURL: String? {
        HubState.activeDirectIP(
            enabled: directEnabled, token: directToken,
            interfaces: directInterfaces, selectedAddress: selectedDirectAddress
        ).flatMap { DirectNetwork.qrURL(ip: $0, port: directPort, token: directToken) }
    }

    var wantsTailscalePolling: Bool {
        Self.shouldPoll(host: host, hasPeers: !peers.isEmpty)
    }

    /// Whether Tailscale is worth looking at in the background. Not for a Mac
    /// that only uses Direct Network.
    static func shouldPoll(host: HostController, hasPeers: Bool) -> Bool {
        !host.directConfig.enabled || host.access != nil || host.retainsRemoteOrigin || hasPeers
    }

    init(
        host: HostController,
        updater: AppUpdater? = nil,
        initialStatus: PlatformStatusCache.Snapshot? = nil,
        onSyncTailnet: @escaping (@escaping @MainActor () -> Void) -> Void,
        onOpenPeer: @escaping (DesktopPeer) -> Void,
        onPeersUpdated: @escaping ([DesktopPeer]) -> Void,
        readRecent: @escaping () -> [String: String]
    ) {
        self.host = host
        self.updater = updater ?? .shared
        self.onSyncTailnet = onSyncTailnet
        self.onOpenPeer = onOpenPeer
        self.onPeersUpdated = onPeersUpdated
        self.readRecent = readRecent
        refreshLocal(status: initialStatus)
    }

    deinit {
        copyResetWork?.cancel()
        directCopyResetWork?.cancel()
        peerCopyResetWork?.cancel()
        aiCopyResetWork?.cancel()
        pairingCopyResetWork?.cancel()
        promptCopyResetWork?.cancel()
        for work in wakeFeedbackWork.values {
            work.cancel()
        }
    }

    func makeState() -> HubState {
        let incoming = Set(peers.compactMap { host.media.isControlled(by: $0.id) ? $0.id : nil })
        return HubState(
            languageCode: AppLanguage.shared.resolvedCode,
            deviceName: deviceName,
            remoteURL: remoteURL,
            networkError: networkError,
            displayError: displayError,
            screenRecording: screenRecording,
            accessibility: accessibility,
            launchAtLogin: launchAtLogin,
            lockScreenAccess: lockScreenAccess,
            connections: connections,
            peers: peers,
            incomingPeerIDs: incoming,
            connectingPeerIDs: connectingPeerIDs,
            wakingPeerIDs: wakingPeerIDs,
            peerWakeFeedback: peerWakeFeedback,
            copiedPeerID: copiedPeerID,
            discovering: discovering,
            discoveryError: discoveryError,
            copied: copied,
            directEnabled: directEnabled,
            directPort: directPort,
            directToken: directToken,
            directInterfaces: directInterfaces,
            selectedDirectAddress: selectedDirectAddress,
            directError: directError,
            directCopied: directCopied,
            aiCopiedTarget: aiCopiedTarget,
            updaterState: updater.state,
            appVersion: updater.currentVersion,
            p2p: p2p,
            unlock: unlock,
            away: away,
            othersChoice: othersChoice
        )
    }

    func notifyChange() {
        if batchDepth > 0 {
            pendingChange = true
            return
        }
        onChange?(makeState())
    }

    func performBatch(_ updates: () -> Void) {
        batchDepth += 1
        updates()
        batchDepth -= 1
        if batchDepth == 0 && pendingChange {
            pendingChange = false
            onChange?(makeState())
        }
    }

    func refreshLocal(status: PlatformStatusCache.Snapshot? = nil) {
        performBatch {
            deviceName = Host.current().localizedName ?? "Mac"
            remoteURL = host.access?.url.absoluteString
            networkError = host.networkError
            displayError = host.displayError
            if let status {
                screenRecording = status.screenRecording
                accessibility = status.accessibility
                launchAtLogin = status.launchAtLogin
                lockScreenAccess = status.lockScreenAccess
            } else {
                let perms = PlatformPermissions.status()
                screenRecording = perms["screen"] ?? false
                accessibility = perms["control"] ?? false
                launchAtLogin = serviceHooks.launchAtLoginStatus() == .enabled
                lockScreenAccess = serviceHooks.lockScreenStatus() == .enabled
            }
            let prevConnections = connections
            connections = host.media.sessionCount
            if prevConnections == 0 && connections > 0 {
                updater.checkIfStale()
            }
            if !directInFlight {
                directEnabled = host.directConfig.enabled
            }
            directPort = host.directConfig.port
            directToken = host.directConfig.token
            directError = host.directError
            let ifaces = DirectNetwork.shareInterfaces()
            directInterfaces = ifaces
            if !ifaces.contains(where: { $0.address == selectedDirectAddress }) {
                selectedDirectAddress = ifaces.first?.address ?? ""
            }
            unlock = PhoneUnlockState(
                on: host.unlock.passwordSaved,
                devices: host.unlock.devices.map { .init(id: $0.id, name: $0.name, approved: $0.isApproved) }
            )
            refreshAway()
            refreshP2P()
        }
    }

    // MARK: Phones (P2P access and unlocking)

    func refreshP2P() {
        guard let hooks = p2pHooks else { return }
        var next = hooks.state()
        // On show for paired phones too: scanning is how they connect again.
        // Stays through a short drop, so the window doesn't change its height.
        let usable = switch next.link {
        case .online: true
        case .connecting, .waiting: p2p.pairingLink != nil
        case .off, .noServer: false
        }
        if usable, windowVisible { next.pairingLink = hooks.pairingLink() }
        next.copied = p2p.copied && next.pairingLink == p2p.pairingLink
        next.promptCopied = p2p.promptCopied
        p2p = next
    }

    func setP2PEnabled(_ enabled: Bool) {
        p2pHooks?.setEnabled(enabled)
        refreshP2P()
        refreshAway()
        // Its card may have just moved to the other ways: keep it in sight.
        reveal(.p2p)
    }

    func copyPairingLink() {
        guard let link = p2p.pairingLink else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(link, forType: .string)
        p2p.copied = true
        pairingCopyResetWork?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.p2p.copied = false }
        pairingCopyResetWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.6, execute: work)
    }

    func copyServerPrompt() {
        guard let prompt = p2pHooks?.serverPrompt() else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(prompt, forType: .string)
        p2p.promptCopied = true
        promptCopyResetWork?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.p2p.promptCopied = false }
        promptCopyResetWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5, execute: work)
    }

    func removePhone(id: String) {
        guard let phone = p2p.phones.first(where: { $0.id == id }) else { return }
        p2pHooks?.askToRemove(phone)
    }

    func setPhoneUnlock(_ on: Bool) {
        askToSwitchPhoneUnlock?(on)
        refreshLocal()
    }

    func refreshAway() {
        away = AwayState(
            stayAwake: host.stayAwake.enabled, onPower: host.stayAwake.onPower,
            lockAfter: host.lockAfter.enabled, canUnlock: host.canUnlockFromAfar,
            mute: host.hostMute.enabled, canMute: host.hostMute.canMute,
            loginWindow: LoginWindowService.available ? LoginWindowService.state : nil, p2p: RemoteSettings.enabled,
            diskUnlock: away.diskUnlock
        )
        refreshDiskUnlock()
    }

    private var diskUnlockAsked = ContinuousClock.now - .seconds(60)

    /// macOS's own programs answer this, so not on every refresh.
    private func refreshDiskUnlock() {
        guard AppIdentity.isTouchExperiment, diskUnlockAsked.duration(to: .now) > .seconds(3) else { return }
        diskUnlockAsked = .now
        Task { [weak self] in
            let now = await DiskUnlock.offMain { DiskUnlock.readiness() }
            self?.away.diskUnlock = now == .noFileVault ? nil : now == .ready
        }
    }

    /// nil leaves a switch as it is.
    func setAway(stayAwake: Bool? = nil, lockAfter: Bool? = nil, mute: Bool? = nil) {
        host.setAway(stayAwake: stayAwake, lockAfter: lockAfter, mute: mute)
        refreshAway()
    }

    /// Asks for the administrator password first (set by the app).
    var askToSwitchLoginWindow: (@MainActor (Bool) -> Void)?

    func allowUnlockDevice(id: String) {
        host.unlock.approveDevice(id: id)
        refreshLocal()
    }

    func removeUnlockDevice(id: String) {
        guard let device = unlock.devices.first(where: { $0.id == id }) else { return }
        askToRemoveUnlockDevice?(device)
    }

    private var viewingEpoch: UInt64 = 0
    private var peerViewingUpdates: [String: (viewing: Bool, epoch: UInt64)] = [:]
    private var refreshInFlight = false
    private var pendingPeerRefreshSkipSync: Bool?
    private var pendingPeerRefreshCompletions: [@MainActor () -> Void] = []

    func refreshPeers(skipSync: Bool = false, background: Bool = false, completion: (@MainActor () -> Void)? = nil) {
        if background && !wantsTailscalePolling { completion?(); return }
        if !background { updater.checkIfStale() }
        guard !refreshInFlight else {
            if !background {
                pendingPeerRefreshSkipSync = (pendingPeerRefreshSkipSync ?? true) && skipSync
                if let completion { pendingPeerRefreshCompletions.append(completion) }
            } else {
                completion?()
            }
            return
        }
        refreshInFlight = true
        let silentRetry = background && discoveryError != nil && peers.isEmpty
        let startEpoch = viewingEpoch
        if !silentRetry { performBatch { discovering = true; discoveryError = nil } }
        let finish: @MainActor () -> Void = { [weak self] in
            guard let self else { completion?(); return }
            self.refreshInFlight = false
            self.discovering = false
            completion?()
            guard let nextSkipSync = self.pendingPeerRefreshSkipSync else { return }
            self.pendingPeerRefreshSkipSync = nil
            let waiters = self.pendingPeerRefreshCompletions
            self.pendingPeerRefreshCompletions = []
            self.refreshPeers(skipSync: nextSkipSync, background: false) { waiters.forEach { $0() } }
        }
        let afterSync: @MainActor () -> Void = { [weak self] in
            guard let self else {
                completion?()
                return
            }
            guard let access = self.host.access else {
                self.performBatch {
                    self.peers = []
                    self.discoveryError = self.host.networkError
                }
                self.onPeersUpdated([])
                finish()
                return
            }
            let onPartial: @Sendable ([DesktopPeer]) -> Void = { [weak self] partial in
                DispatchQueue.main.async {
                    guard let self, self.refreshInFlight else { return }
                    let updates = Dictionary(uniqueKeysWithValues: partial.map { ($0.id, $0) })
                    let existingIDs = Set(self.peers.map(\.id))
                    let found = self.peers.map { updates[$0.id] ?? $0 }
                        + partial.filter { !existingIDs.contains($0.id) }
                    let merged = self.reconcileViewing(found, since: startEpoch)
                    self.performBatch {
                        self.discoveryError = nil
                        self.peers = merged
                    }
                    self.onPeersUpdated(merged)
                }
            }
            PeerDiscovery.discover(
                recent: self.readRecent(),
                nodes: access.peers,
                onPartial: onPartial
            ) { [weak self] result in
                DispatchQueue.main.async {
                    guard let self else {
                        completion?()
                        return
                    }
                    switch result {
                    case .success(let found):
                        let merged = self.reconcileViewing(found, since: startEpoch)
                        self.performBatch {
                            self.discoveryError = nil
                            self.peers = merged
                        }
                        self.onPeersUpdated(merged)
                    case .failure(let error):
                        self.discoveryError = error.localizedDescription
                    }
                    finish()
                }
            }
        }
        if skipSync {
            afterSync()
        } else {
            onSyncTailnet {
                afterSync()
            }
        }
    }

    private func reconcileViewing(_ found: [DesktopPeer], since startEpoch: UInt64) -> [DesktopPeer] {
        guard viewingEpoch > startEpoch else { return found }
        return found.map { p in
            guard let recent = peerViewingUpdates[p.id], recent.epoch > startEpoch, recent.viewing != p.viewing else {
                return p
            }
            return DesktopPeer(
                id: p.id, name: p.name, available: p.available,
                latencyMs: p.latencyMs, networkPath: p.networkPath,
                viewing: recent.viewing, deviceType: p.deviceType, url: p.url,
                lan: p.lan, lastSeen: p.lastSeen
            )
        }
    }

    func copyURL() {
        guard let remoteURL else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(remoteURL, forType: .string)
        copied = true
        copyResetWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            self?.copied = false
        }
        copyResetWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.6, execute: work)
    }

    func setDirectEnabled(_ enabled: Bool) {
        directEnabled = enabled
        desiredDirectEnabled = enabled
        guard !directInFlight else { return }
        directInFlight = true
        drainDirectEnabled()
    }

    private func drainDirectEnabled() {
        guard let target = desiredDirectEnabled else {
            directInFlight = false
            refreshLocal()
            return
        }
        desiredDirectEnabled = nil
        host.updateDirect(enabled: target) { [weak self] result in
            guard let self else { return }
            switch result {
            case .success:
                self.performBatch {
                    self.directPort = self.host.directConfig.port
                    self.directToken = self.host.directConfig.token
                    self.directError = self.host.directError
                }
            case .failure(let error):
                NSLog("TailRemote Direct Network: %@", error.localizedDescription)
                self.directError = error.localizedDescription
            }
            self.drainDirectEnabled()
        }
    }

    func rotateDirectToken() {
        host.updateDirect(rotateToken: true) { [weak self] result in
            if case .failure(let error) = result {
                NSLog("TailRemote Direct Network: %@", error.localizedDescription)
            }
            self?.refreshLocal()
        }
    }

    func setDirectPort(_ port: UInt16, completion: @escaping @MainActor (String?) -> Void) {
        host.updateDirect(port: port) { [weak self] result in
            self?.refreshLocal()
            switch result {
            case .success: completion(nil)
            case .failure(let error): completion(error.localizedDescription)
            }
        }
    }

    func copyDirectURL() {
        guard let directShareURL else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(directShareURL, forType: .string)
        directCopied = true
        directCopyResetWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            self?.directCopied = false
        }
        directCopyResetWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.6, execute: work)
    }

    func copyPeerURL(_ peer: DesktopPeer) {
        guard peer.available, let url = peer.url else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(url.absoluteString, forType: .string)
        copiedPeerID = peer.id
        peerCopyResetWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            self?.copiedPeerID = nil
        }
        peerCopyResetWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5, execute: work)
    }

    func copyTroubleshootingForAI(_ target: HubState.AICopyTarget) {
        switch target {
        case .tailscale:
            guard let err = networkError else { return }
            let status = "tailscaleURL=\(remoteURL ?? "none"), directEnabled=\(directEnabled), directPort=\(directPort)"
            AITroubleshoot.copyPrompt(context: "Tailscale host setup", error: err, status: status)
        case .direct:
            guard let err = directError else { return }
            let status = "enabled=\(directEnabled), port=\(directPort), interfaces=\(directInterfaces.count)"
            AITroubleshoot.copyPrompt(context: "Direct Network (port \(directPort))", error: err, status: status)
        case .discovery:
            guard let err = discoveryError else { return }
            let status = "tailscaleURL=\(remoteURL ?? "none"), directEnabled=\(directEnabled)"
            AITroubleshoot.copyPrompt(context: "Tailscale peer discovery", error: err, status: status)
        }
        aiCopiedTarget = target
        aiCopyResetWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self, self.aiCopiedTarget == target else { return }
            self.aiCopiedTarget = nil
        }
        aiCopyResetWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.0, execute: work)
    }

    func requestPermission(_ kind: String) {
        _ = PlatformPermissions.request(kind)
        refreshLocal()
    }

    @MainActor
    private enum ServiceSetting {
        case launchAtLogin
        case remoteUnlock

        var logLabel: String {
            self == .launchAtLogin ? "TailRemote login item" : "TailRemote daemon"
        }
        var alertTag: String {
            self == .launchAtLogin ? "launch-at-login-error" : "remote-unlock-error"
        }
        var alertTitleKey: String {
            self == .launchAtLogin ? "alert.launchAtLoginFailed" : "alert.remoteUnlockFailed"
        }
        var alertSummaryKey: String {
            self == .launchAtLogin ? "alert.launchAtLoginSummary" : "alert.remoteUnlockSummary"
        }
        var aiContext: String {
            self == .launchAtLogin ? "Launch at Login (SMAppService.mainApp)" : "Remote Unlock (SMAppService.daemon)"
        }
        var extraStatus: String {
            self == .launchAtLogin ? "" : ", plist=\(PrivilegedDaemonService.plistName)"
        }
    }

    static func serviceStatusName(_ status: SMAppService.Status) -> String {
        switch status {
        case .notRegistered: return "notRegistered"
        case .enabled: return "enabled"
        case .requiresApproval: return "requiresApproval"
        case .notFound: return "notFound"
        @unknown default: return "unknown(\(status.rawValue))"
        }
    }

    private func handleServiceToggleResult(
        _ setting: ServiceSetting,
        enabled: Bool,
        error: Error?,
        status: SMAppService.Status
    ) {
        let statusName = Self.serviceStatusName(status)
        let inApplications = Bundle.main.bundleURL.standardizedFileURL.path.hasPrefix("/Applications/")
        let diagStatus = "action=\(enabled ? "enable" : "disable"), status=\(statusName), inApplications=\(inApplications)\(setting.extraStatus)"
        let needsApproval = enabled && status == .requiresApproval

        if error != nil || needsApproval {
            if let error {
                NSLog("%@: %@", setting.logLabel, error.localizedDescription)
            }
            if needsApproval {
                serviceHooks.openLoginItemsSettings()
            }
            let rawError: String
            if let error {
                let nsError = error as NSError
                rawError = "\(nsError.domain) (\(nsError.code)): \(error.localizedDescription)"
            } else {
                rawError = "SMAppService requires user approval in System Settings (status=requiresApproval)"
            }
            serviceHooks.presentError(
                setting.alertTag,
                AppLanguage.t(setting.alertTitleKey),
                AppLanguage.t(needsApproval ? "alert.loginItemRequiresApproval" : setting.alertSummaryKey),
                setting.aiContext,
                rawError,
                diagStatus
            )
        }
        refreshLocal()
    }

    func setLaunchAtLogin(_ enabled: Bool) {
        Task { [weak self] in
            guard let self else { return }
            var caught: Error?
            do {
                try await self.serviceHooks.setLaunchAtLogin(enabled)
            } catch {
                caught = error
            }
            PlatformStatusCache.shared.invalidate()
            self.handleServiceToggleResult(
                .launchAtLogin,
                enabled: enabled,
                error: caught,
                status: self.serviceHooks.launchAtLoginStatus()
            )
        }
    }

    func setLockScreenAccess(_ enabled: Bool) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            var caught: Error?
            do {
                try self.serviceHooks.setLockScreen(enabled)
            } catch {
                caught = error
            }
            self.handleServiceToggleResult(
                .remoteUnlock,
                enabled: enabled,
                error: caught,
                status: self.serviceHooks.lockScreenStatus()
            )
        }
    }

    func setPeerViewing(id: String, viewing: Bool) {
        viewingEpoch &+= 1
        peerViewingUpdates[id] = (viewing, viewingEpoch)
        guard let idx = peers.firstIndex(where: { $0.id == id }), peers[idx].viewing != viewing else { return }
        let p = peers[idx]
        peers[idx] = DesktopPeer(
            id: p.id, name: p.name, available: p.available,
            latencyMs: p.latencyMs, networkPath: p.networkPath,
            viewing: viewing, deviceType: p.deviceType, url: p.url,
            lan: p.lan, lastSeen: p.lastSeen
        )
        onPeersUpdated(peers)
    }

    func refreshViewingPeers() {
        guard wantsTailscalePolling else { return }
        let targets = peers.compactMap { peer -> (String, URL)? in
            guard peer.available, peer.viewing, let url = peer.url else { return nil }
            return (peer.id, url)
        }
        guard !targets.isEmpty else { return }
        for (id, url) in targets {
            PeerDiscovery.probeViewing(url: url) { [weak self] viewing in
                guard let viewing else { return }
                DispatchQueue.main.async {
                    guard let self, !self.connectingPeerIDs.contains(id) else { return }
                    self.setPeerViewing(id: id, viewing: viewing)
                }
            }
        }
    }

    func isControlled(by peerID: String) -> Bool {
        host.media.isControlled(by: peerID)
    }

    func connect(to peer: DesktopPeer) {
        guard !connectingPeerIDs.contains(peer.id) else { return }
        onOpenPeer(peer)
    }

    private var wakeFeedbackWork: [String: DispatchWorkItem] = [:]

    func wake(peer: DesktopPeer) {
        guard !peer.available, !peer.lan.isEmpty, !wakingPeerIDs.contains(peer.id) else { return }
        let peerID = peer.id
        let targetLANs = peer.lan
        let onlineSnapshot = peers
        let localName = deviceName
        wakingPeerIDs.append(peerID)
        peerWakeFeedback[peerID] = nil
        wakeFeedbackWork[peerID]?.cancel()
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let wakeResult = Result {
                try WakeOnLAN.wakeInterfaces(
                    targetLANs,
                    onlinePeers: onlineSnapshot,
                    localDeviceName: localName
                )
            }
            DispatchQueue.main.async {
                guard let self else { return }
                self.wakingPeerIDs.removeAll { $0 == peerID }
                switch wakeResult {
                case .success:
                    let msg = AppLanguage.shared.t("devices.waking")
                    self.peerWakeFeedback[peerID] = WakeFeedback(message: msg, isError: false)
                    let work = DispatchWorkItem { [weak self] in
                        guard let self else { return }
                        self.peerWakeFeedback[peerID] = nil
                        self.refreshPeers(skipSync: false, background: true)
                    }
                    self.wakeFeedbackWork[peerID] = work
                    DispatchQueue.main.asyncAfter(deadline: .now() + 4.0, execute: work)
                case .failure(let error):
                    let raw = error.localizedDescription
                    let key = (raw.contains("no online TailRemote peer") || raw.contains("Not on "))
                        ? "devices.wakeNoRelay"
                        : "devices.wakeFailed"
                    let msg = AppLanguage.shared.t(key)
                    self.peerWakeFeedback[peerID] = WakeFeedback(
                        message: msg,
                        isError: true,
                        detail: raw.isEmpty ? nil : raw
                    )
                    let work = DispatchWorkItem { [weak self] in
                        self?.peerWakeFeedback[peerID] = nil
                    }
                    self.wakeFeedbackWork[peerID] = work
                    DispatchQueue.main.asyncAfter(deadline: .now() + 5.0, execute: work)
                }
            }
        }
    }
}
