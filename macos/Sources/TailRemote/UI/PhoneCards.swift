import AppKit

// The two cards of the main window that are about phones: pairing one for P2P
// access (no Tailscale), and letting one unlock this Mac.

// MARK: - State

struct P2PState: Equatable {
    enum Link: Equatable {
        case off, noServer, connecting, online
        case waiting(error: String)
    }

    struct Phone: Equatable {
        let id: String
        let name: String
        let paired: Date
        let lastSeen: Date?
        /// How it is connected right now; nil when it isn't.
        let path: String?
    }

    /// False where this app has no P2P access at all (the window self-test).
    var available = false
    var link: Link = .off
    var phones: [Phone] = []
    /// The link in the QR code; nil while no code is on show.
    var pairingLink: String?
    var copied = false

    var enabled: Bool { link != .off }
}

struct PhoneUnlockState: Equatable {
    struct Device: Equatable {
        let id: String
        let name: String
        let approved: Bool
    }

    var on = false
    var devices: [Device] = []
}

// MARK: - A phone in a list

@MainActor
private final class PhoneRow {
    let view = NSView()

    init(
        name: String,
        subtitle: String,
        tone: IconBadge.Tone,
        allow: (() -> Void)?,
        remove: @escaping () -> Void
    ) {
        view.translatesAutoresizingMaskIntoConstraints = false
        let badge = IconBadge(size: 28, cornerRadius: 8, symbol: "iphone", symbolSize: 13, tone: tone)
        let nameLabel = HubTheme.makeLabel(name, size: 13, weight: .semibold)
        let subtitleLabel = HubTheme.makeLabel(subtitle, size: 11.5, color: tone == .warning ? .systemOrange : .secondaryLabelColor)
        let text = HubTheme.makeStack([nameLabel, subtitleLabel], orientation: .vertical, alignment: .leading, spacing: 1)
        var views: [NSView] = [badge.view, text, HubTheme.makeSpacer(minWidth: 8, priority: .init(1))]
        if let allow {
            let title = AppLanguage.tr("Allow", "允许")
            let button = ModernButton(variant: .primary, compact: true, title: title, onClick: allow)
            button.customAccessibilityLabel = "\(title) \(name)"
            views.append(button)
        }
        let title = AppLanguage.tr("Remove", "移除")
        let button = ModernButton(variant: .secondary, compact: true, title: title, onClick: remove)
        button.customAccessibilityLabel = "\(title) \(name)"
        views.append(button)
        let row = HubTheme.makeStack(views, orientation: .horizontal, alignment: .centerY, spacing: 10)
        row.setCustomSpacing(8, after: views[views.count - 2])
        view.addSubview(row)
        row.pinEdges(to: view)
    }
}

@MainActor
private func replaceRows(in stack: NSStackView, with rows: [PhoneRow]) {
    for old in stack.arrangedSubviews {
        stack.removeArrangedSubview(old)
        old.removeFromSuperview()
    }
    for row in rows { stack.addArrangedSubview(row.view) }
    stack.isHidden = rows.isEmpty
}

// MARK: - P2P card

@MainActor
final class P2PShareCard: NSObject {
    let view = NSView()
    var onToggleEnabled: ((Bool) -> Void)?
    var onSetServer: (() -> Void)?
    var onPair: (() -> Void)?
    var onHideCode: (() -> Void)?
    var onCopyLink: (() -> Void)?
    var onRemovePhone: ((String) -> Void)?

    private let badge = IconBadge(
        size: 40, cornerRadius: 11,
        symbol: "iphone.radiowaves.left.and.right", symbolSize: 18, tone: .accent
    )
    private let titleLabel = HubTheme.makeLabel("", size: 15, weight: .semibold)
    private let subtitleLabel = HubTheme.makeLabel("", size: 12.5, color: .secondaryLabelColor)
    private let serverPill = HubActionControl()
    private let serverLabel = HubTheme.makeLabel("", size: 11, weight: .medium, color: .secondaryLabelColor)
    let enableSwitch = NSSwitch()

