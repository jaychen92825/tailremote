#if !TAILREMOTE_RELEASE_APP || TAILREMOTE_UI_TEST
import AppKit
import Foundation
import ServiceManagement

@MainActor
enum UITestHarness {
    static func isEnabled(_ args: [String]) -> Bool {
        args.contains("--ui-smoke") || args.contains("--ui-fuzz") || args.contains("--ui-snapshot")
    }

    /// Draws the main window in the states a phone goes through into PNG
    /// files, without putting a window on the screen.
    static func snapshot(to folder: URL) -> Never {
        let host = HostController()
        let model = HubViewModel(
            host: host, onSyncTailnet: { $0() }, onOpenPeer: { _ in }, onPeersUpdated: { _ in }, readRecent: { [:] }
        )
        let vc = HubViewController(model: model)
        let win = HubWindow(contentViewController: vc)
        win.styleMask = [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView]
        win.titlebarAppearsTransparent = true
        win.titleVisibility = .hidden
        checkPhones(model, vc)
        checkWays(model, vc)
        checkAway(host, model, vc)
        checkFileMenu()
        model.performBatch {
            model.deviceName = "MacBook Pro"
            model.screenRecording = true
            model.accessibility = true
            model.remoteURL = "https://smoke-mac.ts.net:7443"
            model.networkError = nil
            model.peers = Array(makePeers().prefix(1))
        }
        let link = "https://tailremote-signal.some-longer-name.workers.dev/#pair=" + String(repeating: "eyJjIjoiQUJDREVG", count: 17)
        let old = Date(timeIntervalSinceNow: -7200)
        let phones: [P2PState.Phone] = [
            .init(id: "a", name: "iPhone 17 Pro", paired: old, lastSeen: old, path: "P2P"),
            .init(id: "b", name: "Pixel 10", paired: old, lastSeen: old, path: nil),
        ]
        let devices: [PhoneUnlockState.Device] = [
            .init(id: "a", name: "iPhone 17 Pro", approved: true), .init(id: "b", name: "Pixel 10", approved: false),
        ]
        let noTailscale = TSAccess.AccessError.notInstalled.errorDescription
        struct Shot {
            var name: String
            var p2p = P2PState(available: true)
            var unlock = PhoneUnlockState()
            var away = AwayState()
            /// What the user did to the other ways to connect, if anything.
            var others: Bool?
            var tailscale: String?
            var lan = false
        }
        let shots: [Shot] = [
            .init(name: "tailscale"),
            .init(name: "tailscale-others", others: true, lan: true),
            .init(name: "tailscale-broken", tailscale: "Connect to Tailscale."),
            .init(name: "lan", tailscale: noTailscale, lan: true),
            .init(name: "nothing-yet", tailscale: noTailscale),
            .init(name: "p2p-no-server", p2p: .init(available: true, link: .noServer, canDeployServer: true)),
            .init(name: "p2p-prompt-copied", p2p: .init(available: true, link: .noServer, canDeployServer: true, promptCopied: true)),
            .init(name: "p2p-checking", p2p: .init(available: true, link: .noServer, checkingServer: true, canDeployServer: true)),
            .init(name: "p2p-no-server-no-files", p2p: .init(available: true, link: .noServer)),
            .init(name: "p2p-first-code", p2p: .init(available: true, link: .online, pairingLink: link), unlock: .init(on: true)),
            .init(name: "p2p-only", p2p: .init(available: true, link: .online, phones: phones, pairingLink: link), tailscale: noTailscale),
            .init(name: "p2p-phones", p2p: .init(available: true, link: .online, phones: phones, pairingLink: link), unlock: .init(on: true, devices: devices)),
            .init(name: "p2p-others", p2p: .init(available: true, link: .online, phones: phones, pairingLink: link), others: true, lan: true),
            .init(name: "away-on", p2p: .init(available: true, link: .online, phones: phones, pairingLink: link), unlock: .init(on: true, devices: [devices[0]]),
                  away: .init(stayAwake: true, lockAfter: true, canUnlock: true, mute: true, loginWindow: .on, diskUnlock: true)),
            .init(name: "away-warnings", p2p: .init(available: true, link: .online, phones: phones, pairingLink: link),
                  away: .init(stayAwake: true, onPower: false, lockAfter: true, mute: true, canMute: false, loginWindow: .outdated, diskUnlock: false)),
            .init(name: "away-login-window-off", away: .init(loginWindow: .off)),
            .init(name: "away-login-window-no-p2p", away: .init(loginWindow: .on, p2p: false)),
            .init(name: "p2p-offline", p2p: .init(available: true, link: .waiting(error: "timeout"), phones: phones), unlock: .init(on: true, devices: [devices[0]])),
        ]
        for (code, dark) in [("zh-Hans", false), ("en", true)] {
            AppLanguage.shared.overrideCode = code
            win.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
            for shot in shots {
                model.performBatch {
                    model.p2p = shot.p2p
                    model.unlock = shot.unlock
                    model.away = shot.away
                    model.othersChoice = shot.others
                    model.networkError = shot.tailscale
                    model.remoteURL = shot.tailscale == nil ? "https://smoke-mac.ts.net:7443" : nil
                    model.directEnabled = shot.lan
                    model.directToken = shot.lan ? "ABCD2345" : ""
                    model.directInterfaces = makeIfaces()
                }
                vc.render(model.makeState(), force: true)
                win.setContentSize(NSSize(width: HubTheme.windowWidth, height: vc.naturalContentHeight()))
                win.layoutIfNeeded()
                pump(0.05)
                win.displayIfNeeded()
                guard let view = win.contentView?.superview, let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { fail("snapshot") }
                view.cacheDisplay(in: view.bounds, to: rep)
                let file = folder.appending(path: "\(code)-\(shot.name).png")
                try? rep.representation(using: .png, properties: [:])?.write(to: file)
                log("[ui-snapshot] \(file.lastPathComponent) \(Int(view.bounds.height)) pt")
            }
        }
        exit(0)
    }

