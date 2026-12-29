import AppKit

// The card of the main window with the switches for a Mac that is used from
// somewhere else (see PlatformAway.swift and LoginWindowService.swift).

struct AwayState: Equatable {
    var stayAwake = false
    var onPower = true
    var lockAfter = false
    /// Some device can open the Lock Screen by itself.
    var canUnlock = false
    var mute = false
    /// The sound output in use has something to mute.
    var canMute = true
    /// Reachable before anyone logs in; nil where the app can't do that.
    var loginWindow: LoginWindowService.State?
    /// It works over P2P only.
    var p2p = true
    /// Another Mac can enter the disk password after a restart; nil where
    /// there is none to enter.
    var diskUnlock: Bool?

    /// Titles, shared with the menu of the menu bar icon.
    @MainActor static var title: String { AppLanguage.tr("When You’re Away", "人不在电脑前时") }
    @MainActor static var stayAwakeTitle: String { AppLanguage.tr("Stay awake while plugged in", "插电时不睡眠") }
    @MainActor static var lockAfterTitle: String { AppLanguage.tr("Lock when remote use ends", "远程结束后锁屏") }
    @MainActor static var muteTitle: String { AppLanguage.tr("Mute this Mac during remote use", "远程时这台 Mac 静音") }
    @MainActor static var loginWindowTitle: String { AppLanguage.tr("Connect at the login window", "登录界面也能连接") }
    @MainActor static var diskUnlockTitle: String { AppLanguage.tr("Unlock the disk from another Mac", "用另一台 Mac 解锁硬盘") }
}

@MainActor
final class AwayCard: NSObject {
    @MainActor
    final class Row: NSObject {
        let view: NSStackView
        let toggle = NSSwitch()
        let subtitle = HubTheme.makeLabel("", size: 11.5, color: .secondaryLabelColor, singleLine: false)
        private let badge: IconBadge
        private let symbol: String
        private let title = HubTheme.makeLabel("", size: 13, weight: .semibold)
        private var on = false
        var onToggle: ((Bool) -> Void)?

        init(symbol: String) {
            self.symbol = symbol
            badge = IconBadge(size: 28, cornerRadius: 8, symbol: symbol, symbolSize: 13, tone: .muted)
            let text = HubTheme.makeStack([title, subtitle], orientation: .vertical, alignment: .leading, spacing: 1)
            view = HubTheme.makeStack(
                [badge.view, text, HubTheme.makeSpacer(minWidth: 8, priority: .init(1)), toggle],
                orientation: .horizontal, alignment: .centerY, spacing: 10
            )
            super.init()
            // Card and window margins, badge, switch and the gaps between them.
            subtitle.preferredMaxLayoutWidth = HubTheme.windowWidth - 2 * (18 + 16) - 28 - 40 - 28
            subtitle.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
            toggle.controlSize = .small
            toggle.translatesAutoresizingMaskIntoConstraints = false
            toggle.target = self
            toggle.action = #selector(toggled(_:))
        }

        func update(title: String, detail: String, warning: Bool = false, help: String? = nil, on: Bool) {
            self.on = on
            self.title.stringValue = title
            subtitle.stringValue = detail
            subtitle.textColor = warning ? .systemOrange : .secondaryLabelColor
            badge.configure(symbol: symbol, tone: on ? .accent : .muted)
            toggle.state = on ? .on : .off
            toggle.setAccessibilityLabel(title)
            view.toolTip = help
        }

        @objc private func toggled(_ sender: NSSwitch) {
            let wanted = sender.state == .on
            sender.state = on ? .on : .off
            onToggle?(wanted)
        }
    }

    let view = NSView()
    let stayAwake = Row(symbol: "powerplug.fill")
    let lockAfter = Row(symbol: "lock.fill")
    let mute = Row(symbol: "speaker.slash.fill")
    let loginWindow = Row(symbol: "person.crop.circle.fill")
    private let loginWindowDivider = HubTheme.makeDivider(alpha: 0.45, leadingInset: 38)
    let diskUnlock = Row(symbol: "internaldrive.fill")
    private let diskUnlockDivider = HubTheme.makeDivider(alpha: 0.45, leadingInset: 38)
    private var rendered: AwayState?
    private var renderedLanguage: String?