    private let body = HubTheme.makeStack(orientation: .vertical, alignment: .width, spacing: 14)
    let serverButton = ModernButton(variant: .primary)
    let codeRow: NSStackView
    private let stepOne = HubTheme.makeLabel("", size: 13, singleLine: false)
    private let stepTwo = HubTheme.makeLabel("", size: 13, singleLine: false)
    private let codeNote = HubTheme.makeLabel("", size: 11, color: .secondaryLabelColor, singleLine: false)
    private let copyButton = ModernButton(variant: .secondary, compact: true)
    private let hideButton = ModernButton(variant: .secondary, compact: true)
    private var qrBadge = QRCodeBadge(size: 156)
    private let phonesDivider = HubTheme.makeDivider(alpha: 0.45)
    private let phonesStack = HubTheme.makeStack(orientation: .vertical, alignment: .width, spacing: 10)
    let pairButton = ModernButton(variant: .secondary, leadingSymbol: "qrcode")
    private let pairRow: NSStackView
    private let serverRow: NSStackView
    private var renderedPhones: [P2PState.Phone]?
    private var isOn = false
    private var renderedLanguage: String?

    override init() {
        let numbered = [stepOne, stepTwo].enumerated().map { index, label in
            let number = HubTheme.makeLabel("\(index + 1)", size: 13, weight: .semibold, color: .secondaryLabelColor)
            number.setContentHuggingPriority(.required, for: .horizontal)
            number.setContentCompressionResistancePriority(.required, for: .horizontal)
            return HubTheme.makeStack([number, label], orientation: .horizontal, alignment: .firstBaseline, spacing: 8)
        }
        let steps = HubTheme.makeStack(numbered, orientation: .vertical, alignment: .leading, spacing: 8)
        let buttons = HubTheme.makeStack([copyButton, hideButton], orientation: .horizontal, alignment: .centerY, spacing: 8)
        let left = HubTheme.makeStack([steps, buttons, codeNote], orientation: .vertical, alignment: .leading, spacing: 14)
        left.setCustomSpacing(10, after: buttons)
        for stack in numbered + [steps, buttons, left] { stack.setHuggingPriority(.required, for: .vertical) }
        for (label, width) in [(stepOne, 220), (stepTwo, 220), (codeNote, 236)] as [(NSTextField, CGFloat)] {
            label.preferredMaxLayoutWidth = width
            label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        }
        codeRow = HubTheme.makeStack(
            [left, HubTheme.makeSpacer(minWidth: 14, priority: .init(1)), qrBadge.view],
            orientation: .horizontal, alignment: .centerY, spacing: 0
        )
        pairRow = HubTheme.makeStack([pairButton, HubTheme.makeSpacer(priority: .init(1))], orientation: .horizontal, alignment: .centerY)
        serverRow = HubTheme.makeStack([serverButton, HubTheme.makeSpacer(priority: .init(1))], orientation: .horizontal, alignment: .centerY)
        super.init()
        view.translatesAutoresizingMaskIntoConstraints = false

        serverPill.wantsLayer = true
        serverPill.translatesAutoresizingMaskIntoConstraints = false
        serverPill.isPill = true
        serverPill.tracksHover = true
        serverLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        serverPill.addSubview(serverLabel)
        serverLabel.pinEdges(to: serverPill, horizontal: 7, vertical: 2)
        serverPill.hoverLabel = serverLabel
        serverPill.hoverFill = (.labelColor, 0.06, 0.11)
        serverPill.onClick = { [weak self] in self?.onSetServer?() }

        enableSwitch.controlSize = .small
        enableSwitch.translatesAutoresizingMaskIntoConstraints = false
        enableSwitch.target = self
        enableSwitch.action = #selector(switchToggled(_:))

        serverButton.onClick = { [weak self] in self?.onSetServer?() }
        pairButton.onClick = { [weak self] in self?.onPair?() }
        hideButton.onClick = { [weak self] in self?.onHideCode?() }
        copyButton.onClick = { [weak self] in self?.onCopyLink?() }

        let titleRow = HubTheme.makeStack([titleLabel, serverPill], orientation: .horizontal, alignment: .centerY, spacing: 6)
        let text = HubTheme.makeStack([titleRow, subtitleLabel], orientation: .vertical, alignment: .leading, spacing: 2)
        let header = HubTheme.makeStack(
            [badge.view, text, HubTheme.makeSpacer(minWidth: 8), enableSwitch],
            orientation: .horizontal, alignment: .centerY, spacing: 12
        )

        for item in [HubTheme.makeDivider(alpha: 0.45), serverRow, codeRow, phonesDivider, phonesStack, pairRow] {
            body.addArrangedSubview(item)
        }
        let root = HubTheme.makeStack([header, body], orientation: .vertical, alignment: .width, spacing: 14)
        view.addSubview(root)
        root.pinEdges(to: view)
    }