    private static func onShow(_ view: NSView) -> Bool { !view.isHiddenOrHasHiddenAncestor && view.superview != nil }

    /// The switches for a Mac nobody sits at reach the host, and a change made
    /// from a viewer shows here. With settings of its own.
    private static func checkAway(_ host: HostController, _ model: HubViewModel, _ vc: HubViewController) {
        let settings = FileManager.default.temporaryDirectory.appending(path: "away-\(UUID().uuidString).json")
        setenv("TAILREMOTE_SETTINGS_PATH", settings.path, 1)
        defer {
            unsetenv("TAILREMOTE_SETTINGS_PATH")
            try? FileManager.default.removeItem(at: settings)
        }
        let card = vc.awayCard
        host.setAway(stayAwake: false, lockAfter: false, mute: false)
        model.refreshAway()
        for row in [card.stayAwake, card.lockAfter, card.mute] {
            row.toggle.performClick(nil)
            check(row.toggle.state == .on, "away-switch-on")
        }
        check(host.stayAwake.enabled && host.lockAfter.enabled && host.hostMute.enabled, "away-reaches-host")
        check(card.lockAfter.subtitle.textColor == .systemOrange, "away-lock-without-a-key")
        host.setAway(lockAfter: false)
        model.refreshAway()
        check(card.lockAfter.toggle.state == .off && card.mute.toggle.state == .on, "away-changed-from-a-viewer")
        for row in [card.stayAwake, card.mute] { row.toggle.performClick(nil) }
        check(!model.away.stayAwake && !host.stayAwake.active && !host.hostMute.enabled, "away-switch-off")
    }

    /// The menu bar's items for files, from nobody connected to all saved.
    private static func checkFileMenu() {
        let folder = FileManager.default.temporaryDirectory.appending(path: "files-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: folder) }
        let one = folder.appending(path: "Plan.pdf"), two = folder.appending(path: "Photo.jpg")
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            for url in [one, two] { try Data(count: 1000).write(to: url) }
        } catch { fail("files-setup") }
        let sent = PlatformSentFiles()
        let phone = PlatformSentFiles.Viewer(addresses: ["p2p:a"], name: "Pixel 10", sizeLimit: 500)
        let near = PlatformSentFiles.Viewer(addresses: ["p2p:a"], name: "", sizeLimit: nil)
        let items = { (viewer: PlatformSentFiles.Viewer?) in AppDelegate.fileItems(for: viewer, batches: sent.batches, target: nil) }

        check(items(nil).count == 1 && items(nil)[0].action == nil && !items(nil)[0].isEnabled, "files-nobody-connected")
        check(items(phone)[0].title.contains("Pixel 10") && items(phone)[0].isEnabled, "files-to-a-phone")
        check(items(near)[0].isEnabled && items(near)[0].title == items(nil)[0].title, "files-to-a-nameless-device")

        let refused = sent.offer([one, folder], to: phone)
        check(refused.batch == nil && refused.refused.tooBig == ["Plan.pdf"] && refused.refused.folders.count == 1, "files-refused")
        check(AppDelegate.refusedText(refused.refused)?.contains("Plan.pdf") == true, "files-refused-says-which")
        check(items(phone).count == 1, "files-nothing-offered")

        guard let batch = sent.offer([one, two], to: near).batch, let token = batch.files.first?.token else { fail("files-offer") }
        check(items(near).count == 2 && items(near)[1].submenu?.items.count == 1, "files-can-be-cancelled")
        let waiting = items(near)[1].title
        sent.noteFetched(token, upTo: 1000)
        check(items(near)[1].title != waiting && items(near)[1].title.contains("50%"), "files-halfway")
        check(sent.settle(batch.id, as: .saved, by: "p2p:a") && items(near)[1].submenu == nil, "files-saved")
    }

