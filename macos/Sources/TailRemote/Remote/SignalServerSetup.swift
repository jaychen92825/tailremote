import Foundation

/// Getting a signaling server onto the user's own Cloudflare account. The app
/// brings the server's files and a prompt for the user's AI agent; the user
/// signs in to Cloudflare themselves, and the app never sees that account.
enum SignalServerSetup {
    static let defaultWorkerName = "tailremote-signal"

    /// The files to deploy (scripts/pack-signal-server.py). nil in a build
    /// without them, such as a bare `swift build`.
    static var folder: URL? {
        guard let url = Bundle.main.resourceURL?.appendingPathComponent("SignalServer", isDirectory: true),
              FileManager.default.fileExists(atPath: url.appendingPathComponent("wrangler.toml").path) else { return nil }
        return url
    }

    /// The Worker behind an address like name.account.workers.dev; nil for a
    /// server that runs elsewhere, or under a domain of its own.
    static func workerName(of server: URL?) -> String? {
        guard let labels = server?.host?.lowercased().split(separator: ".", omittingEmptySubsequences: false),
              labels.count == 4, labels[2] == "workers", labels[3] == "dev" else { return nil }
        let name = String(labels[0])
        // It goes into a command: only what a Worker's name can have.
        guard !name.isEmpty, name.unicodeScalars.allSatisfy({
            ("a"..."z").contains($0) || ("0"..."9").contains($0) || $0 == "-" || $0 == "_"
        }), !name.hasPrefix("-") else { return nil }
        return name
    }

    // MARK: Prompt

    /// What to paste to an AI agent that can run commands on this Mac.
    /// `updating` is the Worker to bring up to date; nil sets up a new one.
    static func prompt(folder: String, updating: String?, chinese: Bool) -> String {
        let name = updating ?? defaultWorkerName
        let quoted = "'" + folder.replacingOccurrences(of: "'", with: "'\\''") + "'"
        return chinese ? chinesePrompt(quoted, name, update: updating != nil) : englishPrompt(quoted, name, update: updating != nil)
    }

    private static func chinesePrompt(_ folder: String, _ name: String, update: Bool) -> String {
        let goal = update
            ? "请在这台 Mac 上，把我 Cloudflare 账号里的 TailRemote 信令服务器（Worker 名字：\(name)）更新到这个版本。"
            : "请在这台 Mac 上，帮我把 TailRemote 的信令服务器部署到我自己的 Cloudflare 账号。它只帮手机和这台 Mac 找到彼此，画面和操作不经过它。Cloudflare 免费版就够用。"
        let existing = update
            ? "运行 npx --yes wrangler@4 deployments list --name \(name)，确认账号里有这个 Worker。没有的话停下来问我，可能登录了别的账号。"
            : "运行 npx --yes wrangler@4 deployments list --name \(name)。提示不存在（code 10007）是正常的，继续。如果已经有了，先问我：是更新它，还是换一个名字。"
        let finish = update
            ? "告诉我更新好了。地址没有变，TailRemote 里不用改，手机也不用重新配对。"
            : "把地址（https:// 开头）单独一行发给我，并告诉我：打开 TailRemote 窗口，在「P2P 连接」里点「填写地址…」，粘贴进去。"
        return """
        \(goal)

        服务器文件已经在这台 Mac 上：
        \(folder)

        请按顺序做，上一步成功了再做下一步：
        1. 把这个文件夹复制到一个新的临时文件夹，后面都在副本里操作。不要改动原来的文件夹，它是应用的一部分，改了会破坏应用的签名。
        2. 运行 node --version。如果没有 Node.js，或者版本低于 22.19，先告诉我，我同意了再装。
        3. 运行 npx --yes wrangler@4 whoami。没有登录的话，运行 npx --yes wrangler@4 login，浏览器会打开，由我自己登录并同意。有多个账号时，问我用哪一个。
        4. \(existing)
        5. 运行 npx --yes wrangler@4 deploy --name \(name)。不要加 --temporary，那样部署的服务器一小时后就会消失。如果提示还没有 workers.dev 子域名，让我在它给出的网页里设置好，再继续。
        6. 检查部署后的地址：/healthz 应该返回 ok，首页应该能打开。刚部署好可能要等几分钟。
        7. \(finish)

        注意：
        - 不要向我要密码、验证码或 API 令牌，登录由我自己在浏览器里完成。
        - 不要升级套餐、添加付款方式或购买任何东西。
        - 只动这一个 Worker，不要改账号里的其他东西。
        - 哪一步失败了，就停下来，把原始报错告诉我。
        """
    }

    private static func englishPrompt(_ folder: String, _ name: String, update: Bool) -> String {
        let goal = update
            ? "On this Mac, please bring the TailRemote signaling server on my Cloudflare account (Worker name: \(name)) up to this version."
            : "On this Mac, please deploy TailRemote's signaling server to my own Cloudflare account. It only helps my phone and this Mac find each other; video and control don't go through it. Cloudflare's free plan is enough."
        let existing = update
            ? "Run npx --yes wrangler@4 deployments list --name \(name) to make sure this Worker is on the account. If it isn't, stop and ask me: I may be signed in to another account."
            : "Run npx --yes wrangler@4 deployments list --name \(name). That it doesn't exist (code 10007) is expected: go on. If it does exist, ask me first whether to update it or to use another name."
        let finish = update
            ? "Tell me it is up to date. The address is the same, so nothing changes in TailRemote and my phones stay paired."
            : "Give me the address (starting with https://) on a line of its own, and tell me to open the TailRemote window, click Enter Address… under P2P Access and paste it there."
        return """
        \(goal)

        The server's files are already on this Mac:
        \(folder)

        Do this in order, and go on only once a step has worked:
        1. Copy this folder to a new temporary folder and work only in the copy. Don't change the original: it is part of the app, and changing it breaks the app's signature.
        2. Run node --version. If Node.js is missing or older than 22.19, tell me, and install it only after I agree.
        3. Run npx --yes wrangler@4 whoami. If not signed in, run npx --yes wrangler@4 login: the browser opens, and I sign in and agree myself. If there are several accounts, ask me which one to use.
        4. \(existing)
        5. Run npx --yes wrangler@4 deploy --name \(name). Don't use --temporary: a server deployed that way is gone after an hour. If it says there is no workers.dev subdomain yet, let me set one up on the page it links to, then go on.
        6. Check the deployed address: /healthz should answer ok, and the front page should open. This can take a few minutes after the first deploy.
        7. \(finish)

        Please note:
        - Don't ask me for passwords, codes or API tokens. I sign in myself, in the browser.
        - Don't upgrade the plan, add a payment method or buy anything.
        - Touch only this one Worker, nothing else on the account.
        - If a step fails, stop and show me the original error.
        """
    }

    // MARK: Checking an address

    enum CheckResult: Equatable {
        case ok
        /// Something answers there, but not a TailRemote signaling server.
        case notOurs
        case unreachable(String)
    }

    /// Whether a signaling server answers at this address.
    static func check(_ signal: URL) async -> CheckResult {
        guard let origin = RemoteSettings.bootstrapOrigin(for: signal), let url = URL(string: origin + "/healthz") else { return .notOurs }
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 10
        config.timeoutIntervalForResource = 15
        let session = URLSession(configuration: config)
        defer { session.invalidateAndCancel() }
        do {
            let (data, response) = try await session.data(from: url)
            let isOK = (response as? HTTPURLResponse)?.statusCode == 200
                && String(decoding: data.prefix(16), as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines) == "ok"
            return isOK ? .ok : .notOurs
        } catch {
            return .unreachable(error.localizedDescription)
        }
    }
}