    func update(state: HubState, lang: AppLanguage) {
        let p2p = state.p2p
        let languageChanged = renderedLanguage != state.languageCode
        renderedLanguage = state.languageCode

        titleLabel.stringValue = AppLanguage.tr("P2P Access", "P2P 连接")
        serverLabel.stringValue = AppLanguage.tr("Server", "服务器")
        serverPill.toolTip = AppLanguage.tr("Change the signaling server", "更改信令服务器")
        serverPill.isHidden = !p2p.enabled || p2p.link == .noServer
        badge.configure(symbol: "iphone.radiowaves.left.and.right", tone: p2p.enabled ? .accent : .muted)
        isOn = p2p.enabled
        enableSwitch.state = isOn ? .on : .off
        enableSwitch.setAccessibilityLabel(titleLabel.stringValue)

        subtitleLabel.textColor = .secondaryLabelColor
        subtitleLabel.toolTip = nil
        switch p2p.link {
        case .off:
            subtitleLabel.stringValue = AppLanguage.tr("Reach this Mac from any network, without Tailscale",
                                                       "手机在任何网络都能连，不用装 Tailscale")
        case .noServer:
            subtitleLabel.stringValue = AppLanguage.tr("Add your signaling server first", "先填信令服务器的地址")
            subtitleLabel.textColor = .systemOrange
        case .connecting:
            subtitleLabel.stringValue = AppLanguage.tr("Connecting to the signaling server…", "正在连接信令服务器…")
        case .waiting(let error):
            subtitleLabel.stringValue = AppLanguage.tr("Can’t reach the signaling server, trying again", "连不上信令服务器，正在自动重试")
            subtitleLabel.textColor = .systemOrange
            subtitleLabel.toolTip = error
        case .online:
            subtitleLabel.stringValue = AppLanguage.tr("Ready. Your phone can connect from any network", "已就绪，手机在任何网络都能连")
        }

        serverRow.isHidden = p2p.link != .noServer
        serverButton.configure(title: AppLanguage.tr("Set Server…", "填写服务器地址…"))

        codeRow.isHidden = p2p.pairingLink == nil
        qrBadge.update(url: p2p.pairingLink)
        if p2p.pairingLink != nil {
            stepOne.stringValue = AppLanguage.tr("Scan this code with the phone’s camera and open the page", "用手机相机扫这个码，打开网页")
            stepTwo.stringValue = AppLanguage.tr("Click Allow on this Mac", "在这台 Mac 上点「允许」")
            codeNote.stringValue = AppLanguage.tr("Each code works once and is replaced after 5 minutes. Don’t share it.",
                                                  "每个码只能用一次，5 分钟后自动更换。不要发给别人。")
            copyButton.variant = p2p.copied ? .success : .secondary
            copyButton.setStableWidth(forTitles: [lang.t("share.copyLink"), lang.t("share.copied")], leadingSymbols: ["link", "checkmark"])
            copyButton.configure(title: lang.t(p2p.copied ? "share.copied" : "share.copyLink"), leadingSymbol: p2p.copied ? "checkmark" : "link")
            hideButton.configure(title: AppLanguage.tr("Cancel", "取消"))
            // The first phone's code is what this page is for: nothing to go back to.
            hideButton.isHidden = p2p.phones.isEmpty
        }

        let phones = p2p.enabled ? p2p.phones : []
        if phones != renderedPhones || languageChanged {
            renderedPhones = phones
            replaceRows(in: phonesStack, with: phones.map { phone in
                PhoneRow(
                    name: phone.name,
                    subtitle: phone.path.map { AppLanguage.tr("Connected · \($0)", "正在使用 · \($0)") }
                        ?? phone.lastSeen.map { AppLanguage.tr("Last connected \(lang.relativeTime(from: $0))", "上次连接：\(lang.relativeTime(from: $0))") }
                        ?? AppLanguage.tr("Paired", "已配对"),
                    tone: phone.path == nil ? .muted : .success,
                    allow: nil,
                    remove: { [weak self] in self?.onRemovePhone?(phone.id) }
                )
            })
        }
        phonesDivider.isHidden = phones.isEmpty || codeRow.isHidden
        pairButton.configure(title: AppLanguage.tr("Pair a Phone", "配对新手机"), leadingSymbol: "qrcode")
        pairButton.isEnabled = p2p.link == .online
        pairRow.isHidden = phones.isEmpty || !codeRow.isHidden
        // Connecting with no phone yet: nothing to put under the line.
        body.isHidden = serverRow.isHidden && codeRow.isHidden && phones.isEmpty
    }