    /// Which way to connect comes first, and what is left to the others.
    private static func checkWays(_ model: HubViewModel, _ vc: HubViewController) {
        let set = { (p2p: P2PState.Link, tailscale: String?, lan: Bool) in
            model.performBatch {
                model.p2p = .init(available: true, link: p2p)
                model.networkError = tailscale
                model.remoteURL = tailscale == nil ? "https://smoke-mac.ts.net:7443" : nil
                model.directEnabled = lan
            }
            return model.makeState()
        }
        let none = TSAccess.AccessError.notInstalled.errorDescription
        let kept = (model.p2p, model.networkError, model.remoteURL, model.directEnabled, model.othersChoice)
        model.othersChoice = nil
        check(set(.online, nil, true).mainWay == .p2p, "ways-p2p-before-tailscale")
        check(onShow(vc.p2pCard.view) && !onShow(vc.tailscaleCard.view) && !onShow(vc.directCard.view), "ways-others-closed")
        check(set(.waiting(error: "x"), none, true).mainWay == .p2p, "ways-p2p-set-up-but-offline")
        check(set(.off, nil, true).mainWay == .tailscale, "ways-tailscale-before-lan")
        check(set(.off, "Connect to Tailscale.", false).mainWay == .tailscale, "ways-tailscale-says-what-to-fix")
        check(set(.off, "Connect to Tailscale.", true).mainWay == .direct, "ways-lan-while-tailscale-is-down")
        check(set(.off, TSAccess.AccessError.reconnecting.errorDescription, true).mainWay == .tailscale, "ways-no-jump-on-a-short-drop")
        check(set(.off, none, true).mainWay == .direct && !onShow(vc.p2pCard.view), "ways-lan-only")
        check(set(.off, none, false).othersShown && onShow(vc.p2pCard.view), "ways-all-open-while-nothing-is-set-up")
        check(set(.noServer, nil, false).mainWay == .tailscale && onShow(vc.p2pCard.view), "ways-half-set-up-p2p-in-sight")
        _ = set(.off, nil, false)
        check(!onShow(vc.directCard.view) && vc.otherWays.toggle.accessibilityPerformPress(), "ways-open")
        check(onShow(vc.directCard.view) && onShow(vc.p2pCard.view), "ways-opened")
        check(vc.otherWays.toggle.accessibilityPerformPress() && !onShow(vc.directCard.view), "ways-closed-again")
        model.reveal(.direct)
        check(onShow(vc.directCard.view), "ways-reveal")
        model.performBatch {
            (model.p2p, model.networkError, model.remoteURL, model.directEnabled, model.othersChoice) = kept
        }
    }

