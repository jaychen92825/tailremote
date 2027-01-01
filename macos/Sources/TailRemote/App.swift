import AppKit
import Carbon
import Network

@main
@MainActor
enum TailRemoteApp {
    static func main() {
        DiskUnlock.answerIfAsked()
        if CommandLine.arguments.contains("--daemon") {
            PrivilegedInputDaemon.run()
        }
        if let at = CommandLine.arguments.firstIndex(of: LoginWindowHost.flag) {
            LoginWindowHost.run(home: CommandLine.arguments.dropFirst(at + 1).first)
        }
        if TailRemoteCLI.shouldHandle(CommandLine.arguments) {
            TailRemoteCLI.run(CommandLine.arguments)
        }
        if CommandLine.arguments.count == 1 {
            TailRemoteCLI.activateExistingIfRunning()
        }
        PlatformStatusCache.shared.invalidate()
        let app = NSApplication.shared
        #if !TAILREMOTE_RELEASE_APP || TAILREMOTE_UI_TEST
        if let i = CommandLine.arguments.firstIndex(of: "--ui-snapshot"), i + 1 < CommandLine.arguments.count {
            UITestHarness.snapshot(to: URL(fileURLWithPath: CommandLine.arguments[i + 1]))
        }
        #endif
        let delegate = AppDelegate()
        app.delegate = delegate
        app.setActivationPolicy(.accessory)
        withExtendedLifetime(delegate) { app.run() }
    }
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let host = HostController()
    private let updater: AppUpdater
    var statusItem: NSStatusItem!

    init(updater: AppUpdater? = nil) {
        self.updater = updater ?? .shared
        super.init()
    }
    private var server: HostHTTPServer!
    /// Remote access without Tailscale (native P2P); off unless turned on.
    private var remote: RemoteConnect?
    private var startupError: String?
    private var peers: [DesktopPeer] = []
    private var discoveryMessage: String = AppLanguage.t("menu.looking")
    private var menuDiscoveryGen: UInt64 = 0
    private weak var openMenu: NSMenu?
    var mainWindow: MainWindowController?
    private var recent: [String: String] {
        get {
            if let existing = UserDefaults.standard.dictionary(forKey: "RecentDesktopHostNames") as? [String: String] {
                return existing
            }
            if let legacy = UserDefaults.standard.dictionary(forKey: "RecentDesktopNames") as? [String: String] {
                let migrated = Dictionary(uniqueKeysWithValues: legacy.keys.map { ($0, "") })
                UserDefaults.standard.set(migrated, forKey: "RecentDesktopHostNames")
                return migrated
            }
            return [:]
        }
        set { UserDefaults.standard.set(newValue, forKey: "RecentDesktopHostNames") }
    }