    @objc private func switchToggled(_ sender: NSSwitch) {
        let wanted = sender.state == .on
        // Stays as it was if the question about the server is cancelled.
        sender.state = isOn ? .on : .off
        onToggleEnabled?(wanted)
    }
}

// MARK: - Unlock card

@MainActor
final class PhoneUnlockCard: NSObject {
    let view = NSView()
    var onToggle: ((Bool) -> Void)?
    var onAllow: ((String) -> Void)?
    var onRemove: ((String) -> Void)?
    var onChangePassword: (() -> Void)?

    private let badge = IconBadge(size: 40, cornerRadius: 11, symbol: "lock.iphone", symbolSize: 18, tone: .accent)
    private let titleLabel = HubTheme.makeLabel("", size: 15, weight: .semibold)
    private let subtitleLabel = HubTheme.makeLabel("", size: 12.5, color: .secondaryLabelColor)
    private let passwordPill = HubActionControl()
    private let passwordLabel = HubTheme.makeLabel("", size: 11, weight: .medium, color: .secondaryLabelColor)
    let unlockSwitch = NSSwitch()
    private let body = HubTheme.makeStack(orientation: .vertical, alignment: .width, spacing: 12)
    let hintLabel = HubTheme.makeLabel("", size: 12.5, color: .secondaryLabelColor, singleLine: false)
    let devicesStack = HubTheme.makeStack(orientation: .vertical, alignment: .width, spacing: 10)
    private var rendered: PhoneUnlockState?
    private var renderedLanguage: String?

    override init() {
        super.init()
        view.translatesAutoresizingMaskIntoConstraints = false

        passwordPill.wantsLayer = true
        passwordPill.translatesAutoresizingMaskIntoConstraints = false
        passwordPill.isPill = true
        passwordPill.tracksHover = true
        passwordLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
        passwordPill.addSubview(passwordLabel)
        passwordLabel.pinEdges(to: passwordPill, horizontal: 7, vertical: 2)
        passwordPill.hoverLabel = passwordLabel
        passwordPill.hoverFill = (.labelColor, 0.06, 0.11)
        passwordPill.onClick = { [weak self] in self?.onChangePassword?() }

        unlockSwitch.controlSize = .small
        unlockSwitch.translatesAutoresizingMaskIntoConstraints = false
        unlockSwitch.target = self
        unlockSwitch.action = #selector(switchToggled(_:))

        let titleRow = HubTheme.makeStack([titleLabel, passwordPill], orientation: .horizontal, alignment: .centerY, spacing: 6)
        let text = HubTheme.makeStack([titleRow, subtitleLabel], orientation: .vertical, alignment: .leading, spacing: 2)
        let header = HubTheme.makeStack(
            [badge.view, text, HubTheme.makeSpacer(minWidth: 8), unlockSwitch],
            orientation: .horizontal, alignment: .centerY, spacing: 12
        )
        hintLabel.preferredMaxLayoutWidth = HubTheme.windowWidth - 2 * (18 + 16)
        hintLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        for item in [HubTheme.makeDivider(alpha: 0.45), hintLabel, devicesStack] { body.addArrangedSubview(item) }
        let root = HubTheme.makeStack([header, body], orientation: .vertical, alignment: .width, spacing: 14)
        view.addSubview(root)
        root.pinEdges(to: view)
    }