    /// The P2P card: one code for new and paired phones, always on show, but
    /// none in a window nobody sees.
    private static func checkPhones(_ model: HubViewModel, _ vc: HubViewController) {
        // Asking about unlocking reads the real state again: put this back after.
        let ready = {
            model.performBatch {
                model.screenRecording = true
                model.accessibility = true
                model.remoteURL = "https://smoke-mac.ts.net:7443"
                model.networkError = nil
            }
        }
        ready()
        var state = P2PState(available: true)
        var serverSet = false
        var asksForAddress = 0
        var prompts = 0
        var removed: String?
        model.p2pHooks = .init(
            state: { state },
            pairingLink: { "https://signal.example/#pair=test" },
            setEnabled: { state.link = !$0 ? .off : serverSet ? .online : .noServer },
            setServer: { asksForAddress += 1 },
            askToRemove: { removed = $0.id },
            // No text: the self-test leaves the clipboard alone.
            serverPrompt: { prompts += 1; return nil }
        )
        model.windowVisible = true
        model.reveal(.p2p)
        check(onShow(vc.p2pCard.view) && vc.p2pCard.enableSwitch.state == .off, "phones-off")

        vc.p2pCard.enableSwitch.performClick(nil)
        check(vc.p2pCard.enableSwitch.state == .on && !vc.p2pCard.serverRow.isHidden, "phones-on-without-a-server")
        check(vc.p2pCard.promptButton.isHidden, "phones-no-prompt-without-the-files")
        state.canDeployServer = true
        model.refreshP2P()
        check(vc.p2pCard.promptButton.accessibilityPerformPress() && prompts == 1, "phones-prompt")
        check(vc.p2pCard.serverButton.accessibilityPerformPress() && asksForAddress == 1, "phones-enter-address")
        state.checkingServer = true
        model.refreshP2P()
        check(!vc.p2pCard.serverButton.isEnabled, "phones-one-address-at-a-time")
        state.checkingServer = false
        serverSet = true
        state.link = .online
        state.server = "signal.example"
        model.refreshP2P()
        check(vc.p2pCard.serverRow.isHidden, "phones-server-set")
        check(vc.p2pCard.makeServerMenu().items.filter { $0.action != nil }.count == 1, "phones-menu-own-server")
        state.canUpdateServer = true
        model.refreshP2P()
        check(vc.p2pCard.makeServerMenu().items.filter { $0.action != nil }.count == 2, "phones-menu-cloudflare")
        checkServerSetup()
        check(model.p2p.pairingLink != nil && !vc.p2pCard.codeRow.isHidden, "phones-first-code")

        model.windowVisible = false
        check(model.p2p.pairingLink == nil, "phones-no-code-in-a-closed-window")
        model.windowVisible = true
        check(model.p2p.pairingLink != nil, "phones-code-again")
        model.othersChoice = nil
        vc.p2pCard.enableSwitch.performClick(nil)
        check(model.makeState().mainWay == .tailscale && onShow(vc.p2pCard.view), "phones-switched-off-stays-in-sight")
        vc.p2pCard.enableSwitch.performClick(nil)
        check(model.makeState().mainWay == .p2p && vc.p2pCard.enableSwitch.state == .on, "phones-back-on-top")

        state.phones = [.init(id: "one", name: "One", paired: Date(timeIntervalSinceNow: -60), lastSeen: nil, path: nil)]
        model.refreshP2P()
        check(!vc.p2pCard.codeRow.isHidden && vc.p2pCard.stepTwo.stringValue.contains(AppLanguage.tr("paired phone", "配对过的手机")), "phones-code-to-connect-again")
        for link in [P2PState.Link.waiting(error: "x"), .connecting] {
            state.link = link
            model.refreshP2P()
            check(!vc.p2pCard.codeRow.isHidden, "phones-code-stays-through-a-drop")
        }
        model.windowVisible = false
        model.windowVisible = true
        check(vc.p2pCard.codeRow.isHidden, "phones-no-new-code-without-the-server")
        state.link = .online
        state.phones.append(.init(id: "two", name: "Two", paired: Date(), lastSeen: nil, path: nil))
        model.refreshP2P()
        check(!vc.p2pCard.codeRow.isHidden, "phones-code-after-a-drop")
        check(P2PShareCard.page(of: "https://signal.example:8443/#pair=x") == "signal.example:8443", "phones-page-address")
        model.removePhone(id: "two")
        check(removed == "two", "phones-remove-asks")

        var asked: Bool?
        model.askToSwitchPhoneUnlock = { asked = $0 }
        vc.unlockCard.unlockSwitch.performClick(nil)
        check(asked == true && vc.unlockCard.unlockSwitch.state == .off, "phones-unlock-asks-first")

        model.p2pHooks = nil
        model.askToSwitchPhoneUnlock = nil
        model.windowVisible = false
        model.p2p = .init()
        model.othersChoice = nil
        ready()
    }

    /// Which servers can be updated, and what the prompt tells the AI.
    private static func checkServerSetup() {
        let name = { SignalServerSetup.workerName(of: URL(string: $0)) }
        check(name("wss://tailremote-signal.me.workers.dev/v1/ws") == "tailremote-signal", "server-worker-name")
        for other in ["wss://signal.example.com/v1/ws", "wss://me.workers.dev/v1/ws", "wss://a.b.me.workers.dev/v1/ws",
                      "wss://x.me.workers.dev.example.com/v1/ws", "ws://localhost:8787/v1/ws", "wss://-x.me.workers.dev/v1/ws"] {
            check(name(other) == nil, "server-not-ours-to-update \(other)")
        }
        for chinese in [true, false] {
            let new = SignalServerSetup.prompt(folder: "/Users/o'hara/My App.app/SignalServer", updating: nil, chinese: chinese)
            let update = SignalServerSetup.prompt(folder: "/x", updating: "other-name", chinese: chinese)
            check(new.contains("'/Users/o'\\''hara/My App.app/SignalServer'"), "server-prompt-folder-quoted")
            check(new.contains("deploy --name tailremote-signal"), "server-prompt-name")
            check(update.contains("deploy --name other-name") && !update.contains("tailremote-signal"), "server-prompt-updates-the-one-in-use")
            check([new, update].allSatisfy { $0.contains("wrangler@4 login") && $0.contains("--temporary") && $0.contains("/healthz") }, "server-prompt-steps")
        }
    }

    private static func log(_ msg: String) {
        fputs(msg, stdout)
        fputs("\n", stdout)
        fflush(stdout)
    }

    private static func fail(_ msg: String) -> Never {
        fputs("[ui-test] FAIL: ", stderr)
        fputs(msg, stderr)
        fputs("\n", stderr)
        fflush(stderr)
        exit(1)
    }

    private static func check(_ ok: Bool, _ msg: String) {
        if !ok { fail(msg) }
    }

    private static func pump(_ sec: TimeInterval) {
        RunLoop.main.run(mode: .default, before: Date(timeIntervalSinceNow: sec))
    }

