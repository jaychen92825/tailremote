import AppKit
import Carbon
import Network

@main
@MainActor
enum TailRemoteApp {
    static func main() {
        if CommandLine.arguments.contains("--daemon") {
            PrivilegedInputDaemon.run()
        }
        if TailRemoteCLI.shouldHandle(CommandLine.arguments) {
            TailRemoteCLI.run(CommandLine.arguments)
        }
        if CommandLine.arguments.count == 1 {
            TailRemoteCLI.activateExistingIfRunning()
        }
        PlatformStatusCache.shared.invalidate()
        let app = NSApplication.shared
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
        // The Remote unlock checkbox in the main window.
        host.unlock.onSwitch = { [weak self] in
            PlatformStatusCache.shared.invalidate()
            self?.mainWindow?.model.refreshLocal()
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

        let resources = Bundle.main.resourceURL!.appendingPathComponent("Web")
        let transfer = host.transfer
        server = HostHTTPServer(
            webRoot: resources,
            port: serverPort,
            handler: { [host] request in
                await host.handle(request)
            },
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
                    guard let entry = host.transfer.download(for: token) else { return nil }
                    return (entry.url, entry.name)
                }
            },
            localKeyURL: localKeyURL
        )
        if !uiTestMode, let server {
            let remote = RemoteConnect(dispatch: { request in await server.tunnelResponse(request) })
            remote.onPairingRequest = { [weak self] name, requestID, completion in
                guard let self else { return completion(false) }
                self.askToPairRemotePhone(name, requestID: requestID, completion)
            }
            remote.onRevoked = { [host] phoneID in host.media.endRemoteViewers(phoneID: phoneID) }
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
                    catch { self.host.displayError = error.localizedDescription }
                    // Windows it had moved go back too, unless the phone is
                    // here again before the usual wait is over.
                    self.host.windows.pruneQuitApps()
                    if self.host.media.sessionCount == 0, !self.host.windows.placements.isEmpty {
                        self.host.scheduleDropRestore()
                    }
                    self.mainWindow?.model.refreshLocal()
                }
                self.updater.startAutomaticChecks()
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

    private var logTailnetErrors = false
    private lazy var tailnetRecovery = TailnetRecoveryController(
        sync: { [weak self] in
            guard let self else { return true }
            return await self.executeTailnetSync(logErrors: self.logTailnetErrors)
        }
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
            await server.setRemoteURL(access.url)
            host.access = access
            host.networkError = access.online ? nil : TSAccess.AccessError.reconnecting.errorDescription
        } catch is CancellationError {
            return isTailnetOnline
        } catch {
            guard !Task.isCancelled else { return isTailnetOnline }
            if TSAccess.preservesRemoteOriginOnError(error) {
                await server.markRemoteUnavailable()
            } else {
                await server.setRemoteURL(nil)
            }
            host.access = nil
            host.networkError = error.localizedDescription
            if logErrors {
                NSLog("TailRemote Tailscale: %@", error.localizedDescription)
            }
        }
        mainWindow?.model.refreshLocal()
        return isTailnetOnline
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

