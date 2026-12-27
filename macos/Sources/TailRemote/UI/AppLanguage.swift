import Foundation

@MainActor
final class AppLanguage {
    static let shared = AppLanguage()
    static let didChangeNotification = Notification.Name("TailRemoteAppLanguageDidChange")

    var overrideCode: String? {
        didSet {
            guard overrideCode != oldValue else { return }
            NotificationCenter.default.post(name: Self.didChangeNotification, object: nil)
        }
    }

    private init() {}

    nonisolated static func resolveSystem(_ preferredLanguages: [String] = Locale.preferredLanguages) -> String {
        for raw in preferredLanguages {
            if let matched = matchSupported(raw) {
                return matched
            }
        }
        return "en"
    }

    nonisolated static func matchSupported(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let lower = trimmed.lowercased()
        if lower.hasPrefix("zh") {
            if lower.contains("hant") || lower.contains("-tw") || lower.contains("_tw")
                || lower.contains("-hk") || lower.contains("_hk")
                || lower.contains("-mo") || lower.contains("_mo") {
                return "zh-Hant"
            }
            return "zh-Hans"
        }
        let base = lower.replacingOccurrences(of: "_", with: "-").split(separator: "-").first.map(String.init) ?? lower
        switch base {
        case "en", "ja", "ko", "de", "fr", "es", "pt":
            return base
        default:
            return nil
        }
    }

    var resolvedCode: String {
        overrideCode ?? Self.resolveSystem()
    }

    func t(_ key: String, _ args: [String: String] = [:]) -> String {
        let code = resolvedCode
        let raw = Self.strings[code]?[key] ?? Self.strings["en"]?[key] ?? key
        guard !args.isEmpty else { return raw }
        var out = raw
        for (k, v) in args {
            out = out.replacingOccurrences(of: "{\(k)}", with: v)
        }
        return out
    }

    func relativeTime(from date: Date, now: Date = Date()) -> String {
        let elapsed = max(0, Int(now.timeIntervalSince(date)))
        if elapsed < 60 { return t("time.justNow") }
        if elapsed < 3600 { return t("time.minAgo", ["n": "\(elapsed / 60)"]) }
        if elapsed < 86400 { return t("time.hourAgo", ["n": "\(elapsed / 3600)"]) }
        return t("time.dayAgo", ["n": "\(elapsed / 86400)"])
    }

    static func t(_ key: String, _ args: [String: String] = [:]) -> String {
        shared.t(key, args)
    }

    /// Texts of this fork's own features: Chinese or English.
    static func tr(_ en: String, _ zh: String) -> String {
        shared.resolvedCode.hasPrefix("zh") ? zh : en
    }

    /// Tailscale's states are compared by their English text, so they are
    /// made in English and translated here, where they are shown.
    static func shown(_ error: String) -> String {
        switch error {
        case "Connect to Tailscale.", "Connect Tailscale to continue.":
            return tr(error, "请先连接 Tailscale。")
        case TSAccess.AccessError.reconnecting.errorDescription:
            return tr(error, "Tailscale 正在重新连接…")
        case TSAccess.AccessError.notInstalled.errorDescription:
            return t("tailscale.notInstalled")
        case TSAccess.AccessError.tunRequired.errorDescription:
            return t("tailscale.tunRequired")
        case "Tailscale address unavailable.", "A Tailscale address and DNS name are required for HTTPS.":
            return tr(error, "这台 Mac 还没有可用的 Tailscale 地址。")
        case _ where error.contains("login.tailscale.com/admin/dns"):
            return t("tailscale.httpsRequired")
        default:
            return error
        }
    }
}