    private static func pumpUntil(timeout: TimeInterval = 0.5, _ condition: () -> Bool) {
        let deadline = Date(timeIntervalSinceNow: timeout)
        while !condition() && Date() < deadline {
            RunLoop.main.run(mode: .default, before: Date(timeIntervalSinceNow: 0.01))
        }
    }

    private static func nextRand(_ s: inout UInt64) -> UInt64 {
        s &+= 0x9E3779B97F4A7C15
        var z = s
        z = (z ^ (z >> 30)) &* 0xBF58476D1CE4E5B9
        z = (z ^ (z >> 27)) &* 0x94D049BB133111EB
        return z ^ (z >> 31)
    }

    private static func resize(_ win: HubWindow, height raw: CGFloat) {
        let clamped = min(max(raw, HubTheme.minHeight), HubTheme.maxManualHeight)
        let size = win.frameRect(forContentRect: NSRect(x: 0, y: 0, width: HubTheme.windowWidth, height: clamped)).size
        var f = win.frame
        f.origin.y += f.size.height - size.height
        f.size = size
        win.setFrame(f, display: true, animate: false)
        win.layoutIfNeeded()
        win.displayIfNeeded()
    }

    private static func checkInvariants(_ win: HubWindow, _ tag: String) {
        check(win.contentView != nil, tag)
        let cs = win.contentRect(forFrameRect: win.frame).size
        let details = "\(tag) content=\(Int(cs.width))x\(Int(cs.height)) frame=\(win.frame)"
        check(cs.width >= HubTheme.windowWidth - 1 && cs.width <= HubTheme.windowWidth + 1, details)
        check(cs.height >= HubTheme.minHeight - 1 && cs.height <= HubTheme.maxManualHeight + 1, details)
    }

    private static func makePeers() -> [DesktopPeer] {
        [
            DesktopPeer(id: "p1", name: "Studio Mac", available: true, latencyMs: 12, networkPath: "direct", deviceType: "desktop"),
            DesktopPeer(id: "p2", name: "Workstation", available: true, latencyMs: 95, networkPath: "relay:tok", viewing: true, deviceType: "desktop"),
            DesktopPeer(id: "p3", name: "Living Room", available: false, deviceType: "desktop",
                        lan: [LANInterface(name: "en0", mac: "AA:BB:CC:DD:EE:FF", ip: "192.168.1.50", broadcast: "192.168.1.255", subnet: "192.168.1.0/24")],
                        lastSeen: Date().addingTimeInterval(-7200)),
            DesktopPeer(id: "p5", name: "Office iMac", available: false, deviceType: "desktop",
                        lastSeen: Date().addingTimeInterval(-900)),
            DesktopPeer(id: "p4", name: "Laptop", available: true, latencyMs: 40, networkPath: "direct", deviceType: "laptop")
        ]
    }

    private static func makeIfaces() -> [DirectNetworkInterface] {
        [
            DirectNetworkInterface(name: "en0", address: "192.168.1.10", label: "Wi-Fi · 192.168.1.10"),
            DirectNetworkInterface(name: "en1", address: "10.0.0.5", label: "Ethernet · 10.0.0.5")
        ]
    }

    static func run(delegate: AppDelegate, args: [String]) {
        let savedLang = AppLanguage.shared.overrideCode

        if args.contains("--ui-smoke") {
            runSmoke(delegate)
        }
        if args.contains("--ui-fuzz") {
            var seed: UInt64 = 0x5441494C52454D31
            var steps = 240
            if let i = args.firstIndex(of: "--seed"), i + 1 < args.count, let v = UInt64(args[i + 1]) { seed = v }
            if let i = args.firstIndex(of: "--steps"), i + 1 < args.count, let v = Int(args[i + 1]), v > 0 { steps = v }
            runFuzz(delegate, seed: seed, steps: steps)
        }

        AppLanguage.shared.overrideCode = savedLang
        log("[ui-test] terminating cleanly")
        NSApp.terminate(nil)
    }