    override init() {
        super.init()
        view.translatesAutoresizingMaskIntoConstraints = false
        let root = HubTheme.makeStack(
            [stayAwake.view, loginWindowDivider, loginWindow.view, diskUnlockDivider, diskUnlock.view,
             HubTheme.makeDivider(alpha: 0.45, leadingInset: 38), lockAfter.view,
             HubTheme.makeDivider(alpha: 0.45, leadingInset: 38), mute.view],
            orientation: .vertical, alignment: .width, spacing: 10
        )
        view.addSubview(root)
        root.pinEdges(to: view)
    }

    func update(state: HubState) {
        let away = state.away
        guard away != rendered || renderedLanguage != state.languageCode else { return }
        rendered = away
        renderedLanguage = state.languageCode

        stayAwake.update(
            title: AwayState.stayAwakeTitle,
            detail: away.stayAwake && !away.onPower
                ? AppLanguage.tr("On battery now. Works again when plugged in.", "现在用的是电池，接上电源后生效")
                : AppLanguage.tr("Your phone can always connect. The screen still turns off.", "手机随时能连上，屏幕照常熄灭"),
            help: AppLanguage.tr("Closing the lid still puts this Mac to sleep.", "合上盖子，Mac 仍然会睡眠。"),
            on: away.stayAwake
        )
        loginWindow.view.isHidden = away.loginWindow == nil
        loginWindowDivider.isHidden = away.loginWindow == nil
        let on = away.loginWindow != nil && away.loginWindow != .off
        loginWindow.update(
            title: AwayState.loginWindowTitle,
            detail: away.loginWindow == .outdated
                ? AppLanguage.tr("Changed in this version. Turn it off and on again to update it.", "这个版本有改动，关掉再打开一次就会更新")
                : on && !away.p2p
                ? AppLanguage.tr("Needs P2P Access, which is off", "要先打开「P2P 连接」才能用")
                : AppLanguage.tr("After a restart, before anyone has logged in to the desktop", "重启后还没登录桌面时，也能从手机连上"),
            warning: away.loginWindow == .outdated || on && !away.p2p,
            help: AppLanguage.tr("Turning it on asks for this Mac’s administrator password. With FileVault on, the disk password still comes first, typed at the Mac or over SSH.",
                                 "打开时要输一次这台 Mac 的管理员密码。开着 FileVault 时，仍要先在 Mac 上或用 SSH 输入磁盘密码。"),
            on: on
        )
        diskUnlock.view.isHidden = away.diskUnlock == nil
        diskUnlockDivider.isHidden = away.diskUnlock == nil
        // The switch is Remote Login's, which only System Settings can turn.
        diskUnlock.update(
            title: AwayState.diskUnlockTitle,
            detail: away.diskUnlock == true
                ? AppLanguage.tr("After a restart, connect your phone to another Mac at home and type the password there", "重启后停在硬盘密码时，手机连家里另一台 Mac 就能输入")
                : AppLanguage.tr("Needs Remote Login. This switch opens it in System Settings.", "要先打开系统的「远程登录」，点开关会打开那一页"),
            help: AppLanguage.tr("Connect the phone to this Mac once first, so that it knows it. Both Macs need TailRemote and the same network. The password isn’t saved.",
                                 "手机要先连过这台 Mac 一次，才认得它。两台 Mac 都要装 TailRemote，并在同一个网络里。密码不会保存。"),
            on: away.diskUnlock == true
        )
        let noKey = away.lockAfter && !away.canUnlock
        lockAfter.update(
            title: AwayState.lockAfterTitle,
            detail: noKey
                ? AppLanguage.tr("Set up Unlock From Your Phone too, or you’ll type the Mac password each time.",
                                 "建议把「手机解锁」也设好，不然每次连上都要手动输入 Mac 密码")
                : AppLanguage.tr("At once after Disconnect, or a minute after the connection is lost", "断开就锁；连接意外中断时，等 1 分钟再锁"),
            warning: noKey,
            help: AppLanguage.tr("Whichever side ends it. A phone that went to the background gets the time set for that first.",
                                 "不管从哪一边断开都会锁。手机切到后台时，先等完设定的保持时间再锁。"),
            on: away.lockAfter
        )
        mute.update(
            title: AwayState.muteTitle,
            detail: away.canMute
                ? AppLanguage.tr("Sound plays only on your device, and here again afterwards", "声音只在你手上的设备里放，结束后恢复")
                : AppLanguage.tr("The sound output in use now can’t be muted", "现在用的声音输出设备不能静音"),
            warning: away.mute && !away.canMute,
            on: away.mute
        )
    }
}