    static func makeMainMenu(target: AnyObject? = nil) -> NSMenu {
        let mainMenu = NSMenu()
        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu()
        let quitItem = NSMenuItem(
            title: AppLanguage.t("menu.quit"),
            action: #selector(NSApplication.terminate(_:)),
            keyEquivalent: "q"
        )
        quitItem.keyEquivalentModifierMask = .command
        quitItem.target = target ?? NSApplication.shared
        appMenu.addItem(quitItem)
        appMenuItem.submenu = appMenu
        // Never seen (the app has no menu bar of its own), but the usual keys
        // in text fields and windows only work through these.
        let edit = NSMenu(title: tr("Edit", "编辑"))
        edit.addItem(withTitle: tr("Undo", "撤销"), action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: tr("Redo", "重做"), action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: tr("Cut", "剪切"), action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: tr("Copy", "拷贝"), action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: tr("Paste", "粘贴"), action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: tr("Select All", "全选"), action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        let window = NSMenu(title: tr("Window", "窗口"))
        window.addItem(withTitle: tr("Close", "关闭"), action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        for menu in [edit, window] {
            let item = NSMenuItem()
            item.submenu = menu
            mainMenu.addItem(item)
        }
        return mainMenu
    }

    static func installMainMenu(on app: NSApplication, target: AnyObject? = nil) {
        app.mainMenu = makeMainMenu(target: target ?? app)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        Self.installMainMenu(on: NSApp)
        #if !TAILREMOTE_RELEASE_APP || TAILREMOTE_UI_TEST
        let uiTestMode = UITestHarness.isEnabled(CommandLine.arguments)
        let serverPort: UInt16 = uiTestMode ? 0 : TSAccess.localPort
        let localKeyURL: URL? = uiTestMode ? nil : LocalKeyStore.defaultURL
        #else
        let uiTestMode = false
        let serverPort: UInt16 = TSAccess.localPort
        let localKeyURL: URL? = LocalKeyStore.defaultURL
        #endif
        // Opened again after a crash: nobody asked for the window, and it
        // would come up in front of what a phone is using.
        let headlessLaunch = CommandLine.arguments.contains("--headless")
            || CommandLine.arguments.contains(AppRelaunch.relaunchedArgument)
        let loginLaunch = headlessLaunch || NSAppleEventManager.shared().currentAppleEvent?
            .paramDescriptor(forKeyword: AEKeyword(keyAEPropData))?.enumCodeValue == AEKeyword(keyAELaunchedAsLogInItem)
        // Open TailRemote again if it ends without being quit (see AppRelaunch).
        if !uiTestMode && !CommandLine.arguments.contains("--headless") { AppRelaunch.start() }
        // A crash while the remote microphone was the default input: put the old one back.
        PlatformRemoteMic.restoreDefaultInput()
        // A new passkey unlock device waits until someone at the Mac allows it.
        host.unlock.onApprovalNeeded = { [weak self] device in self?.askToAllowUnlockDevice(device) }
        host.unlock.askForWaitingDevices()
        // The unlock card in the main window.
        host.onAwayChanged = { [weak self] in self?.hubModel?.refreshAway() }
        host.stayAwake.onPowerChange = { [weak self] in self?.hubModel?.refreshAway() }
        host.unlock.onSwitch = { [weak self] in
            guard let self else { return }
            PlatformStatusCache.shared.invalidate()
            self.mainWindow?.model.refreshLocal()
            // Allowed in the window: the question about it has its answer.
            for device in self.host.unlock.devices where device.isApproved {
                NonModalAlert.close(tag: "unlock-allow-" + device.id)
            }
        }
        // Control-Option-Command-Escape on the Mac's own keyboard takes the
        // Mac back: viewers are disconnected and the screen, keyboard light,
        // display modes and windows are put back (the cover shows this key
        // when someone at the Mac types or clicks).
        let escapeKeys: NSEvent.ModifierFlags = [.control, .option, .command]
        let onKey: (NSEvent) -> Void = { [weak self] event in
            guard event.keyCode == 53,
                  event.modifierFlags.intersection(.deviceIndependentFlagsMask).isSuperset(of: escapeKeys),
                  PlatformHostBlank.isFromThisMac(event) else { return }
            Task { @MainActor in self?.host.takeBackFromMacKeyboard() }
        }
        NSEvent.addGlobalMonitorForEvents(matching: .keyDown, handler: onKey)
        // While the cover is up it holds the Mac's own keys back, this one too.
        host.hostBlank.onTakeBack = { [weak self] in self?.host.takeBackFromMacKeyboard() }
        NSEvent.addLocalMonitorForEvents(matching: .keyDown) { onKey($0); return $0 }
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        statusItem.button?.image = Self.makeStatusBarIcon()
        statusItem.button?.toolTip = "TailRemote"
        let menu = NSMenu()
        menu.delegate = self
        statusItem.menu = menu
        // Files dropped on the icon go to the connected viewer.
        statusItem.button?.window?.registerForDraggedTypes([.fileURL])
        statusItem.button?.window?.delegate = self
        host.sentFiles.onChange = { [weak self] in self?.updateSentItems() }

        let resources = Bundle.main.resourceURL!.appendingPathComponent("Web")
        let transfer = host.transfer
        server = HostHTTPServer(
            webRoot: resources,
            port: serverPort,
            handler: { [host] in await host.handle($0) },
            createUpload: { filename, destination, relativePath, transferId, isDirectory, destinationPath in
                try await HTTPFileIO.run {
                    try transfer.createUploadFileWithLease(
                        filename: filename,
                        destination: destination,
                        relativePath: relativePath,
                        transferId: transferId,
                        isDirectory: isDirectory,
                        destinationPath: destinationPath
                    )
                }
            },
            downloadLookup: { [host] token in
                await MainActor.run {
                    if let entry = host.transfer.download(for: token) { return (entry.url, entry.name) }
                    return host.sentFiles.file(token).map { ($0.url, $0.name) }
                }
            },
            pieceLookup: { [host] token, fetched in
                await MainActor.run {
                    if let entry = host.transfer.download(for: token) { return entry.piece }
                    guard let file = host.sentFiles.file(token) else { return nil }
                    host.sentFiles.noteFetched(token, upTo: min(fetched, file.size))
                    return file
                }
            },
            mayUpload: { [host] clientIP, direct in await host.mayOperate(clientIP: clientIP, direct: direct) },
            localKeyURL: localKeyURL, denied: host.directDenyList,
            onDeny: { [host] in host.media.endDirectViewers(from: $0) },
            onRevoke: { [host] in host.media.revoke($0) }
        )
        if !uiTestMode, let server {
            let remote = RemoteConnect(dispatch: { request in await server.tunnelResponse(request) })
            remote.onPairingRequest = { [weak self] name, requestID, completion in
                guard let self else { return completion(false) }
                self.askToPairRemotePhone(name, requestID: requestID, completion)
            }
            remote.onChange = { [weak self] in self?.hubModel?.refreshP2P() }
            remote.onRevoked = { [host] phoneID in host.media.endRemoteViewers(phoneID: phoneID) }
            host.pairedPhoneName = { [weak remote] id in remote?.devices.devices.first { $0.id.lowercased() == id }?.name }
            self.remote = remote
            remote.apply()
        }
        host.onDirectConfigChanged = { [server] config, done in
            guard let server else { done(nil); return }
            Task {
                do {
                    try await server.configureDirect(config)
                    await MainActor.run { done(nil) }
                } catch {
                    await MainActor.run { done(error) }
                }
            }
        }
        host.onDirectEnabledChanged = { [weak self] enabled in
            guard let self else { return }
            self.tailnetRecovery.reconcileAutoRecovery(isConnected: self.isTailnetOnline)
            guard !enabled, self.wantsTailscalePolling else { return }
            if let model = self.mainWindow?.model { model.refreshPeers() } else { Task { await self.syncTailnetStatus() } }
        }
        Task {
            if serverPort != 0 { await waitForPort(serverPort) }
            do { try await server.run() }
            catch {
                startupError = error.localizedDescription
                NSLog("TailRemote HTTP: %@", error.localizedDescription)
            }
        }
        let presentation = Task { @MainActor [weak self] in
            guard let self else { return }
            let status = await PlatformStatusCache.shared.snapshot()
            if !loginLaunch { self.showMainWindow(refreshPeers: false, initialStatus: status) }
            #if !TAILREMOTE_RELEASE_APP || TAILREMOTE_UI_TEST
            if uiTestMode { return }
            #endif
            guard !AppIdentity.isTouchExperiment else { return }
            LoginItemService.configureIfNeeded { [weak self] in
                self?.mainWindow?.model.refreshLocal()
            }
        }
        #if !TAILREMOTE_RELEASE_APP || TAILREMOTE_UI_TEST
        if uiTestMode {
            Task { @MainActor [weak self] in
                await presentation.value
                guard let self else { return }
                do { try await self.server.waitUntilListening() }
                catch {
                    fputs("[ui-test] server failed\n", stderr)
                    exit(1)
                }
                RunLoop.main.perform(inModes: [.default]) {
                    MainActor.assumeIsolated {
                        UITestHarness.run(delegate: self, args: CommandLine.arguments)
                    }
                }
            }
            return
        }
        #endif
        Task { [weak self] in
            await presentation.value
            guard let self else { return }
            do {
                try await self.server.waitUntilListening()
                if self.host.directConfig.enabled {
                    self.host.updateDirect(enabled: true) { [weak self] result in
                        if case .failure(let error) = result {
                            NSLog("TailRemote Direct Network: %@", error.localizedDescription)
                        } else {
                            self?.mainWindow?.model.refreshLocal()
                        }
                    }
                }
                Task { [weak self] in
                    guard let self else { return }
                    // A viewer's resolution on the Mac's own screen is undone
                    // when it leaves; after a crash or a power cut, here.
                    self.host.displays.loadSettings()
                    if self.host.media.sessionCount == 0 { self.host.displays.restorePhysicalModes() }
                    do { try await self.host.displays.restoreVirtual() }
                    catch {
                        self.host.displayError = error.localizedDescription
                        self.host.displays.retryVirtualOnWake { [weak self] in
                            self?.host.displayError = nil
                            self?.mainWindow?.model.refreshLocal()
                        }
                    }
                    // Windows it had moved go back too, unless the phone is
                    // here again before the usual wait is over.
                    self.host.windows.pruneQuitApps()
                    if self.host.media.sessionCount == 0,
                       !self.host.windows.placements.isEmpty || self.host.lockAfter.isDue {
                        self.host.scheduleDropRestore()
                    }
                    self.mainWindow?.model.refreshLocal()
                }
                self.startTailnetObservers()
                await self.connectTailnet()
            } catch {
                self.startupError = error.localizedDescription
            }
        }
    }

    /// Another app has the port (the official TailRemote, say): say so in the
    /// window and the menu, and go on as soon as it is free.
    private func waitForPort(_ port: UInt16) async {
        // The app this one replaces may need a moment to let go of it.
        for _ in 0..<4 {
            if LocalPort.isFree(port) { return }
            try? await Task.sleep(for: .milliseconds(500))
        }
        while !LocalPort.isFree(port) {
            guard LocalPort.isHeld(port) else {
                try? await Task.sleep(for: .milliseconds(500))
                continue
            }
            let text = LocalPort.officialAppRunning ? LocalPort.heldByOfficialApp : LocalPort.heldByAnother
            if startupError != text {
                NSLog("TailRemote HTTP: port %d is in use, waiting for it", Int(port))
                startupError = text
                host.networkError = text
                mainWindow?.model.refreshLocal()
            }
            try? await Task.sleep(for: .seconds(2))
        }
        guard startupError != nil else { return }
        startupError = nil
        host.networkError = nil
        mainWindow?.model.refreshLocal()
    }

    /// Keeps looking for Tailscale unless this Mac uses Direct Network and
    /// doesn't have Tailscale at all. An installed one that isn't connected
    /// yet (after a restart, say) is still worth waiting for.
    private var wantsTailscalePolling: Bool {
        HubViewModel.shouldPoll(host: host, hasPeers: !peers.isEmpty || hubModel?.peers.isEmpty == false)
            || host.networkError != TSAccess.AccessError.notInstalled.errorDescription
    }
    private var logTailnetErrors = false
    private lazy var tailnetRecovery = TailnetRecoveryController(
        shouldAutoRecover: { [weak self] in self?.wantsTailscalePolling ?? false },
        sync: { [weak self] in guard let self else { return true }; return await self.executeTailnetSync(logErrors: self.logTailnetErrors) }
    )
    private var wakeObserver: NSObjectProtocol?
    private var pathMonitor: NWPathMonitor?
    private let pathMonitorQueue = DispatchQueue(label: "com.reddawn.tailremote.path-monitor", qos: .utility)
    private var lastNetworkPathStatus: NWPath.Status?

    private func startTailnetObservers() {
        if wakeObserver == nil {
            wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
                forName: NSWorkspace.didWakeNotification,
                object: nil,
                queue: .main
            ) { [weak self] _ in
                MainActor.assumeIsolated {
                    self?.tailnetRecovery.handleWake()
                    self?.remote?.checkConnection()
                }
            }
        }
        if pathMonitor == nil {
            let monitor = NWPathMonitor()
            monitor.pathUpdateHandler = { [weak self] path in
                let status = path.status
                DispatchQueue.main.async {
                    guard let self else { return }
                    let hadInitialSnapshot = self.lastNetworkPathStatus != nil
                    self.lastNetworkPathStatus = status
                    if hadInitialSnapshot && status == .satisfied {
                        self.remote?.checkConnection()
                        self.tailnetRecovery.handleNetworkSatisfied(isConnected: self.isTailnetOnline)
                    }
                }
            }
            monitor.start(queue: pathMonitorQueue)
            pathMonitor = monitor
        }
    }

    /// Quitting while a phone is connected, or with windows it moved still on
    /// the virtual display, first puts everything back. At most three seconds,
    /// so a Mac that is shutting down isn't held up.
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        #if !TAILREMOTE_RELEASE_APP || TAILREMOTE_UI_TEST
        if UITestHarness.isEnabled(CommandLine.arguments) { return .terminateNow }
        #endif
        if quitTimer != nil { return .terminateLater }
        guard host.isInUse else { return .terminateNow }
        remote?.stop()
        let timer = Timer(timeInterval: 3, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.finishQuitting() }
        }
        // AppKit waits in its modal run loop mode.
        RunLoop.main.add(timer, forMode: .common)
        quitTimer = timer
        Task { @MainActor [weak self] in
            await self?.host.putBackForQuit()
            self?.finishQuitting()
        }
        return .terminateLater
    }

    private var quitTimer: Timer?
    private var quitReplied = false

    private func finishQuitting() {
        guard !quitReplied else { return }
        quitReplied = true
        quitTimer?.invalidate()
        NSApp.reply(toApplicationShouldTerminate: true)
    }

    func applicationWillTerminate(_ notification: Notification) {
        AppRelaunch.markQuitOnPurpose()
        PlatformRemoteMic.shared.stop()
        remote?.stop()
        #if !TAILREMOTE_RELEASE_APP || TAILREMOTE_UI_TEST
        if !UITestHarness.isEnabled(CommandLine.arguments), let server {
            LocalKeyStore.remove(at: LocalKeyStore.defaultURL, matching: server.localKey)
        }
        #else
        if let server {
            LocalKeyStore.remove(at: LocalKeyStore.defaultURL, matching: server.localKey)
        }
        #endif
        // Give the main display back to the Mac's own screen.
        host.mainDisplay.revertNow()
        // Turn the Mac's screens and keyboard light back on.
        host.hostBlank.releaseNow()
        host.hostMute.releaseNow()
        host.lockAfter.forget()
        tailnetRecovery.stop()
        menuDiscoveryGen &+= 1
        pathMonitor?.cancel()
        pathMonitor = nil
        if let wakeObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(wakeObserver)
            self.wakeObserver = nil
        }
    }

    private func connectTailnet() async {
        await syncTailnetStatus(logErrors: true)
        mainWindow?.model.refreshPeers(skipSync: true)
    }

    private func syncTailnetStatus(logErrors: Bool = false) async {
        #if !TAILREMOTE_RELEASE_APP || TAILREMOTE_UI_TEST
        if UITestHarness.isEnabled(CommandLine.arguments) { return }
        #endif
        if logErrors { logTailnetErrors = true }
        await tailnetRecovery.performSync()
    }

    private var isTailnetOnline: Bool { host.access?.online == true }

    private func executeTailnetSync(logErrors: Bool) async -> Bool {
        let wasConnected = isTailnetOnline
        do {
            let access = try await TSAccess.connectWithGrace(wasConnected: wasConnected)
            guard !Task.isCancelled else { return isTailnetOnline }
            await host.applyTailnetResult(.success(access), server: server)
        } catch is CancellationError {
            return isTailnetOnline
        } catch {
            guard !Task.isCancelled else { return isTailnetOnline }
            await host.applyTailnetResult(.failure(error), server: server)
            if !host.retainsRemoteOrigin { clearPeers(error) }
            if logErrors { NSLog("TailRemote Tailscale: %@", error.localizedDescription) }
        }
        mainWindow?.model.refreshLocal()
        return isTailnetOnline
    }

    private func clearPeers(_ error: Error) {
        menuDiscoveryGen &+= 1
        peers = []
        discoveryMessage = AppLanguage.shown(error.localizedDescription)
        hubModel?.performBatch { [self] in hubModel?.peers = []; hubModel?.discoveryError = discoveryMessage }
        if let openMenu { updatePeerItemsInPlace(in: openMenu) }
    }

    private static let peerItemTag = 100

    private func makePeerItems() -> [NSMenuItem] {
        if peers.isEmpty {
            let item = NSMenuItem(title: discoveryMessage, action: nil, keyEquivalent: "")
            item.tag = Self.peerItemTag
            return [item]
        }
        return peers.map { peer in
            let incoming = host.media.isControlled(by: peer.id)
            let title: String
            if incoming { title = AppLanguage.t("menu.controlling", ["name": peer.name]) }
            else if peer.available { title = peer.name }
            else { title = AppLanguage.t("menu.unavailable", ["name": peer.name]) }
            let item = NSMenuItem(title: title,
                                  action: peer.available ? #selector(openDesktop(_:)) : nil,
                                  keyEquivalent: "")
            item.target = self
            item.representedObject = peer.id
            item.tag = Self.peerItemTag
            return item
        }
    }

    private func updatePeerItemsInPlace(in menu: NSMenu) {
        let desired = makePeerItems()
        let existingIndices = menu.items.indices.filter { menu.items[$0].tag == Self.peerItemTag }
        guard let firstIndex = existingIndices.first else { return }

        if existingIndices.count == desired.count {
            for (idx, next) in zip(existingIndices, desired) {
                let current = menu.items[idx]
                if current.title != next.title { current.title = next.title }
                if current.action != next.action { current.action = next.action }
                current.target = next.target
                current.representedObject = next.representedObject
            }
            return
        }

        for idx in existingIndices.reversed() {
            menu.removeItem(at: idx)
        }
        for (offset, item) in desired.enumerated() {
            menu.insertItem(item, at: firstIndex + offset)
        }
    }

    // MARK: Passkey unlock (see PlatformUnlock)

    private static func tr(_ en: String, _ zh: String) -> String { AppLanguage.tr(en, zh) }

    /// A switch in the menu: on or off at a glance, one click to change. All
    /// that belongs to setting up is in the main window.
    private func makeSwitchItem(_ title: String, on: Bool, action: Selector) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
        item.target = self
        item.state = on ? .on : .off
        return item
    }

    private func makeSwitchItems() -> [NSMenuItem] {
        var items: [NSMenuItem] = []
        if let remote {
            var title = Self.tr("P2P Access", "P2P 连接")
            if RemoteSettings.enabled, RemoteSettings.signalURL == nil { title += Self.tr(" (needs a server)", "（还没设置服务器）") }
            if case .waiting = remote.signalingState { title += Self.tr(" (offline, trying again)", "（离线，正在重试）") }
            items.append(makeSwitchItem(title, on: RemoteSettings.enabled, action: #selector(toggleRemoteAccess)))
        }
        items.append(makeSwitchItem(Self.tr("Direct Network (LAN / VPN)", "直连网络（LAN / VPN）"),
                                    on: host.directConfig.enabled, action: #selector(toggleDirectNetwork)))
        items.append(makeSwitchItem(Self.tr("Unlock From Your Phone", "手机解锁"),
                                    on: host.unlock.passwordSaved, action: #selector(togglePhoneUnlock)))
        let away = NSMenuItem(title: AwayState.title, action: nil, keyEquivalent: "")
        let awayMenu = NSMenu()
        awayMenu.addItem(makeSwitchItem(AwayState.stayAwakeTitle, on: host.stayAwake.enabled, action: #selector(toggleStayAwake)))
        if LoginWindowService.available {
            awayMenu.addItem(makeSwitchItem(AwayState.loginWindowTitle, on: LoginWindowService.state != .off, action: #selector(toggleLoginWindow)))
        }
        awayMenu.addItem(makeSwitchItem(AwayState.lockAfterTitle, on: host.lockAfter.enabled, action: #selector(toggleLockAfter)))
        awayMenu.addItem(makeSwitchItem(AwayState.muteTitle, on: host.hostMute.enabled, action: #selector(toggleHostMute)))
        away.submenu = awayMenu
        items.append(away)
        if let remote, case .online = remote.signalingState {
            let pair = NSMenuItem(title: Self.tr("Connect a Phone…", "用手机连接…"), action: #selector(connectRemotePhone), keyEquivalent: "")
            pair.target = self
            items.append(pair)
        }
        return items
    }

    @objc private func toggleStayAwake() { host.setAway(stayAwake: !host.stayAwake.enabled) }
    @objc private func toggleLockAfter() { host.setAway(lockAfter: !host.lockAfter.enabled) }
    @objc private func toggleHostMute() { host.setAway(mute: !host.hostMute.enabled) }

    @objc private func toggleLoginWindow() { switchLoginWindow(LoginWindowService.state == .off) }

    private var switchingLoginWindow = false

    /// Shows macOS's password dialog; cancelling it leaves everything as it is.
    private func switchLoginWindow(_ on: Bool) {
        guard !switchingLoginWindow else { return }
        switchingLoginWindow = true
        Task {
            do {
                if on { try await LoginWindowService.install() } else { try await LoginWindowService.remove() }
            } catch let error as PlatformError where error.errorDescription == AdminCommand.cancelled.errorDescription {
            } catch {
                NonModalAlert.presentError(
                    tag: "login-window-error",
                    title: Self.tr("Couldn’t change “Connect at the login window”", "没能更改「登录界面也能连接」"),
                    summary: Self.tr("Nothing was changed for the desktop. Try again, or restart TailRemote first if it was just updated.",
                                     "桌面上的连接不受影响。请再试一次；如果刚更新过 TailRemote，先重新打开它。"),
                    context: "LoginWindowService", rawError: error.localizedDescription, status: "on=\(on)"
                )
            }
            switchingLoginWindow = false
            hubModel?.refreshAway()
        }
    }

    @objc private func togglePhoneUnlock() { askToSwitchPhoneUnlock(!host.unlock.passwordSaved) }

    private func askToSwitchPhoneUnlock(_ on: Bool) {
        if on { saveUnlockPassword() } else { askToForgetUnlockPassword() }
    }

    @objc private func toggleDirectNetwork() {
        let on = !host.directConfig.enabled
        host.updateDirect(enabled: on) { [weak self] result in
            guard let self else { return }
            self.mainWindow?.model.refreshLocal()
            // The menu can't say what went wrong; the window does.
            guard case .failure(let error) = result else { return }
            NSLog("TailRemote Direct Network: %@", error.localizedDescription)
            self.showMainWindow(refreshPeers: false)
            self.hubModel?.reveal(.direct)
        }
    }

    @objc private func saveUnlockPassword() {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = Self.tr("Save your Mac password to unlock from your phone",
                                    "保存 Mac 密码，用于手机解锁")
        alert.informativeText = Self.tr(
            "The password stays in this Mac's Keychain and is never sent to the viewing device. After you verify with biometrics or the device password on a phone, tablet or computer you set up, TailRemote types it on the Lock Screen.",
            "密码只保存在这台 Mac 的钥匙串里，不会发到远程设备。在你设置过的手机、平板或电脑上用设备上的生物识别或密码验证后，TailRemote 会在锁屏界面替你输入。")
        let field = NSSecureTextField(frame: NSRect(x: 0, y: 0, width: 260, height: 24))
        alert.accessoryView = field
        alert.addButton(withTitle: Self.tr("Save", "保存"))
        alert.addButton(withTitle: Self.tr("Cancel", "取消"))
        alert.window.initialFirstResponder = field
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        do {
            try host.unlock.savePassword(field.stringValue)
        } catch {
            let fail = NSAlert()
            fail.messageText = Self.tr("Password not saved", "密码没有保存")
            // Only the Keychain's own refusal is a PlatformError here.
            fail.informativeText = error is PlatformError
                ? Self.tr("The password is right, but macOS didn't let TailRemote keep it in the Keychain. Unlock the login keychain in Keychain Access, then try again.",
                          "密码是对的，但 macOS 没让 TailRemote 存进钥匙串。请在“钥匙串访问”里解锁“登录”钥匙串，再试一次。")
                : Self.tr("Check the password for this Mac account and try again.",
                          "请确认这是当前 Mac 账户的密码，再试一次。")
            fail.runModal()
            return
        }
        // Saving the password is only half of it: each phone still has to be
        // set up. The card in the main window says so where it is open.
        guard host.unlock.devices.isEmpty, mainWindow?.window?.isVisible != true else { return }
        let next = NSAlert()
        next.messageText = Self.tr("Password saved. Now set up your phone", "密码已保存，接下来设置手机")
        next.informativeText = Self.tr(
            "Connect from the phone, tap ⋯ and Set up unlock, and check with your fingerprint or face. Then click Allow in the window this Mac shows.",
            "用手机连上这台 Mac，点「⋯」里的「设置解锁」，用指纹或面容验证。然后在这台 Mac 弹出的窗口点「允许」。")
        next.runModal()
    }

    private func askToForgetUnlockPassword() {
        let alert = NSAlert()
        alert.messageText = Self.tr("Turn off unlocking from your phone?", "关闭手机解锁？")
        alert.informativeText = Self.tr(
            "The saved Mac password is removed from the Keychain, and your phone can't unlock this Mac any more. Phones you set up are kept: turn it on again and they work as before.",
            "保存的 Mac 密码会从钥匙串里删掉，手机不能再解锁这台 Mac。设置过的手机会保留，重新开启后照常能用。")
        alert.addButton(withTitle: Self.tr("Turn Off", "关闭"))
        alert.addButton(withTitle: Self.tr("Cancel", "取消"))
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        host.unlock.forgetPassword()
    }

    private func askToRemoveUnlockDevice(_ device: PhoneUnlockState.Device) {
        let remove = { [weak self] in
            NonModalAlert.close(tag: "unlock-allow-" + device.id)
            self?.host.unlock.removeDevice(id: device.id)
        }
        // One that was never allowed can't do anything yet: nothing to lose.
        guard device.approved else { return remove() }
        askToRemove(
            tag: "unlock-remove-" + device.id,
            title: Self.tr("Remove \"\(device.name)\"?", "移除「\(device.name)」？"),
            text: Self.tr("It can no longer unlock this Mac. To use it again, set up unlock on the device once more.",
                          "它不能再解锁这台 Mac。以后想再用，要在那台设备上重新设置解锁。"),
            remove: remove)
    }

    private func askToRemove(tag: String, title: String, text: String, remove: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = text
        alert.addButton(withTitle: Self.tr("Remove", "移除")).hasDestructiveAction = true
        alert.addButton(withTitle: Self.tr("Cancel", "取消"))
        NonModalAlert.present(alert, tag: tag) { if $0 == .alertFirstButtonReturn { remove() } }
    }

    // MARK: - Remote access (native P2P)

    /// An address that was just entered is being tried.
    private var serverCheck: Task<Void, Never>?

    /// For the P2P card of the main window (all but the code on show).
    private func p2pState(_ remote: RemoteConnect) -> P2PState {
        var state = P2PState(available: true)
        if !RemoteSettings.enabled {
            state.link = .off
        } else if RemoteSettings.signalURL == nil {
            state.link = .noServer
        } else {
            switch remote.signalingState {
            case .stopped, .connecting: state.link = .connecting
            case .online: state.link = .online
            case .waiting(_, let error): state.link = .waiting(error: error)
            }
        }
        let server = RemoteSettings.signalURL
        state.server = server.flatMap { url in url.host.map { $0 + (url.port.map { ":\($0)" } ?? "") } }
        state.checkingServer = serverCheck != nil
        state.canDeployServer = SignalServerSetup.folder != nil
        state.canUpdateServer = state.canDeployServer && SignalServerSetup.workerName(of: server) != nil
        state.phones = remote.devices.devices.map { device in
            let session = remote.activeSessions.first { $0.phoneId == device.id && $0.connected }
            let path = session.map(\.path)
            return .init(id: device.id, name: device.name, paired: device.created, lastSeen: device.lastSeen,
                         path: path == "LAN" ? Self.tr("local network", "局域网") : path == "Direct P2P" ? Self.tr("direct", "P2P 直连")
                             : path == "Relay" ? Self.tr("relay", "中转") : path)
        }
        return state
    }

    private func makeP2PHooks(_ remote: RemoteConnect) -> HubViewModel.P2PHooks {
        .init(
            state: { [weak self] in self?.p2pState(remote) ?? P2PState() },
            pairingLink: { [host] in remote.currentPairingLink(macName: host.deviceName) },
            setEnabled: { [weak self] in self?.setRemoteAccess($0) },
            setServer: { [weak self] in self?.setRemoteSignalServer() },
            askToRemove: { [weak self] phone in
                self?.askToRemove(
                    tag: "remote-remove-" + phone.id,
                    title: Self.tr("Remove \"\(phone.name)\"?", "移除「\(phone.name)」？"),
                    text: Self.tr("It is disconnected and can no longer reach this Mac over P2P. To use it again, pair it with a new code.",
                                  "它会立刻断开，不能再用 P2P 连这台 Mac。以后想再用，要重新扫码配对。"),
                    remove: { remote.removeDevice(id: phone.id) })
            },
            serverPrompt: { Self.serverPrompt(updating: nil) },
            copyUpdatePrompt: { [weak self] in self?.copyServerUpdatePrompt() })
    }

    @objc private func toggleRemoteAccess() {
        setRemoteAccess(!RemoteSettings.enabled)
        // On, but nothing to connect to yet: the P2P card says what to do.
        guard RemoteSettings.enabled, RemoteSettings.signalURL == nil else { return }
        showMainWindow(refreshPeers: true)
        hubModel?.reveal(.p2p)
    }

    private func setRemoteAccess(_ on: Bool) {
        RemoteSettings.enabled = on
        remote?.apply()
    }

    private static func serverPrompt(updating worker: String?) -> String? {
        SignalServerSetup.folder.map {
            SignalServerSetup.prompt(folder: $0.path, updating: worker, chinese: AppLanguage.shared.resolvedCode.hasPrefix("zh"))
        }
    }

    private func copyServerUpdatePrompt() {
        guard let worker = SignalServerSetup.workerName(of: RemoteSettings.signalURL),
              let prompt = Self.serverPrompt(updating: worker) else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(prompt, forType: .string)
        let alert = NSAlert()
        alert.messageText = Self.tr("Prompt copied", "提示词已复制")
        alert.informativeText = Self.tr(
            "Paste it to an AI that can run commands on this Mac, such as Claude Code or Codex. It brings the server up to this version of TailRemote. The address stays the same, and your phones stay paired.",
            "粘贴给能在这台 Mac 上运行命令的 AI，比如 Claude Code 或 Codex。它会把服务器更新到和这个 TailRemote 一样的版本，地址不变，手机不用重新配对。")
        NonModalAlert.present(alert, tag: "signal-update-prompt")
    }

    /// Asks for the address, tries it, and only then uses it. `typed` is what
    /// was entered before, when that has to be corrected.
    private func setRemoteSignalServer(_ typed: String? = nil) {
        guard serverCheck == nil else { return }
        NonModalAlert.close(tag: "signal-check")
        NSApp.activate(ignoringOtherApps: true)
        let current = RemoteSettings.signalURL
        let alert = NSAlert()
        alert.messageText = Self.tr("Signaling server address", "信令服务器地址")
        alert.informativeText = Self.tr(
            "The address your AI gave you, or that of a TailRemote signaling server you run or trust. It only helps the phone and this Mac find each other; video and control don't go through it.",
            "填 AI 给你的地址，或你自己运行、信任的 TailRemote 信令服务器。它只帮手机和这台 Mac 找到彼此，画面和操作不经过它。")
            + (current == nil ? "" : "\n\n" + Self.tr(
                "With another address, phones have to be paired and set up for unlocking again.",
                "换成别的地址后，手机要重新扫码配对，手机解锁也要重新设置。"))
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 340, height: 24))
        field.stringValue = typed ?? current?.absoluteString ?? ""
        field.placeholderString = "https://tailremote-signal.example.workers.dev"
        alert.accessoryView = field
        alert.window.initialFirstResponder = field
        alert.addButton(withTitle: Self.tr("Save", "保存"))
        alert.addButton(withTitle: Self.tr("Cancel", "取消"))
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        let text = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return useSignalServer(nil) }
        // A bare host name is what people copy, too.
        guard let url = RemoteSettings.validatedSignalURL(text.contains("://") ? text : "https://" + text) else {
            let bad = NSAlert()
            bad.messageText = Self.tr("That address can't be used", "这个地址不能用")
            bad.informativeText = Self.tr("It has to start with https:// or wss://.", "地址要以 https:// 或 wss:// 开头。")
            bad.runModal()
            return setRemoteSignalServer(text)
        }
        serverCheck = Task { [weak self] in
            let result = await SignalServerSetup.check(url)
            guard let self else { return }
            self.serverCheck = nil
            self.hubModel?.refreshP2P()
            if result == .ok { self.useSignalServer(url) } else { self.askAboutSignalServer(url, typed: text, result) }
        }
        hubModel?.refreshP2P()
    }

    private func askAboutSignalServer(_ url: URL, typed: String, _ result: SignalServerSetup.CheckResult) {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        if case .unreachable(let error) = result {
            alert.messageText = Self.tr("Can't reach this server", "连不上这个服务器")
            alert.informativeText = Self.tr(
                "Check the address and this Mac's network. A server that was just deployed can take a few minutes.",
                "请检查地址和这台 Mac 的网络。刚部署好的服务器可能要等几分钟。") + "\n\n" + error
        } else {
            alert.messageText = Self.tr("There is no TailRemote signaling server at this address", "这个地址上没有 TailRemote 信令服务器")
            alert.informativeText = Self.tr(
                "Something else answers there. Check that the address is complete and has no typing mistake.",
                "那里有别的服务在回应。请检查地址有没有写全、写错。")
        }
        alert.addButton(withTitle: Self.tr("Change Address", "修改地址"))
        alert.addButton(withTitle: Self.tr("Use Anyway", "仍然使用"))
        alert.addButton(withTitle: Self.tr("Cancel", "取消"))
        NonModalAlert.present(alert, tag: "signal-check") { [weak self] response in
            switch response {
            case .alertFirstButtonReturn: self?.setRemoteSignalServer(typed)
            case .alertSecondButtonReturn: self?.useSignalServer(url)
            default: break
            }
        }
    }

    private func useSignalServer(_ url: URL?) {
        RemoteSettings.signalURL = url
        remote?.stop()
        remote?.apply()
    }

    /// The code is on the P2P card of the main window.
    @objc private func connectRemotePhone() {
        showMainWindow(refreshPeers: true)
        hubModel?.reveal(.p2p)
    }

    private func askToPairRemotePhone(_ name: String, requestID: String, _ completion: @escaping (Bool) -> Void) {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = Self.tr("Allow \"\(name)\" to control this Mac remotely?", "允许「\(name)」远程控制这台 Mac 吗？")
        alert.informativeText = Self.tr(
            "A phone just scanned this Mac's pairing code. Once allowed, it can see the screen and control this Mac from anywhere. If you didn't just scan the code, deny it.",
            "刚有一台手机扫了这台 Mac 的配对码。允许后，它在任何地方都能看到屏幕并控制这台 Mac。如果不是你刚扫的，请点拒绝。")
        alert.addButton(withTitle: Self.tr("Deny", "拒绝"))
        alert.addButton(withTitle: Self.tr("Allow", "允许"))
        // One alert per request (a tag shared between requests would leave a
        // second request without an answer).
        let tag = "remote-pair-allow-" + requestID
        NonModalAlert.present(alert, tag: tag) { response in
            completion(response == .alertSecondButtonReturn)
        }
        let shown = NonModalAlert.isShowing(tag: tag)
        remoteLog.info("pairing prompt for \(name, privacy: .private) shown: \(shown, privacy: .public)")
    }

    /// Asks the person at the Mac whether a device that just set up passkey
    /// unlock may unlock this Mac. Deny is the default button.
    private func askToAllowUnlockDevice(_ device: PlatformUnlock.Device) {
        let alert = NSAlert()
        alert.alertStyle = .warning
        alert.messageText = Self.tr("Allow \"\(device.name)\" to unlock this Mac?", "允许「\(device.name)」解锁这台 Mac 吗？")
        alert.informativeText = Self.tr(
            "This device just set up passkey unlock. Once allowed, it can unlock this Mac with its Face ID, fingerprint or device passcode. If you don't recognize it, deny it.",
            "这台设备刚设置了通行密钥解锁。允许后，它用自己的面容、指纹或设备密码验证，就能解锁这台 Mac。不认识的话请点拒绝。")
        alert.addButton(withTitle: Self.tr("Deny", "拒绝"))
        alert.addButton(withTitle: Self.tr("Allow", "允许"))
        let id = device.id
        NonModalAlert.present(alert, tag: "unlock-allow-" + id) { [weak self] response in
            guard let self else { return }
            // Still waiting? (It may have been handled in the window meanwhile.)
            guard self.host.unlock.devices.contains(where: { $0.id == id && !$0.isApproved }) else { return }
            switch response {
            case .alertSecondButtonReturn: self.host.unlock.approveDevice(id: id)
            case .alertFirstButtonReturn: self.host.unlock.removeDevice(id: id)
            default: break  // closed: keep waiting, ask again after the next unlock
            }
        }
    }

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let title = startupError ?? (host.access == nil
            ? AppLanguage.t("menu.local")
            : AppLanguage.t("menu.connected", ["count": "\(host.media.sessionCount)"]))
        menu.addItem(withTitle: title, action: nil, keyEquivalent: "")
        if startupError == nil, let status = viewerStatus() {
            menu.addItem(withTitle: status, action: nil, keyEquivalent: "")
        }
        if host.isInUse {
            let item = menu.addItem(withTitle: Self.tr("Disconnect and Give This Mac Back", "断开并交还这台 Mac"),
                                    action: #selector(takeMacBack), keyEquivalent: "\u{1b}")
            // Works anywhere, not only with the menu open (see onKey above).
            item.keyEquivalentModifierMask = [.control, .option, .command]
            item.target = self
            item.toolTip = Self.tr("Turns the screen back on and puts windows and displays back.",
                                   "重新点亮屏幕，窗口和显示器恢复原样。")
        }
        menu.addItem(.separator())
        for item in Self.fileItems(for: host.fileViewer, batches: host.sentFiles.batches, target: self) { menu.addItem(item) }
        menu.addItem(.separator())
        for item in makePeerItems() {
            menu.addItem(item)
        }
        menu.addItem(.separator())
        menu.addItem(withTitle: AppLanguage.t("menu.open"), action: #selector(openMainWindow), keyEquivalent: ",").target = self
        menu.addItem(.separator())
        for item in makeSwitchItems() { menu.addItem(item) }
        menu.addItem(.separator())
        if startupError == nil, host.networkError != nil || (host.access == nil && host.directConfig.enabled) {
            menu.addItem(withTitle: AppLanguage.t("menu.connectTailscale"), action: #selector(connectAgain), keyEquivalent: "").target = self
        }
        if let server { addTrustedDevices(to: menu, server: server) }
        let updateTitle: String?
        switch updater.state {
        case .available(let release):
            updateTitle = AppLanguage.t("menu.updateAvailable", ["version": release.version])
        case .downloading(let version, let progress):
            updateTitle = AppLanguage.t("update.downloading", ["version": version, "pct": "\(Int(progress * 100))"])
        case .verifying:
            updateTitle = AppLanguage.t("update.verifying")
        case .installing:
            updateTitle = AppLanguage.t("update.installing")
        case .idle, .checking, .error:
            updateTitle = nil
        }
        if let updateTitle {
            menu.addItem(withTitle: updateTitle, action: #selector(checkForUpdates), keyEquivalent: "").target = self
        }
        if menu.items.last?.isSeparatorItem == false { menu.addItem(.separator()) }
        menu.addItem(withTitle: AppLanguage.t("menu.trayQuit"), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    }

    /// What a phone is doing with this Mac right now, or nil when nothing.
    /// Also without Tailscale, where the first menu line only says "local".
    private func viewerStatus() -> String? {
        let count = host.media.deviceCount
        if let name = host.media.operatorName {
            return Self.tr("\(count) devices are viewing this Mac, \(name) operates it", "\(count) 台设备正在使用这台 Mac，由「\(name)」操作")
        }
        if count > 0 {
            return Self.tr(count == 1 ? "1 device is viewing this Mac" : "\(count) devices are viewing this Mac",
                           "\(count) 台设备正在使用这台 Mac")
        }
        if host.backgroundHoldTask != nil {
            return Self.tr("Waiting for the phone to come back", "手机暂时离开，正在等它回来")
        }
        return nil
    }

    @objc private func takeMacBack() { host.takeBackFromMacKeyboard() }

    // MARK: Files to the viewer (see PlatformSentFiles)

    private static let fileItemTag = 101

    /// "Send Files to …", and what became of the ones sent lately.
    static func fileItems(for viewer: PlatformSentFiles.Viewer?, batches: [PlatformSentFiles.Batch], target: AppDelegate?) -> [NSMenuItem] {
        // Without a name the title stays general, so the quotes are for names only.
        let name = viewer?.name ?? ""
        let send = NSMenuItem(title: name.isEmpty ? tr("Send Files to the Remote Device…", "发送文件到远程设备…")
                                  : tr("Send Files to \(name)…", "发送文件到「\(name)」…"),
                              action: viewer == nil ? nil : #selector(chooseFilesToSend), keyEquivalent: "")
        send.target = target
        send.isEnabled = viewer != nil
        send.toolTip = viewer == nil
            ? tr("Connect from your phone or computer first.", "先用手机或电脑连上这台 Mac。")
            : tr("You can also drop files on this icon in the menu bar.", "也可以把文件直接拖到菜单栏的图标上。")
        return [send] + batches.map { sentItem($0, target: target) }
    }

    private static func sentItem(_ batch: PlatformSentFiles.Batch, target: AppDelegate?) -> NSMenuItem {
        let item = NSMenuItem(title: sentTitle(batch), action: nil, keyEquivalent: "")
        item.tag = fileItemTag
        item.representedObject = batch.id
        item.indentationLevel = 1
        if batch.isOpen {
            let stop = NSMenuItem(title: tr("Cancel Sending", "取消发送"), action: #selector(cancelSending(_:)), keyEquivalent: "")
            stop.target = target
            stop.representedObject = batch.id
            item.submenu = NSMenu()
            item.submenu?.addItem(stop)
        }
        return item
    }

    static func sentTitle(_ batch: PlatformSentFiles.Batch) -> String {
        let what = batch.files.count == 1 ? batch.files[0].file.name
            : tr("\(batch.files.count) files", "\(batch.files.count) 个文件")
        switch batch.state {
        case .waiting: return tr("\(what): waiting for Save on the device", "\(what)：等对方点「保存」")
        case .sending: return tr("\(what): \(Int(batch.progress * 100))% sent", "\(what)：已发送 \(Int(batch.progress * 100))%")
        case .saved: return tr("\(what): sent", "\(what)：已发送")
        case .declined: return tr("\(what): not saved on the device", "\(what)：对方没有保存")
        }
    }

    /// The progress goes on while the menu is open.
    private func updateSentItems() {
        guard let menu = openMenu else { return }
        for item in menu.items where item.tag == Self.fileItemTag {
            guard let batch = host.sentFiles.batches.first(where: { $0.id == item.representedObject as? String }) else {
                menu.removeItem(item)
                continue
            }
            item.title = Self.sentTitle(batch)
            if !batch.isOpen { item.submenu = nil }
        }
    }

    @objc private func cancelSending(_ sender: NSMenuItem) {
        if let id = sender.representedObject as? String { host.withdrawFiles(id) }
    }

    @objc private func chooseFilesToSend() {
        NSApp.activate(ignoringOtherApps: true)
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.message = Self.tr("Choose the files to send. The device shows them with a Save button.",
                                "选择要发送的文件。对方设备上会出现「保存」按钮。")
        panel.prompt = Self.tr("Send", "发送")
        panel.begin { [weak self] response in
            MainActor.assumeIsolated {
                guard response == .OK else { return }
                self?.sendFiles(panel.urls)
            }
        }
    }

    func sendFiles(_ urls: [URL]) {
        guard !urls.isEmpty else { return }
        guard let refused = host.sendFiles(urls) else {
            let alert = NSAlert()
            alert.messageText = Self.tr("No device is connected", "现在没有设备连着这台 Mac")
            alert.informativeText = Self.tr("Connect from your phone or computer, then send the files again.",
                                            "先用手机或电脑连上，再发送文件。")
            return NonModalAlert.present(alert, tag: "send-files")
        }
        guard let text = Self.refusedText(refused) else { return }
        let alert = NSAlert()
        alert.messageText = Self.tr("Some files were not sent", "有些文件没有发送")
        alert.informativeText = text
        NonModalAlert.present(alert, tag: "send-files")
    }

    static func refusedText(_ refused: PlatformSentFiles.Refused) -> String? {
        guard !refused.isEmpty else { return nil }
        let list = { (names: [String]) in names.prefix(5).joined(separator: tr(", ", "、")) + (names.count > 5 ? "…" : "") }
        var lines: [String] = []
        if !refused.folders.isEmpty {
            lines.append(tr("Folders can't be sent yet. Compress them first: ", "还不能发送文件夹，请先压缩：") + list(refused.folders))
        }
        if !refused.tooBig.isEmpty {
            lines.append(tr("Over 500 MB, too big for this connection: ", "超过 500 MB，这种连接方式传不了：") + list(refused.tooBig))
        }
        if !refused.unreadable.isEmpty {
            lines.append(tr("Couldn't be read: ", "读不到：") + list(refused.unreadable))
        }
        if refused.tooMany {
            lines.append(tr("Only the first \(PlatformSentFiles.maxFiles) files were sent.", "一次最多发送 \(PlatformSentFiles.maxFiles) 个，后面的没有发送。"))
        }
        return lines.joined(separator: "\n\n")
    }

    @objc private func checkForUpdates() {
        showMainWindow(refreshPeers: false)
        switch updater.state {
        case .available(let release):
            updater.presentAvailableUpdate(release)
        case .idle, .error:
            updater.checkForUpdates(manual: true)
        case .checking, .downloading, .verifying, .installing:
            break
        }
    }
    func menuWillOpen(_ menu: NSMenu) {
        menuDiscoveryGen &+= 1
        openMenu = menu
        guard wantsTailscalePolling else {
            if peers.isEmpty { discoveryMessage = host.networkError ?? AppLanguage.t("menu.noPeers"); updatePeerItemsInPlace(in: menu) }
            return
        }
        let gen = menuDiscoveryGen
        PeerDiscovery.discover(recent: recent) { [weak self] result in
            DispatchQueue.main.async {
                guard let self, let menu = self.openMenu, self.menuDiscoveryGen == gen else { return }
                switch result {
                case .success(let found):
                    self.peers = found
                    self.discoveryMessage = AppLanguage.t("menu.noPeers")
                    self.updatePeerItemsInPlace(in: menu)
                case .failure(let error):
                    self.clearPeers(error)
                }
            }
        }
    }

    func menuDidClose(_ menu: NSMenu) {
        menuDiscoveryGen &+= 1
        if openMenu === menu { openMenu = nil }
    }

    @objc private func openDesktop(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        openPeer(id: id, fallbackTitle: sender.title)
    }

    nonisolated static let chromiumAppModeBundleIDs: [String] = [
        "com.google.Chrome",
        "com.google.Chrome.beta",
        "com.google.Chrome.dev",
        "com.google.Chrome.canary",
        "com.microsoft.edgemac",
        "com.microsoft.edgemac.Beta",
        "com.microsoft.edgemac.Dev",
        "com.microsoft.edgemac.Canary",
        "com.brave.Browser",
        "com.brave.Browser.beta",
        "com.brave.Browser.nightly",
        "org.chromium.Chromium",
        "net.imput.helium",
        "com.vivaldi.Vivaldi",
        "com.vivaldi.Vivaldi.snapshot"
    ]

    nonisolated static func isRecognizedChromiumAppModeBundleID(_ bundleID: String) -> Bool {
        let lower = bundleID.lowercased()
        return chromiumAppModeBundleIDs.contains { $0.lowercased() == lower }
    }

    nonisolated static func resolveViewerAppModeTarget(
        for url: URL,
        appURLForBundleID: (String) -> URL? = { NSWorkspace.shared.urlForApplication(withBundleIdentifier: $0) },
        defaultAppURL: (URL) -> URL? = { NSWorkspace.shared.urlForApplication(toOpen: $0) },
        bundleIDForAppURL: (URL) -> String? = { Bundle(url: $0)?.bundleIdentifier }
    ) -> (appURL: URL, bundleID: String)? {
        if let appURL = defaultAppURL(url),
           let bundleID = bundleIDForAppURL(appURL),
           isRecognizedChromiumAppModeBundleID(bundleID) {
            return (appURL, bundleID)
        }
        for candidateID in chromiumAppModeBundleIDs {
            if let appURL = appURLForBundleID(candidateID),
               let resolvedID = bundleIDForAppURL(appURL),
               isRecognizedChromiumAppModeBundleID(resolvedID) {
                return (appURL, resolvedID)
            }
        }
        return nil
    }

    private static let windowMenuTitles = [
        "Window", "窗口", "視窗", "ウィンドウ", "윈도우",
        "Fenster", "Fenêtre", "Ventana", "Finestra", "Janela",
        "Окно", "Okno", "Venster", "Fönster", "Vindue", "Ikkuna", "Pencere"
    ]

    private static func axString(_ el: AXUIElement, _ attr: String) -> String? {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success else { return nil }
        return ref as? String
    }

    private static func axElements(_ el: AXUIElement, _ attr: String) -> [AXUIElement]? {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, attr as CFString, &ref) == .success else { return nil }
        return ref as? [AXUIElement]
    }

    private static func matchesViewerTitle(_ title: String, prefixes: [String]) -> Bool {
        let lower = title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard lower.contains("tailremote") else { return false }
        return prefixes.contains { lower.hasPrefix($0) }
    }

    private func focusViewerWindowViaWindowMenu(axApp: AXUIElement, app: NSRunningApplication, prefixes: [String]) -> Bool {
        var menuBarRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(axApp, kAXMenuBarAttribute as CFString, &menuBarRef) == .success,
              let menuBarRef,
              let barItems = Self.axElements(menuBarRef as! AXUIElement, kAXChildrenAttribute),
              !barItems.isEmpty else { return false }

        let windowBarItem = barItems.first { item in
            Self.axString(item, kAXTitleAttribute).map { Self.windowMenuTitles.contains($0) } ?? false
        } ?? (barItems.count >= 2 ? barItems[barItems.count - 2] : nil)
        guard let windowBarItem,
              let windowMenu = Self.axElements(windowBarItem, kAXChildrenAttribute)?.first,
              let menuItems = Self.axElements(windowMenu, kAXChildrenAttribute) else { return false }

        for item in menuItems {
            guard let title = Self.axString(item, kAXTitleAttribute),
                  Self.matchesViewerTitle(title, prefixes: prefixes) else { continue }
            if let children = Self.axElements(item, kAXChildrenAttribute), !children.isEmpty { continue }
            if AXUIElementPerformAction(item, kAXPressAction as CFString) == .success {
                app.activate(options: [.activateIgnoringOtherApps])
                return true
            }
        }
        return false
    }

    private func focusExistingViewerWindow(peerName: String, host: String?) -> Bool {
        guard AXIsProcessTrusted() else { return false }
        let prefixes = [peerName, host]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .map { $0.lowercased() + " \u{00B7}" }
        guard !prefixes.isEmpty else { return false }
        for app in NSWorkspace.shared.runningApplications {
            guard let bid = app.bundleIdentifier,
                  Self.isRecognizedChromiumAppModeBundleID(bid) || bid == "com.apple.Safari" else { continue }
            // A browser that hangs would otherwise hold up the menu for the
            // system's own six seconds, once per question.
            let axApp = AXUIElementCreateApplication(app.processIdentifier)
            AXUIElementSetMessagingTimeout(axApp, 0.25)
            if let windows = Self.axElements(axApp, kAXWindowsAttribute) {
                for window in windows {
                    AXUIElementSetMessagingTimeout(window, 0.25)
                    guard let title = Self.axString(window, kAXTitleAttribute),
                          Self.matchesViewerTitle(title, prefixes: prefixes) else { continue }
                    var minRef: CFTypeRef?
                    if AXUIElementCopyAttributeValue(window, kAXMinimizedAttribute as CFString, &minRef) == .success,
                       (minRef as? Bool) == true {
                        _ = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
                    }
                    _ = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
                    app.activate(options: [.activateIgnoringOtherApps])
                    return true
                }
            }
            // Check the app's Window menu for windows in fullscreen Spaces.
            if focusViewerWindowViaWindowMenu(axApp: axApp, app: app, prefixes: prefixes) {
                return true
            }
        }
        return false
    }

    private var openingPeerIDs: [String] = [] {
        didSet { hubModel?.connectingPeerIDs = openingPeerIDs }
    }
    private weak var hubModel: HubViewModel?

    private func openViewerURL(
        _ url: URL,
        peerName: String,
        completion: @escaping @MainActor ((opened: Bool, focusedExisting: Bool)) -> Void
    ) {
        if focusExistingViewerWindow(peerName: peerName, host: url.host) {
            completion((true, true))
            return
        }
        if let target = Self.resolveViewerAppModeTarget(for: url),
           let bundle = Bundle(url: target.appURL) {
            let isRunning = !NSRunningApplication.runningApplications(withBundleIdentifier: target.bundleID).isEmpty
            if isRunning, let executable = bundle.executableURL {
                let proc = Process()
                proc.executableURL = executable
                proc.arguments = ["--app=\(url.absoluteString)"]
                proc.standardOutput = FileHandle.nullDevice
                proc.standardError = FileHandle.nullDevice
                if (try? proc.run()) != nil {
                    completion((true, false))
                    return
                }
            } else {
                let config = NSWorkspace.OpenConfiguration()
                config.arguments = ["--app=\(url.absoluteString)"]
                config.activates = true
                NSWorkspace.shared.openApplication(at: target.appURL, configuration: config) { app, _ in
                    DispatchQueue.main.async {
                        if app != nil {
                            completion((true, false))
                        } else {
                            completion((NSWorkspace.shared.open(url), false))
                        }
                    }
                }
                return
            }
        }
        completion((NSWorkspace.shared.open(url), false))
    }

    private func openPeer(id: String, fallbackTitle: String) {
        guard !openingPeerIDs.contains(id) else { return }
        openingPeerIDs.append(id)
        let presentError: @MainActor (Error) -> Void = { [weak self] error in
            guard let self else { return }
            self.openingPeerIDs.removeAll { $0 == id }
            NonModalAlert.presentError(
                tag: "open-peer-failed",
                title: AppLanguage.t("alert.openFailed", ["name": fallbackTitle]),
                summary: AppLanguage.t("alert.checkTailscale"),
                context: "Open remote desktop (\(fallbackTitle))",
                rawError: error.localizedDescription,
                status: "peer=\(fallbackTitle), tailscaleConnected=\(self.host.access != nil), networkError=\(self.host.networkError ?? "none")"
            )
        }
        TSAccess.peers { [weak self] result in
            DispatchQueue.main.async {
                guard let self else { return }
                switch result {
                case .failure(let error):
                    presentError(error)
                case .success(let nodes):
                    guard let node = nodes.first(where: { $0.ID == id && $0.Online }),
                          let url = node.url else {
                        presentError(CocoaError(.fileNoSuchFile))
                        return
                    }
                    let matchedPeer = self.peers.first { $0.id == id }
                    let peerName = matchedPeer?.name ?? fallbackTitle
                    self.openViewerURL(url, peerName: peerName) { [weak self] openResult in
                        guard let self else { return }
                        guard openResult.opened else {
                            self.openingPeerIDs.removeAll { $0 == id }
                            return
                        }
                        self.recent[id] = matchedPeer?.hostName ?? ""
                        self.hubModel?.setPeerViewing(id: id, viewing: true)
                        let cooldown: TimeInterval = openResult.focusedExisting ? 0.5 : 3.0
                        DispatchQueue.main.asyncAfter(deadline: .now() + cooldown) { [weak self] in
                            PeerDiscovery.probeViewing(url: url) { actual in
                                DispatchQueue.main.async {
                                    guard let self else { return }
                                    if let actual {
                                        self.hubModel?.setPeerViewing(id: id, viewing: actual)
                                    }
                                    self.openingPeerIDs.removeAll { $0 == id }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    @objc func openMainWindow() {
        showMainWindow(refreshPeers: true)
    }

    func showMainWindow(refreshPeers: Bool, initialStatus: PlatformStatusCache.Snapshot? = nil) {
        if mainWindow == nil {
            let model = HubViewModel(
                host: host,
                updater: updater,
                initialStatus: initialStatus,
                onSyncTailnet: { [weak self] done in
                    Task {
                        await self?.syncTailnetStatus()
                        done()
                    }
                },
                onOpenPeer: { [weak self] peer in self?.openPeer(id: peer.id, fallbackTitle: peer.name) },
                onPeersUpdated: { [weak self] found in
                    self?.peers = found
                    self?.discoveryMessage = AppLanguage.t("menu.noPeers")
                },
                readRecent: { [weak self] in self?.recent ?? [:] }
            )
            model.connectingPeerIDs = openingPeerIDs
            model.askToSwitchPhoneUnlock = { [weak self] in self?.askToSwitchPhoneUnlock($0) }
            model.askToSwitchLoginWindow = { [weak self] in self?.switchLoginWindow($0) }
            model.askToRemoveUnlockDevice = { [weak self] in self?.askToRemoveUnlockDevice($0) }
            if let remote { model.p2pHooks = makeP2PHooks(remote) }
            hubModel = model
            mainWindow = MainWindowController(model: model)
        }
        mainWindow?.show(refreshPeers: refreshPeers)
    }

    @objc private func connectAgain() { Task { await connectTailnet() } }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        openMainWindow()
        return false
    }

    private static func makeStatusBarIcon() -> NSImage {
        let image = NSImage(size: NSSize(width: 18, height: 18), flipped: true) { _ in
            guard let ctx = NSGraphicsContext.current?.cgContext else { return false }
            NSColor.black.setFill()
            NSColor.black.setStroke()
            // Map official TailRemote icon geometry (combined bbox x:245.2..799, y:294.4..785)
            // cleanly into an 18x18pt monochrome menu bar template icon.
            let scale: CGFloat = 16.0 / 554.0
            let tx: CGFloat = 1.0 - 245.2 * scale
            let ty: CGFloat = (18.0 - 491.0 * scale) * 0.5 - 294.4 * scale

            // Open screen bezel
            ctx.saveGState()
            ctx.translateBy(x: tx, y: ty)
            ctx.scaleBy(x: scale, y: scale)
            ctx.translateBy(x: 40.96, y: 39.56)
            ctx.scaleBy(x: 0.92, y: 0.92)
            let bezel = CGMutablePath()
            bezel.move(to: CGPoint(x: 326, y: 277))
            bezel.addLine(to: CGPoint(x: 698, y: 277))
            bezel.addCurve(to: CGPoint(x: 802, y: 380), control1: CGPoint(x: 766, y: 277), control2: CGPoint(x: 802, y: 312))
            bezel.addLine(to: CGPoint(x: 802, y: 564.2))
            bezel.addCurve(to: CGPoint(x: 777, y: 589.14), control1: CGPoint(x: 802, y: 582.8), control2: CGPoint(x: 792.2, y: 594.6))
            bezel.addCurve(to: CGPoint(x: 754, y: 562.2), control1: CGPoint(x: 761.7, y: 583.65), control2: CGPoint(x: 754, y: 578.8))
            bezel.addLine(to: CGPoint(x: 754, y: 382))
            bezel.addCurve(to: CGPoint(x: 697, y: 325), control1: CGPoint(x: 754, y: 347), control2: CGPoint(x: 733, y: 325))
            bezel.addLine(to: CGPoint(x: 327, y: 325))
            bezel.addCurve(to: CGPoint(x: 270, y: 382), control1: CGPoint(x: 291, y: 325), control2: CGPoint(x: 270, y: 347))
            bezel.addLine(to: CGPoint(x: 270, y: 607))
            bezel.addCurve(to: CGPoint(x: 327, y: 664), control1: CGPoint(x: 270, y: 642), control2: CGPoint(x: 291, y: 664))
            bezel.addLine(to: CGPoint(x: 534.8, y: 664))
            bezel.addCurve(to: CGPoint(x: 557.6, y: 687), control1: CGPoint(x: 547.5, y: 664), control2: CGPoint(x: 553.4, y: 671.9))
            bezel.addCurve(to: CGPoint(x: 536.6, y: 712), control1: CGPoint(x: 561.7, y: 701.75), control2: CGPoint(x: 552.7, y: 712))
            bezel.addLine(to: CGPoint(x: 326, y: 712))
            bezel.addCurve(to: CGPoint(x: 222, y: 607), control1: CGPoint(x: 255, y: 712), control2: CGPoint(x: 222, y: 678))
            bezel.addLine(to: CGPoint(x: 222, y: 382))
            bezel.addCurve(to: CGPoint(x: 326, y: 277), control1: CGPoint(x: 222, y: 312), control2: CGPoint(x: 256, y: 277))
            bezel.closeSubpath()
            ctx.addPath(bezel)
            ctx.fillPath()

            // Minimalist smiling face inside screen
            ctx.setLineCap(.round)
            let eyes = CGMutablePath()
            eyes.move(to: CGPoint(x: 374, y: 474))
            eyes.addLine(to: CGPoint(x: 374, y: 482))
            eyes.move(to: CGPoint(x: 634, y: 474))
            eyes.addLine(to: CGPoint(x: 634, y: 482))
            ctx.setLineWidth(38)
            ctx.addPath(eyes)
            ctx.strokePath()

            let smile = CGMutablePath()
            smile.move(to: CGPoint(x: 468, y: 506))
            smile.addQuadCurve(to: CGPoint(x: 540, y: 506), control: CGPoint(x: 504, y: 548))
            ctx.setLineWidth(28)
            ctx.addPath(smile)
            ctx.strokePath()
            ctx.restoreGState()

            // Angled pointer
            ctx.saveGState()
            ctx.translateBy(x: tx, y: ty)
            ctx.scaleBy(x: scale, y: scale)
            ctx.translateBy(x: 10, y: 9)
            let pointer = CGMutablePath()
            pointer.move(to: CGPoint(x: 566, y: 580))
            pointer.addCurve(to: CGPoint(x: 588, y: 559), control1: CGPoint(x: 559, y: 559), control2: CGPoint(x: 569, y: 552))
            pointer.addLine(to: CGPoint(x: 772, y: 625))
            pointer.addCurve(to: CGPoint(x: 772, y: 656), control1: CGPoint(x: 793, y: 632), control2: CGPoint(x: 789, y: 652))
            pointer.addLine(to: CGPoint(x: 723, y: 669))
            pointer.addLine(to: CGPoint(x: 766, y: 718))
            pointer.addCurve(to: CGPoint(x: 762, y: 766), control1: CGPoint(x: 781, y: 735), control2: CGPoint(x: 779, y: 753))
            pointer.addCurve(to: CGPoint(x: 715, y: 763), control1: CGPoint(x: 747, y: 778), control2: CGPoint(x: 726, y: 776))
            pointer.addLine(to: CGPoint(x: 666, y: 706))
            pointer.addLine(to: CGPoint(x: 642, y: 747))
            pointer.addCurve(to: CGPoint(x: 612, y: 745), control1: CGPoint(x: 633, y: 763), control2: CGPoint(x: 617, y: 761))
            pointer.closeSubpath()
            ctx.addPath(pointer)
            ctx.fillPath()
            ctx.restoreGState()
            return true
        }
        image.isTemplate = true
        image.accessibilityDescription = "TailRemote"
        return image
    }
}

// MARK: - Files dropped on the menu bar icon

/// The icon's window hands these on to its delegate.
extension AppDelegate: NSWindowDelegate, NSDraggingDestination {
    private static func files(_ info: NSDraggingInfo) -> [URL] {
        info.draggingPasteboard.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL] ?? []
    }

    func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        guard !Self.files(sender).isEmpty, sender.draggingSourceOperationMask.contains(.copy) else { return [] }
        statusItem.button?.highlight(true)
        return .copy
    }

    func draggingExited(_ sender: NSDraggingInfo?) { statusItem.button?.highlight(false) }
    func draggingEnded(_ sender: NSDraggingInfo) { statusItem.button?.highlight(false) }

    func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        let urls = Self.files(sender)
        guard !urls.isEmpty else { return false }
        // After the drag is over: a question here would hold up the app the
        // files come from.
        DispatchQueue.main.async { [weak self] in self?.sendFiles(urls) }
        return true
    }
}