    private func makeUnlockMenuItem() -> NSMenuItem {
        let item = NSMenuItem(title: Self.tr("Passkey Unlock", "通行密钥解锁"), action: nil, keyEquivalent: "")
        let sub = NSMenu()
        let saved = host.unlock.passwordSaved
        sub.addItem(withTitle: saved
                    ? Self.tr("Change Saved Mac Password…", "更改保存的 Mac 密码…")
                    : Self.tr("Turn On: Save Mac Password…", "开启：保存 Mac 密码…"),
                    action: #selector(saveUnlockPassword), keyEquivalent: "").target = self
        if saved {
            sub.addItem(withTitle: Self.tr("Forget Saved Password", "忘记保存的密码"),
                        action: #selector(forgetUnlockPassword), keyEquivalent: "").target = self
        }
        // Each device: allow it (while it waits) or remove it.
        if !host.unlock.devices.isEmpty {
            sub.addItem(.separator())
            for device in host.unlock.devices {
                let title = device.isApproved ? device.name : device.name + Self.tr(" (waiting)", "（等待允许）")
                let deviceItem = NSMenuItem(title: title, action: nil, keyEquivalent: "")
                let actions = NSMenu()
                if !device.isApproved {
                    let allow = actions.addItem(withTitle: Self.tr("Allow", "允许"), action: #selector(allowUnlockDevice(_:)), keyEquivalent: "")
                    allow.target = self
                    allow.representedObject = device.id
                }
                let removeOne = actions.addItem(withTitle: Self.tr("Remove", "移除"), action: #selector(removeUnlockDevice(_:)), keyEquivalent: "")
                removeOne.target = self
                removeOne.representedObject = device.id
                deviceItem.submenu = actions
                sub.addItem(deviceItem)
            }
            sub.addItem(.separator())
        }
        let count = host.unlock.devices.count
        let remove = sub.addItem(withTitle: Self.tr("Remove All Unlock Devices (\(count))", "移除所有解锁设备（\(count)）"),
                                 action: count > 0 ? #selector(removeUnlockDevices) : nil, keyEquivalent: "")
        remove.target = self
        item.submenu = sub
        return item
    }

    @objc private func saveUnlockPassword() {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = Self.tr("Save your Mac password for passkey unlock",
                                    "保存 Mac 密码，用于通行密钥解锁")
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
        // set up, which nothing on the Mac said.
        guard host.unlock.devices.isEmpty else { return }
        let next = NSAlert()
        next.messageText = Self.tr("Password saved. Now set up your phone", "密码已保存，接下来设置手机")
        next.informativeText = Self.tr(
            "Connect from the phone, tap ⋯ and Set up unlock, and check with your fingerprint or face. Then click Allow in the window this Mac shows.",
            "用手机连上这台 Mac，点「⋯」里的「设置解锁」，用指纹或面容验证。然后在这台 Mac 弹出的窗口点「允许」。")
        next.runModal()
    }

    @objc private func forgetUnlockPassword() {
        host.unlock.forgetPassword()
    }

    private func askToForgetUnlockPassword() {
        let alert = NSAlert()
        alert.messageText = Self.tr("Turn off Remote unlock?", "关闭远程解锁？")
        alert.informativeText = Self.tr(
            "The saved Mac password is removed from the Keychain, and your phone can't unlock this Mac any more. Phones you set up are kept: turn it on again and they work as before.",
            "保存的 Mac 密码会从钥匙串里删掉，手机不能再解锁这台 Mac。设置过的手机会保留，重新开启后照常能用。")
        alert.addButton(withTitle: Self.tr("Turn Off", "关闭"))
        alert.addButton(withTitle: Self.tr("Cancel", "取消"))
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        forgetUnlockPassword()
    }

    @objc private func removeUnlockDevices() {
        host.unlock.removeAllDevices()
    }

    @objc private func allowUnlockDevice(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        host.unlock.approveDevice(id: id)
    }

    @objc private func removeUnlockDevice(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        host.unlock.removeDevice(id: id)
    }

    /// Asks the person at the Mac whether a device that just set up passkey
    /// unlock may unlock this Mac. Deny is the default button.
    // MARK: - Remote access (native P2P, beta)

    private func makeRemoteMenuItem() -> NSMenuItem {
        let item = NSMenuItem(title: Self.tr("Remote Access Without Tailscale (Beta)", "免 Tailscale 远程访问（测试版）"), action: nil, keyEquivalent: "")
        let sub = NSMenu()
        guard let remote else { return item }
        let status: String
        if !RemoteSettings.enabled {
            status = Self.tr("Off", "已关闭")
        } else if RemoteSettings.signalURL == nil {
            status = Self.tr("No signaling server set", "未设置信令服务器")
        } else {
            switch remote.signalingState {
            case .stopped: status = Self.tr("Off", "已关闭")
            case .connecting: status = Self.tr("Connecting…", "正在连接…")
            case .online: status = Self.tr("Online", "在线")
            case .waiting(let retry, let error): status = Self.tr("Offline (retrying in \(Int(retry)) s): \(error)", "离线（\(Int(retry)) 秒后重试）：\(error)")
            }
        }
        sub.addItem(withTitle: status, action: nil, keyEquivalent: "")
        for session in remote.activeSessions {
            let name = remote.devices.device(id: session.phoneId)?.name ?? session.phoneId
            let path = session.connected ? RemoteConnect.pathKind(session.selectedPeer) : Self.tr("connecting", "连接中")
            sub.addItem(withTitle: "\(name) · \(path)", action: nil, keyEquivalent: "")
        }
        sub.addItem(.separator())
        sub.addItem(withTitle: RemoteSettings.enabled ? Self.tr("Turn Off", "关闭") : Self.tr("Turn On", "开启"),
                    action: #selector(toggleRemoteAccess), keyEquivalent: "").target = self
        sub.addItem(withTitle: Self.tr("Signaling Server…", "信令服务器…"), action: #selector(setRemoteSignalServer), keyEquivalent: "").target = self
        let online: Bool = { if case .online = remote.signalingState { return true }; return false }()
        sub.addItem(withTitle: Self.tr("Pair a Phone…", "配对手机…"), action: online ? #selector(pairRemotePhone) : nil, keyEquivalent: "").target = self
        if !remote.devices.devices.isEmpty {
            sub.addItem(.separator())
            for device in remote.devices.devices {
                let deviceItem = NSMenuItem(title: device.name, action: nil, keyEquivalent: "")
                let actions = NSMenu()
                let removeOne = actions.addItem(withTitle: Self.tr("Remove", "移除"), action: #selector(removeRemotePhone(_:)), keyEquivalent: "")
                removeOne.target = self
                removeOne.representedObject = device.id
                deviceItem.submenu = actions
                sub.addItem(deviceItem)
            }
        }
        item.submenu = sub
        return item
    }

    @objc private func toggleRemoteAccess() {
        if !RemoteSettings.enabled && RemoteSettings.signalURL == nil {
            setRemoteSignalServer()
            guard RemoteSettings.signalURL != nil else { return }
        }
        RemoteSettings.enabled.toggle()
        remote?.apply()
    }

    @objc private func setRemoteSignalServer() {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = Self.tr("Signaling server for remote access", "远程访问用的信令服务器")
        alert.informativeText = Self.tr(
            "The address of a TailRemote signaling service you run or trust, such as wss://signal.example.com. It only helps the phone and this Mac find each other; video and control go directly between them.",
            "填你自己运行或信任的 TailRemote 信令服务地址，例如 wss://signal.example.com。它只负责让手机和这台 Mac 找到彼此，画面和操作直接在两者之间传。")
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
        field.stringValue = RemoteSettings.signalURL?.absoluteString ?? ""
        field.placeholderString = "wss://signal.example.com"
        alert.accessoryView = field
        alert.addButton(withTitle: Self.tr("Save", "保存"))
        alert.addButton(withTitle: Self.tr("Cancel", "取消"))
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        let text = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty {
            RemoteSettings.signalURL = nil
        } else if let url = RemoteSettings.validatedSignalURL(text) {
            RemoteSettings.signalURL = url
        } else {
            let bad = NSAlert()
            bad.messageText = Self.tr("That address can't be used", "这个地址不能用")
            bad.informativeText = Self.tr("Use wss:// (or ws:// only for localhost).", "请用 wss://（ws:// 只能用于 localhost）。")
            bad.runModal()
            return
        }
        remote?.stop()
        remote?.apply()
    }

    @objc private func pairRemotePhone() {
        guard let remote, let link = remote.makePairingLink(macName: host.deviceName) else { return }
        // A window still open shows the code before this one, which is dead now.
        NonModalAlert.close(tag: "remote-pair")
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = Self.tr("Scan with the phone to pair", "用手机扫码配对")
        alert.informativeText = Self.tr(
            "Open the camera on the phone and scan this code, then confirm on this Mac. The code works once, for 5 minutes. Don't share it.",
            "在手机上用相机扫这个码，然后在这台 Mac 上确认。这个码只能用一次，5 分钟内有效，不要发给别人。")
        let stack = NSStackView()
        stack.orientation = .vertical
        let image = NSImageView(frame: NSRect(x: 0, y: 0, width: 220, height: 220))
        image.image = QRCodeImage.make(from: link)
        image.imageScaling = .scaleProportionallyUpOrDown
        image.widthAnchor.constraint(equalToConstant: 220).isActive = true
        image.heightAnchor.constraint(equalToConstant: 220).isActive = true
        stack.addArrangedSubview(image)
        stack.frame = NSRect(x: 0, y: 0, width: 240, height: 230)
        alert.accessoryView = stack
        alert.addButton(withTitle: Self.tr("Done", "完成"))
        alert.addButton(withTitle: Self.tr("Copy Link", "复制链接"))
        NonModalAlert.present(alert, tag: "remote-pair", onButton: { response, _ in
            // Copy Link keeps the window open; Done closes it.
            guard response == .alertSecondButtonReturn else { return false }
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(link, forType: .string)
            return true
        })
    }

    private func askToPairRemotePhone(_ name: String, requestID: String, _ completion: @escaping (Bool) -> Void) {
        NSApp.activate(ignoringOtherApps: true)
        // The QR window has done its job; close it so the question is in front.
        NonModalAlert.close(tag: "remote-pair")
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

    @objc private func removeRemotePhone(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        remote?.removeDevice(id: id)
    }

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
            // Still waiting? (It may have been handled from the menu meanwhile.)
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
        for item in makePeerItems() {
            menu.addItem(item)
        }
        menu.addItem(.separator())
        menu.addItem(withTitle: AppLanguage.t("menu.open"), action: #selector(openMainWindow), keyEquivalent: ",").target = self
        menu.addItem(makeUnlockMenuItem())
        if remote != nil { menu.addItem(makeRemoteMenuItem()) }
        if host.networkError != nil, startupError == nil {
            menu.addItem(withTitle: AppLanguage.t("menu.connectTailscale"), action: #selector(connectAgain), keyEquivalent: "").target = self
        }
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
        menu.addItem(.separator())
        menu.addItem(withTitle: AppLanguage.t("menu.trayQuit"), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
    }

    /// What a phone is doing with this Mac right now, or nil when nothing.
    /// Also without Tailscale, where the first menu line only says "local".
    private func viewerStatus() -> String? {
        let count = host.media.sessionCount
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
        let gen = menuDiscoveryGen
        PeerDiscovery.discover(recent: recent) { [weak self] result in
            DispatchQueue.main.async {
                guard let self, let menu = self.openMenu, self.menuDiscoveryGen == gen else { return }
                switch result {
                case .success(let found):
                    self.peers = found
                    self.discoveryMessage = AppLanguage.t("menu.noPeers")
                case .failure(let error):
                    self.peers = []
                    self.discoveryMessage = AppLanguage.shown(error.localizedDescription)
                }
                self.updatePeerItemsInPlace(in: menu)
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
            if AppIdentity.isTouchExperiment {
                model.serviceHooks.askToSwitchUnlock = { [weak self] on in
                    if on { self?.saveUnlockPassword() } else { self?.askToForgetUnlockPassword() }
                }
            }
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