    private static func runSmoke(_ delegate: AppDelegate) {
        log("[ui-smoke] start")
        pump(0.03)

        guard let ctrl = delegate.mainWindow,
              let win = ctrl.window,
              let vc = win.contentViewController as? HubViewController else {
            fail("smoke-init")
        }
        let model = ctrl.model
        let peers = makePeers()
        let ifaces = makeIfaces()

        check(win.isVisible, "smoke-visible")
        checkInvariants(win, "smoke-initial")

        guard let menu = delegate.statusItem?.menu else { fail("smoke-menu") }
        delegate.menuNeedsUpdate(menu)
        check(menu.items.count >= 5, "smoke-menu-items")

        guard let mainMenu = NSApp.mainMenu,
              mainMenu.delegate == nil,
              let appMenu = mainMenu.items.first?.submenu,
              appMenu.delegate == nil,
              let quitItem = appMenu.items.first else {
            fail("smoke-main-menu")
        }
        check(
            quitItem.action == #selector(NSApplication.terminate(_:))
                && quitItem.keyEquivalent == "q"
                && quitItem.keyEquivalentModifierMask == .command,
            "smoke-main-menu-quit"
        )

        for h: CGFloat in [HubTheme.minHeight, 520, HubTheme.maxManualHeight, 300, 820] {
            resize(win, height: h)
            checkInvariants(win, "smoke-resize")
        }

        model.performBatch {
            model.screenRecording = false
            model.accessibility = false
        }
        win.layoutIfNeeded()
        check(!vc.permissionsBanner.view.isHidden && vc.shareCard.isHidden, "smoke-perms")

        model.performBatch {
            model.screenRecording = true
            model.accessibility = true
            model.remoteURL = "https://smoke-mac.ts.net:7443"
            model.networkError = nil
            model.directEnabled = true
            model.directToken = "0123456789abcdef0123456789abcdef"
            model.directInterfaces = ifaces
            model.selectedDirectAddress = ifaces[0].address
            model.peers = peers
        }
        win.layoutIfNeeded()
        check(vc.permissionsBanner.view.isHidden && !vc.shareCard.isHidden, "smoke-share")
        check(!vc.peersCard.isHidden && vc.emptyCard.isHidden, "smoke-peers")

        model.othersChoice = false
        check(!onShow(vc.directCard.view) && vc.otherWays.toggle.accessibilityPerformPress(), "smoke-others-open")
        win.layoutIfNeeded()
        check(onShow(vc.directCard.view) && onShow(vc.tailscaleCard.view), "smoke-others-opened")

        check(vc.directCard.portPill.accessibilityPerformPress(), "smoke-popover-open")
        pump(0.02)
        if let cmdQ = NSEvent.keyEvent(
            with: .keyDown,
            location: .zero,
            modifierFlags: .command,
            timestamp: 0,
            windowNumber: 0,
            context: nil,
            characters: "q",
            charactersIgnoringModifiers: "q",
            isARepeat: false,
            keyCode: 12
        ) {
            check(!(NSApp.keyWindow?.performKeyEquivalent(with: cmdQ) ?? false), "smoke-popover-cmdq-fallthrough")
        }
        check(vc.directCard.portPill.accessibilityPerformPress(), "smoke-popover-close")

        model.performBatch {
            model.directEnabled = false
            model.directError = "Port in use"
        }
        win.layoutIfNeeded()
        check(!vc.directCard.portPill.isHidden, "smoke-disabled-port-visible")
        check(vc.directCard.portPill.accessibilityPerformPress(), "smoke-disabled-popover-open")
        pump(0.02)
        check(vc.directCard.portPill.accessibilityPerformPress(), "smoke-disabled-popover-close")

        check(vc.otherWays.toggle.accessibilityPerformPress(), "smoke-others-close")
        win.layoutIfNeeded()
        check(!onShow(vc.directCard.view) && onShow(vc.tailscaleCard.view), "smoke-others-closed")

        checkPhones(model, vc)
        checkWays(model, vc)

        let prevConnections = model.connections
        model.connections = 1
        win.appearance = NSAppearance(named: .darkAqua)
        win.appearance?.performAsCurrentDrawingAppearance {
            vc.render(model.makeState(), force: true)
        }
        win.layoutIfNeeded()
        check(isLightColor(vc.statusLabel.textColor, in: vc.statusLabel.effectiveAppearance), "smoke-badge-dark")
        win.appearance = NSAppearance(named: .aqua)
        vc.render(model.makeState())
        win.layoutIfNeeded()
        check(!isLightColor(vc.statusLabel.textColor, in: vc.statusLabel.effectiveAppearance), "smoke-badge-light")
        win.appearance = NSAppearance(named: .darkAqua)
        vc.render(model.makeState())
        win.layoutIfNeeded()
        check(isLightColor(vc.statusLabel.textColor, in: vc.statusLabel.effectiveAppearance), "smoke-badge-dark-again")
        win.appearance = NSAppearance(named: .aqua)
        win.layoutIfNeeded()
        model.connections = prevConnections

        for code in ["ja", "zh-Hans", "de", "en"] {
            AppLanguage.shared.overrideCode = code
            win.layoutIfNeeded()
            checkInvariants(win, "smoke-lang")
        }

        runServiceSettingsSmoke(model: model, vc: vc, win: win)

        win.close()
        pump(0.03)
        check(!win.isVisible, "smoke-closed")

        _ = delegate.applicationShouldHandleReopen(NSApp, hasVisibleWindows: false)
        pump(0.03)
        win.layoutIfNeeded()
        check(win.isVisible, "smoke-reopen")
        checkInvariants(win, "smoke-reopen-bounds")

        log("[ui-smoke] PASS")
    }