    func update(state: HubState) {
        let unlock = state.unlock
        // Also puts back a switch that was clicked but not confirmed.
        unlockSwitch.state = unlock.on ? .on : .off
        guard unlock != rendered || renderedLanguage != state.languageCode else { return }
        rendered = unlock
        renderedLanguage = state.languageCode

        titleLabel.stringValue = AppLanguage.tr("Unlock From Your Phone", "手机解锁")
        unlockSwitch.setAccessibilityLabel(titleLabel.stringValue)
        passwordLabel.stringValue = AppLanguage.tr("Change password", "更改密码")
        passwordPill.toolTip = AppLanguage.tr("Changed your Mac password? Save the new one here.", "Mac 密码改过以后，在这里保存新密码。")
        passwordPill.isHidden = !unlock.on
        badge.configure(symbol: "lock.iphone", tone: unlock.on ? .accent : .muted)

        let waiting = unlock.devices.filter { !$0.approved }.count
        let ready = unlock.devices.count - waiting
        subtitleLabel.textColor = unlock.on && waiting > 0 ? .systemOrange : .secondaryLabelColor
        if !unlock.on {
            subtitleLabel.stringValue = AppLanguage.tr("Unlock this Mac with your phone’s fingerprint or face",
                                                       "锁屏时，用手机的指纹或面容解锁这台 Mac")
        } else if waiting > 0 {
            subtitleLabel.stringValue = AppLanguage.tr(waiting == 1 ? "1 device is waiting for you to allow it" : "\(waiting) devices are waiting for you to allow them",
                                                       "\(waiting) 台设备在等你允许")
        } else if ready > 0 {
            subtitleLabel.stringValue = AppLanguage.tr(ready == 1 ? "1 device can unlock this Mac" : "\(ready) devices can unlock this Mac",
                                                       "\(ready) 台设备可以解锁这台 Mac")
        } else {
            subtitleLabel.stringValue = AppLanguage.tr("On. One step left: set up your phone", "已开启，还差一步：设置手机")
        }

        hintLabel.isHidden = !unlock.devices.isEmpty
        hintLabel.stringValue = AppLanguage.tr(
            "Connect from the phone, tap ⋯ and Set up unlock, then click Allow on this Mac.",
            "用手机连上这台 Mac，点「⋯」里的「设置解锁」，再回到这台 Mac 点「允许」。")
        body.isHidden = !unlock.on
        replaceRows(in: devicesStack, with: unlock.on ? unlock.devices.map { device in
            PhoneRow(
                name: device.name,
                subtitle: device.approved ? AppLanguage.tr("Can unlock this Mac", "可以解锁") : AppLanguage.tr("Waiting for you to allow it", "等待允许"),
                tone: device.approved ? .muted : .warning,
                allow: device.approved ? nil : { [weak self] in self?.onAllow?(device.id) },
                remove: { [weak self] in self?.onRemove?(device.id) }
            )
        } : [])
    }

    @objc private func switchToggled(_ sender: NSSwitch) {
        let wanted = sender.state == .on
        // Asks first (the Mac password, or whether to turn it off).
        sender.state = rendered?.on == true ? .on : .off
        onToggle?(wanted)
    }
}