    private static func runServiceSettingsSmoke(model: HubViewModel, vc: HubViewController, win: HubWindow) {
        let originalHooks = model.serviceHooks
        let savedPasteboard = NSPasteboard.general.string(forType: .string)
        defer {
            NonModalAlert.dismiss(tag: "launch-at-login-error")
            NonModalAlert.dismiss(tag: "remote-unlock-error")
            model.serviceHooks = originalHooks
            NSPasteboard.general.clearContents()
            if let savedPasteboard {
                NSPasteboard.general.setString(savedPasteboard, forType: .string)
            }
        }

        var launchStatus: SMAppService.Status = .notRegistered
        var daemonStatus: SMAppService.Status = .notRegistered
        var shouldFail = true

        var hooks = HubViewModel.ServiceHooks()
        hooks.launchAtLoginStatus = { launchStatus }
        hooks.setLaunchAtLogin = { enabled in
            if shouldFail {
                throw NSError(domain: "SMAppServiceErrorDomain", code: 1, userInfo: [NSLocalizedDescriptionKey: "Operation not permitted"])
            }
            launchStatus = enabled ? .enabled : .notRegistered
        }
        hooks.lockScreenStatus = { daemonStatus }
        hooks.setLockScreen = { enabled in
            if shouldFail {
                throw NSError(domain: "SMAppServiceErrorDomain", code: 2, userInfo: [NSLocalizedDescriptionKey: "Daemon registration failed"])
            }
            daemonStatus = enabled ? .enabled : .notRegistered
        }
        hooks.openLoginItemsSettings = {}
        model.serviceHooks = hooks
        model.refreshLocal()
        win.layoutIfNeeded()
        check(vc.launchAtLoginCheckbox.state == .off && vc.remoteUnlockCheckbox.state == .off, "smoke-service-initial")

        vc.launchAtLoginCheckbox.performClick(nil)
        pumpUntil(timeout: 3.0) { NonModalAlert.activeAlert(tag: "launch-at-login-error") != nil }
        guard let launchAlert = NonModalAlert.activeAlert(tag: "launch-at-login-error") else {
            fail("smoke-launch-alert-missing")
        }
        check(launchAlert.messageText == AppLanguage.t("alert.launchAtLoginFailed"), "smoke-launch-alert-title")
        check(vc.launchAtLoginCheckbox.state == .off, "smoke-launch-reverted")
        check(NonModalAlert.clickButton(tag: "launch-at-login-error", index: 1), "smoke-launch-copy-ai")
        let launchCopied = NSPasteboard.general.string(forType: .string) ?? ""
        check(launchCopied.contains("SMAppServiceErrorDomain (1)") && launchCopied.contains("status=notRegistered"), "smoke-launch-ai-payload")

        launchStatus = .requiresApproval
        win.makeKeyAndOrderFront(nil)
        vc.launchAtLoginCheckbox.performClick(nil)
        pumpUntil(timeout: 3.0) { launchAlert.informativeText == AppLanguage.t("alert.loginItemRequiresApproval") }
        check(
            launchAlert.informativeText == AppLanguage.t("alert.loginItemRequiresApproval"),
            "smoke-launch-alert-updated (got: \(launchAlert.informativeText))"
        )
        check(launchAlert.buttons.count > 1 && launchAlert.buttons[1].isEnabled, "smoke-launch-copy-reenabled")
        check(NonModalAlert.clickButton(tag: "launch-at-login-error", index: 1), "smoke-launch-copy-ai-updated")
        let launchUpdatedCopied = NSPasteboard.general.string(forType: .string) ?? ""
        check(launchUpdatedCopied.contains("status=requiresApproval"), "smoke-launch-ai-payload-updated")
        launchStatus = .notRegistered
        NonModalAlert.dismiss(tag: "launch-at-login-error")

        vc.remoteUnlockCheckbox.performClick(nil)
        pumpUntil(timeout: 3.0) { NonModalAlert.activeAlert(tag: "remote-unlock-error") != nil }
        guard let daemonAlert = NonModalAlert.activeAlert(tag: "remote-unlock-error") else {
            fail("smoke-daemon-alert-missing")
        }
        check(daemonAlert.messageText == AppLanguage.t("alert.remoteUnlockFailed"), "smoke-daemon-alert-title")
        check(vc.remoteUnlockCheckbox.state == .off, "smoke-daemon-reverted")
        check(NonModalAlert.clickButton(tag: "remote-unlock-error", index: 1), "smoke-daemon-copy-ai")
        let daemonCopied = NSPasteboard.general.string(forType: .string) ?? ""
        check(daemonCopied.contains("SMAppServiceErrorDomain (2)") && daemonCopied.contains(PrivilegedDaemonService.plistName), "smoke-daemon-ai-payload")
        NonModalAlert.dismiss(tag: "remote-unlock-error")

        shouldFail = false
        vc.launchAtLoginCheckbox.performClick(nil)
        vc.remoteUnlockCheckbox.performClick(nil)
        pumpUntil { vc.launchAtLoginCheckbox.state == .on && vc.remoteUnlockCheckbox.state == .on }
        check(NonModalAlert.activeAlert(tag: "launch-at-login-error") == nil, "smoke-launch-ok-no-alert")
        check(NonModalAlert.activeAlert(tag: "remote-unlock-error") == nil, "smoke-daemon-ok-no-alert")
        check(vc.launchAtLoginCheckbox.state == .on && vc.remoteUnlockCheckbox.state == .on, "smoke-service-enabled")
    }

    private static func runFuzz(_ delegate: AppDelegate, seed: UInt64, steps: Int) {
        log("[ui-fuzz] seed=\(seed) steps=\(steps)")
        pump(0.02)

        guard let ctrl = delegate.mainWindow,
              let win = ctrl.window,
              let vc = win.contentViewController as? HubViewController else {
            fail("fuzz-init")
        }
        let model = ctrl.model
        let peers = makePeers()
        let ifaces = makeIfaces()
        let langs = ["en", "zh-Hans", "zh-Hant", "ja", "ko", "de", "fr", "es", "pt"]
        var state = seed
        var isOpen = win.isVisible
        var popoverOpen = false

        for step in 0..<steps {
            let op = Int(nextRand(&state) % 11)
            switch op {
            case 0:
                if isOpen {
                    if popoverOpen { vc.directCard.togglePortPopover(); popoverOpen = false }
                    win.close()
                    isOpen = false
                } else {
                    delegate.showMainWindow(refreshPeers: false)
                    isOpen = true
                }
            case 1:
                if !isOpen { delegate.showMainWindow(refreshPeers: false); isOpen = true }
                resize(win, height: CGFloat(280 + Int(nextRand(&state) % 500)))
            case 2:
                let ready = (nextRand(&state) % 3) != 0
                model.performBatch { model.screenRecording = ready; model.accessibility = ready }
                if !ready { popoverOpen = false }
            case 3:
                if isOpen && model.screenRecording && model.accessibility {
                    _ = vc.otherWays.toggle.accessibilityPerformPress()
                    if !onShow(vc.directCard.view) { popoverOpen = false }
                }
            case 4:
                let on = (nextRand(&state) & 1) == 1
                let noIf = (nextRand(&state) % 3) == 0
                let hasErr = (nextRand(&state) % 4) == 0
                model.performBatch {
                    model.directEnabled = on
                    model.directToken = on ? "fedcba9876543210fedcba9876543210" : ""
                    model.directInterfaces = noIf ? [] : ifaces
                    model.directError = hasErr ? "Port in use" : nil
                }
            case 5:
                if isOpen && model.screenRecording && model.accessibility && onShow(vc.directCard.view) {
                    vc.directCard.togglePortPopover()
                    popoverOpen.toggle()
                }
            case 6:
                let count = Int(nextRand(&state) % UInt64(peers.count + 1))
                let hasErr = count == 0 && (nextRand(&state) & 1) == 0
                let disc = count == 0 && (nextRand(&state) & 1) == 0
                model.performBatch {
                    model.peers = Array(peers.prefix(count))
                    model.discoveryError = hasErr ? "Disconnected" : nil
                    model.discovering = disc
                }
            case 7:
                let online = (nextRand(&state) & 1) == 1
                let conns = online ? Int(nextRand(&state) % 3) : 0
                model.performBatch {
                    model.remoteURL = online ? "https://fuzz.ts.net:7443" : nil
                    model.networkError = online ? nil : "HTTPS required"
                    model.connections = conns
                }
            case 8:
                AppLanguage.shared.overrideCode = langs[Int(nextRand(&state) % UInt64(langs.count))]
            case 9:
                win.appearance = NSAppearance(named: (nextRand(&state) & 1) == 0 ? .darkAqua : .aqua)
            default:
                if let menu = delegate.statusItem?.menu { delegate.menuNeedsUpdate(menu) }
            }

            if isOpen {
                win.layoutIfNeeded()
                checkInvariants(win, "fuzz-step")
            }
            if step & 15 == 0 { pump(0.002) }
        }

        if popoverOpen { vc.directCard.togglePortPopover() }
        if !isOpen { delegate.showMainWindow(refreshPeers: false) }
        win.layoutIfNeeded()
        checkInvariants(win, "fuzz-final")
        log("[ui-fuzz] PASS seed=\(seed) steps=\(steps)")
    }

    private static func isLightColor(_ color: NSColor?, in appearance: NSAppearance) -> Bool {
        guard let color else { return false }
        var isLight = false
        appearance.performAsCurrentDrawingAppearance {
            guard let rgb = color.usingColorSpace(.sRGB) else { return }
            let luminance = 0.2126 * rgb.redComponent + 0.7152 * rgb.greenComponent + 0.0722 * rgb.blueComponent
            isLight = luminance > 0.5
        }
        return isLight
    }
}
#endif
