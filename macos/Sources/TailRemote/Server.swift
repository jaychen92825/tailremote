import CoreGraphics
import CryptoKit
import Darwin
import Foundation
import ImageIO

struct HostRequest: Sendable {
    let method: String
    let path: String
    let body: Data
    let local: Bool
    let direct: Bool
    let authorization: DirectAuthorization?
    let isTLS: Bool
    let clientIP: String?
    let hostHeader: String?
    let query: [String: String]
    /// Paired phone id when the request came through the native P2P tunnel
    /// (then direct is true and there is no authorization).
    let remotePeer: String?
    /// That tunnel runs over Tailscale, because no direct path worked.
    let remoteOverTailscale: Bool

    init(
        method: String,
        path: String,
        body: Data,
        local: Bool,
        direct: Bool,
        authorization: DirectAuthorization? = nil,
        isTLS: Bool = false,
        clientIP: String?,
        hostHeader: String?,
        query: [String: String] = [:],
        remotePeer: String? = nil,
        remoteOverTailscale: Bool = false
    ) {
        self.method = method
        self.path = path
        self.body = body
        self.local = local
        self.direct = direct
        self.authorization = authorization
        self.isTLS = isTLS
        self.clientIP = clientIP
        self.hostHeader = hostHeader
        self.query = query
        self.remotePeer = remotePeer
        self.remoteOverTailscale = remoteOverTailscale
    }
}

struct HostResponse: Sendable {
    let status: Int
    let headers: [String: String]
    var body = Data()
    var file: HTTPFileBody?

    init(status: Int, headers: [String: String], body: Data = Data(), file: HTTPFileBody? = nil) {
        self.status = status
        self.headers = headers
        self.body = body
        self.file = file
    }

    @inline(never)
    init(status: Int, type: String, body: Data, extraHeaders: [String: String] = [:]) {
        var headers: [String: String] = [
            "content-type": type,
            "cache-control": "no-store",
            "x-frame-options": "DENY",
            "x-content-type-options": "nosniff"
        ]
        for (key, value) in extraHeaders {
            headers[key.lowercased()] = value
        }
        self.status = status
        self.headers = headers
        self.body = body
    }

    @inline(never)
    static func json(_ value: Any, status: Int = 200, extraHeaders: [String: String] = [:]) throws -> Self {
        Self(status: status, type: "application/json", body: try JSONSerialization.data(withJSONObject: value), extraHeaders: extraHeaders)
    }

    @inline(never)
    static func error(_ message: String, status: Int, code: String? = nil, authRequired: Bool = false, extraHeaders: [String: String] = [:]) -> Self {
        var fields: [String: Any] = ["error": message]
        if let code { fields["code"] = code }
        if authRequired { fields["authRequired"] = true }
        return Self(status: status, type: "application/json", body: (try? JSONSerialization.data(withJSONObject: fields)) ?? Data(), extraHeaders: extraHeaders)
    }
}

actor HostHTTPServer {
    typealias Handler = @Sendable (HostRequest) async throws -> HostResponse
    typealias UploadCreator = @Sendable (String, String, String?, String?, Bool, String?) async throws -> (url: URL, handle: FileHandle?, relativePath: String, releaseLease: (@Sendable () -> Void)?)
    typealias DownloadLookup = @Sendable (String) async -> (url: URL, name: String)?
    /// A file for a viewer on the P2P connection; `fetched` is how far it gets
    /// with the piece it asks for.
    typealias PieceLookup = @Sendable (_ token: String, _ fetched: Int64) async -> FileOnOffer?
    typealias TailscaleProxyVerifier = @Sendable (_ clientIP: String, _ clientPort: UInt16, _ serverPort: UInt16) -> Bool

    private let listener: TailHTTPServer
    private let pacer: HTTPTransferPacer
    private var directListener: TailHTTPServer?
    private var directTask: Task<Void, Never>?
    private let directAdvertiser = DirectNetworkAdvertiser()
    var auth: DirectAuth
    let credentials: DirectCredentials
    let prompt: PairPrompt
    let onDeny: @MainActor @Sendable (String) -> Void
    let onRevoke: @MainActor @Sendable (String) -> Void
    private(set) var identity: DirectIdentity?
    var directConfig = DirectNetworkConfig()
    private(set) var directBoundPort: UInt16 = 0
    private var directGeneration: UInt64 = 0
    var authFailures: [String: [Date]] = [:]

    private let webRoot: URL
    private let handler: Handler
    private let createUpload: UploadCreator
    private let downloadLookup: DownloadLookup
    private let pieceLookup: PieceLookup
    private let partialUploads: PartialUploads
    /// Whether a viewer may put files on this Mac: not while another one operates it.
    private let mayUpload: @Sendable (_ clientIP: String?, _ direct: Bool) async -> Bool
    private let appleTouchIconProvider: (@Sendable () -> Data?)?
    private let tailscaleProxyVerifier: TailscaleProxyVerifier
    nonisolated let localKey: String
    private let localKeyURL: URL?
    private var persistedLocalKey = false
    private var stopped = false
    private var remoteOrigin: String?
    private var remoteAvailable = false

    /// Thread-safe lazily-cached 180×180 PNG rendered once from `TailRemote.icns` in the app bundle.
    static let cachedAppleTouchIconPNG: Data? = {
        guard let url = Bundle.main.url(forResource: "TailRemote", withExtension: "icns") else {
            return nil
        }
        return renderAppleTouchIconPNG(from: url)
    }()

    static func renderAppleTouchIconPNG(from icnsURL: URL, size: Int = 180) -> Data? {
        guard let source = CGImageSourceCreateWithURL(icnsURL as CFURL, nil),
              let cgImage = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
            return nil
        }
        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil,
            width: size,
            height: size,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            return nil
        }
        ctx.interpolationQuality = .high
        ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: size, height: size))
        guard let scaled = ctx.makeImage(),
              let data = CFDataCreateMutable(nil, 0),
              let dest = CGImageDestinationCreateWithData(data, "public.png" as CFString, 1, nil) else {
            return nil
        }
        CGImageDestinationAddImage(dest, scaled, nil)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return data as Data
    }

    init(
        webRoot: URL,
        port: UInt16 = TSAccess.localPort,
        handler: @escaping Handler,
        createUpload: @escaping UploadCreator,
        downloadLookup: @escaping DownloadLookup,
        pieceLookup: @escaping PieceLookup = { _, _ in nil },
        partialUploads: PartialUploads = PartialUploads(),
        mayUpload: @escaping @Sendable (_ clientIP: String?, _ direct: Bool) async -> Bool = { _, _ in true },
        appleTouchIconProvider: (@Sendable () -> Data?)? = nil,
        pacer: HTTPTransferPacer = .shared,
        tailscaleProxyVerifier: @escaping TailscaleProxyVerifier = {
            TailscaleProxyPeer.isTrustedLoopbackProxy(clientIP: $0, clientPort: $1, serverPort: $2)
        },
        localKey: String = LocalKeyStore.generateKey(),
        localKeyURL: URL? = nil,
        settings: URL = SettingsStore.defaultURL,
        prompt: PairPrompt = .system,
        denied: DirectDenyList = .process,
        onDeny: @escaping @MainActor @Sendable (String) -> Void = { _ in },
        onRevoke: @escaping @MainActor @Sendable (String) -> Void = { _ in }
    ) {
        self.credentials = DirectCredentials(settings: settings)
        self.prompt = prompt
        self.auth = DirectAuth(denied: denied)
        self.onDeny = onDeny
        self.onRevoke = onRevoke
        self.pacer = pacer
        self.listener = TailHTTPServer(host: "127.0.0.1", port: port, pacer: pacer)
        self.webRoot = webRoot
        self.handler = handler
        self.createUpload = createUpload
        self.downloadLookup = downloadLookup
        self.pieceLookup = pieceLookup
        self.partialUploads = partialUploads
        self.mayUpload = mayUpload
        self.appleTouchIconProvider = appleTouchIconProvider
        self.tailscaleProxyVerifier = tailscaleProxyVerifier
        self.localKey = localKey
        self.localKeyURL = localKeyURL
    }

    func revoke(_ id: String) async throws {
        try credentials.revoke(id)
        auth.revoke(id)
        await onRevoke(id)
    }

    func setRemoteURL(_ url: URL?) {
        remoteOrigin = url?.absoluteString
        remoteAvailable = url != nil
        syncAdvertiser()
    }

    func markRemoteUnavailable() {
        remoteAvailable = false
        syncAdvertiser()
    }

    private func loadIdentity() throws -> DirectIdentity {
        if let identity { return identity }
        if credentials.settings == SettingsStore.defaultURL { return try DirectIdentity.shared.get() }
        return try DirectIdentity(settings: credentials.settings)
    }

    private func syncAdvertiser() {
        if identity == nil, remoteAvailable { identity = try? loadIdentity() }
        directAdvertiser.sync(
            remoteURL: remoteAvailable ? remoteOrigin : nil,
            directPort: directConfig.enabled ? directBoundPort : nil,
            deviceId: identity?.deviceID ?? SettingsStore.localDeviceID, hostKey: identity?.hostKey
        )
    }
    func waitUntilListening() async throws { try await listener.waitUntilListening() }

    var listeningPort: UInt16? {
        get async {
            await listener.listeningPort
        }
    }

    func stop() async {
        stopped = true
        auth.reset()
        directGeneration &+= 1
        directConfig.enabled = false
        remoteOrigin = nil
        remoteAvailable = false
        await stopDirect()
        await listener.stop()
        if persistedLocalKey, let localKeyURL {
            LocalKeyStore.remove(at: localKeyURL, matching: localKey)
            persistedLocalKey = false
        }
    }

    func run() async throws {
        defer {
            if persistedLocalKey, let localKeyURL {
                LocalKeyStore.remove(at: localKeyURL, matching: localKey)
                persistedLocalKey = false
            }
        }
        try await listener.run(onListening: { try await self.persistLocalKey() }) {
            request in await self.httpResponse(to: request)
        }
    }

    private func persistLocalKey() throws {
        guard !stopped else { throw CancellationError() }
        if let localKeyURL {
            try LocalKeyStore.write(localKey, to: localKeyURL)
            persistedLocalKey = true
        }
    }

    func configureDirect(_ config: DirectNetworkConfig) async throws {
        directGeneration &+= 1
        let gen = directGeneration

        if !config.enabled {
            auth.reset()
            directConfig = config
            clearAllAuthFailures()
            await stopDirect()
            return
        }

        let listenerAlive: Bool
        if let directListener {
            listenerAlive = await directListener.listeningPort != nil
        } else {
            listenerAlive = false
        }
        guard gen == directGeneration else { return }

        let needsRestart = !listenerAlive || directConfig.port != config.port
        guard needsRestart else {
            if directConfig.token != config.token { auth.reset() }
            directConfig = config
            clearAllAuthFailures()
            directBoundPort = await directListener?.listeningPort ?? config.port
            guard gen == directGeneration else { return }
            syncAdvertiser()
            return
        }

        // Start the new listener before stopping the existing one.
        let key = try loadIdentity()
        let newServer = TailHTTPServer(host: "0.0.0.0", port: config.port, reuse: true, pacer: pacer, identity: key)
        let newTask = Task {
            do { try await newServer.run { request in await self.httpResponseDirect(to: request) } }
            catch is CancellationError { }
            catch {
                NSLog("TailRemote Direct HTTP: %@", error.localizedDescription)
            }
        }
        do {
            try await newServer.waitUntilListening()
        } catch {
            await newServer.stop()
            newTask.cancel()
            throw error
        }

        let boundPort = await newServer.listeningPort ?? config.port
        guard gen == directGeneration else {
            await newServer.stop()
            newTask.cancel()
            return
        }

        let oldServer = directListener
        let oldTask = directTask
        identity = key
        if directConfig.token != config.token { auth.reset() }
        directListener = newServer
        directTask = newTask
        directConfig = config
        directBoundPort = boundPort
        clearAllAuthFailures()
        syncAdvertiser()

        if let oldServer {
            await oldServer.stop()
        }
        oldTask?.cancel()
    }

    private func stopDirect() async {
        directBoundPort = 0
        syncAdvertiser()
        let server = directListener
        let task = directTask
        directListener = nil
        directTask = nil
        if let server {
            await server.stop()
        }
        task?.cancel()
    }

    // MARK: - Loopback & Tailscale Serve Handler

    private func httpResponse(to request: HTTPRequest) async -> HostResponse {
        let headers = request.headers
        // Serve passes the original authority. Never accept a public Funnel request.
        guard headers["tailscale-funnel-request"] == nil,
              let host = headers["host"] else {
            return .error("Private connection required.", status: 403)
        }
        let boundPort = await listeningPort
        let localAuthority = boundPort.map { "127.0.0.1:\($0)" }
        let localSecretOk = !localKey.isEmpty
            && headers["x-tailremote-local"].map { DirectNetworkConfig.constantTimeEqual($0, localKey) } == true
        let local = host == localAuthority && headers["x-forwarded-for"] == nil && localSecretOk
        let origin = (local ? "http://" : "https://") + host
        let isVerifiedRemote = !local
            && origin == remoteOrigin
            && headers["x-forwarded-for"] != nil
            && boundPort.map { tailscaleProxyVerifier(request.clientIP, request.clientPort, $0) } == true
        guard local || isVerifiedRemote else {
            return .error("Unknown host.", status: 403)
        }
        if !local && !remoteAvailable {
            if request.path.hasPrefix("/api/") && request.method != "GET",
               !originMatches(headers["origin"], expected: origin) {
                return .error("Open this action from TailRemote.", status: 403)
            }
            return .error(
                TSAccess.AccessError.reconnecting.errorDescription ?? "Tailscale is reconnecting...",
                status: 503,
                extraHeaders: ["Retry-After": "5"]
            )
        }

        let clientIP = headers["x-forwarded-for"]?.split(separator: ",").last?
            .trimmingCharacters(in: .whitespaces)
        return await response(to: request, local: local, direct: false, origin: origin, clientIP: clientIP, hostHeader: host)
    }

    func originMatches(_ actual: String?, expected: String) -> Bool {
        guard let actual else { return false }
        return actual.lowercased() == expected.lowercased()
    }

    // MARK: - Shared File & API Handlers

    private nonisolated func handleFileUpload(_ request: HTTPRequest) async -> HostResponse {
        let filename = request.headers["x-filename"] ?? "file"
        let relativePath = request.headers["x-relative-path"]
        let transferId = request.headers["x-transfer-id"]
        let isDirectory = (request.headers["x-entry-type"] ?? "").lowercased() == "directory"
        let destination = (request.headers["x-destination"] ?? "downloads").lowercased()
        let destinationPath = request.headers["x-destination-path"]
        do {
            let (targetURL, handle, storedPath, releaseLease) = try await createUpload(filename, destination, relativePath, transferId, isDirectory, destinationPath)
            defer { releaseLease?() }
            var bytesWritten: Int64 = 0
            if isDirectory || handle == nil {
                while (try await request.nextBodyChunk()) != nil {}
                return try .json([
                    "name": targetURL.lastPathComponent,
                    "path": storedPath,
                    "destination": destination,
                    "size": 0
                ])
            }
            let fileHandle = handle!
            let writeThreshold = 65536
            var pending = Data()
            do {
                while let chunk = try await request.nextBodyChunk() {
                    try await pacer.pace(bytes: chunk.count)
                    let batch: Data
                    if pending.isEmpty && chunk.count >= writeThreshold {
                        batch = chunk
                    } else {
                        pending.append(chunk)
                        guard pending.count >= writeThreshold else { continue }
                        batch = pending
                        pending = Data()
                    }
                    try await HTTPFileIO.run { try fileHandle.write(contentsOf: batch) }
                    bytesWritten += Int64(batch.count)
                }
                let tail = pending
                try await HTTPFileIO.run {
                    if !tail.isEmpty { try fileHandle.write(contentsOf: tail) }
                    try fileHandle.close()
                }
                bytesWritten += Int64(tail.count)
            } catch {
                try? await HTTPFileIO.run {
                    try? fileHandle.close()
                    try FileManager.default.removeItem(at: targetURL)
                }
                throw error
            }
            return try .json([
                "name": targetURL.lastPathComponent,
                "path": storedPath,
                "destination": destination,
                "size": bytesWritten
            ])
        } catch let error as TailHTTPConnection.FramingError {
            return .error("Invalid HTTP request body.", status: error.status)
        } catch let error as PlatformError {
            return .error(error.localizedDescription, status: error.status)
        } catch {
            return .error(error.localizedDescription, status: 500)
        }
    }

    private nonisolated func handleFileDownload(_ request: HTTPRequest) async -> HostResponse {
        guard let token = request.query["token"], !token.isEmpty,
              let entry = await downloadLookup(token),
              let body = try? await HTTPFileIO.run({ try HTTPFileBody(url: entry.url) }) else {
            return .error("File is no longer available.", status: 404)
        }
        let encoded = entry.name.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? "download"
        var asciiFallback = ""
        asciiFallback.reserveCapacity(entry.name.count)
        for ch in entry.name {
            asciiFallback.append(ch.isASCII && ch != "\"" ? ch : "_")
        }
        return HostResponse(
            status: 200,
            headers: [
                "content-type": "application/octet-stream",
                "cache-control": "no-store",
                "x-frame-options": "DENY",
                "content-disposition": "attachment; filename=\"\(asciiFallback)\"; filename*=UTF-8''\(encoded)"
            ],
            file: body
        )
    }

    /// Files over the P2P connection, in pieces (see PlatformFilePieces):
    /// `begin`, `part`, `finish` and `cancel` for one the viewer sends, GET
    /// `part` for one it fetches. nil: not one of these.
    private nonisolated func tunnelFiles(_ request: RemoteTunnelRequest, owner: String) async -> HostResponse? {
        let id = request.query["id"] ?? ""
        do {
            switch (request.method, request.path) {
            case ("POST", "/api/files/begin"):
                guard await mayUpload(owner, true) else { return HostController.watchingOnly }
                let body = try JSONObject.decode(request.body)
                var target = PartialUploads.Target(filename: (body["name"] as? String) ?? "file")
                target.destination = ((body["destination"] as? String) ?? target.destination).lowercased()
                target.relativePath = body["relativePath"] as? String
                target.transferId = body["transferId"] as? String
                target.destinationPath = body["destinationPath"] as? String
                if (body["directory"] as? Bool) == true {
                    let made = try await createUpload(target.filename, target.destination, target.relativePath, target.transferId, true, target.destinationPath)
                    made.releaseLease?()
                    return try Self.stored(.init(name: made.url.lastPathComponent, path: made.relativePath, destination: target.destination, size: 0))
                }
                guard let size = (body["size"] as? NSNumber)?.int64Value else { throw PlatformError("Invalid file size.", status: 400) }
                switch try await partialUploads.begin(owner: owner, id: id, size: size, target: target) {
                case .received(let bytes): return try .json(["received": bytes])
                case .stored(let result): return try Self.stored(result)
                }
            case ("POST", "/api/files/part"):
                guard let offset = Int64(request.query["offset"] ?? "") else { throw PlatformError("Invalid piece of a file.", status: 400) }
                return try .json(["received": try await partialUploads.write(owner: owner, id: id, offset: offset, data: request.body)])
            case ("POST", "/api/files/finish"):
                return try Self.stored(try await partialUploads.finish(owner: owner, id: id, create: createUpload))
            case ("POST", "/api/files/cancel"):
                await partialUploads.cancel(owner: owner, id: id)
                return try .json([:] as [String: String])
            case ("GET", "/api/files/part"):
                guard let offset = Int64(request.query["offset"] ?? ""), let length = Int(request.query["length"] ?? ""),
                      (0...PartialUploads.maxSize).contains(offset), length > 0 else {
                    throw PlatformError("Invalid piece of a file.", status: 400)
                }
                guard let file = await pieceLookup(request.query["token"] ?? "", offset + Int64(min(length, PartialUploads.maxPiece))) else {
                    throw PlatformError("File is no longer available.", status: 404)
                }
                let data = try await HTTPFileIO.run { try file.piece(offset: offset, length: length) }
                return HostResponse(status: 200, type: "application/octet-stream", body: data)
            case (_, "/api/files/upload"), (_, "/api/files/download"):
                return .error("Files go in pieces over this connection.", status: 501)
            default:
                return nil
            }
        } catch let error as PlatformError {
            return .error(error.localizedDescription, status: error.status)
        } catch {
            return .error(error.localizedDescription, status: 500)
        }
    }

    private nonisolated static func stored(_ file: PartialUploads.Stored) throws -> HostResponse {
        try .json(["done": true, "name": file.name, "path": file.path, "destination": file.destination, "size": file.size] as [String: Any])
    }

    private static func staticResource(for path: String) -> (file: String, mime: String)? {
        if path == "/" || path.hasPrefix("/display/") {
            return ("index.html", "text/html; charset=utf-8")
        }
        // The bundle ships flat, read-only web assets, plus the language packs
        // in their own folder (/i18n/zh-Hans.json).
        if path.hasPrefix("/i18n/") {
            let pack = path.dropFirst("/i18n/".count)
            let name = pack.dropLast(".json".count)
            guard pack.hasSuffix(".json"), !name.isEmpty,
                  name.allSatisfy({ $0 == "-" || ($0.isASCII && $0.isLetter) }) else { return nil }
            return ("i18n/" + pack, "application/json")
        }
        let file = String(path.dropFirst())
        guard !file.contains("/") else { return nil }
        switch (file as NSString).pathExtension {
        case "js": return (file, "text/javascript")
        case "css": return (file, "text/css")
        case "svg": return (file, "image/svg+xml")
        case "webmanifest": return (file, "application/manifest+json")
        case "png": return (file, "image/png")
        case "webp": return (file, "image/webp")
        default: return nil
        }
    }

    /// Names the web files this Mac serves right now: it changes whenever one
    /// of them does (a new build). The remote page keeps the files it got
    /// under this name and doesn't ask for them again on the next connect.
    private nonisolated static func webVersion(at root: URL) -> String? {
        let keys: Set<URLResourceKey> = [.fileSizeKey, .contentModificationDateKey, .isRegularFileKey]
        guard let files = FileManager.default.enumerator(at: root, includingPropertiesForKeys: Array(keys)) else { return nil }
        var lines: [String] = []
        for case let file as URL in files {
            guard let values = try? file.resourceValues(forKeys: keys), values.isRegularFile == true else { continue }
            let changed = values.contentModificationDate?.timeIntervalSince1970 ?? 0
            lines.append("\(file.path.dropFirst(root.path.count)):\(values.fileSize ?? 0):\(changed)")
        }
        guard !lines.isEmpty else { return nil }
        let digest = SHA256.hash(data: Data(lines.sorted().joined(separator: "\n").utf8))
        return digest.prefix(12).map { String(format: "%02x", $0) }.joined()
    }

    private static func inlineStatusHTML(_ body: Data, statusJSON: Data) -> Data? {
        guard let html = String(data: body, encoding: .utf8),
              let range = html.range(of: "<script"),
              let json = String(data: statusJSON, encoding: .utf8) else { return nil }
        var script = "<script>window.__trInitialStatus="
        script.reserveCapacity(json.count + 48)
        for scalar in json.unicodeScalars {
            switch scalar.value {
            case 0x3C: script += "\\u003c"
            case 0x3E: script += "\\u003e"
            case 0x26: script += "\\u0026"
            case 0x2028: script += "\\u2028"
            case 0x2029: script += "\\u2029"
            default: script.unicodeScalars.append(scalar)
            }
        }
        script += ";</script>"
        var inlined = html
        inlined.insert(contentsOf: script, at: range.lowerBound)
        return inlined.data(using: .utf8)!
    }

    /// Requests from a paired phone over the native P2P control session
    /// (RemoteControlSession). The tunnel itself is the authentication: only
    /// phones that passed pairing and a signed offer get one. They're served
    /// like Direct Network requests (no Tailscale identity) from the client id
    /// "p2p:<phone id>", so session ownership works as for other viewers.
    func tunnelResponse(_ request: RemoteTunnelRequest) async -> HostResponse {
        let clientIP = MediaEngine.remoteOwner + request.phoneId
        if let files = await tunnelFiles(request, owner: clientIP) { return files }
        if request.path.hasPrefix("/api/") {
            let maxBytes = request.path == "/api/clipboard" ? (12 * 1024 * 1024 + 4096)
                : request.path == "/api/host-blank/picture" ? (9 * 1024 * 1024) : (512 * 1024)
            guard request.body.count <= maxBytes else { return .error("Request body too large.", status: 413) }
            do {
                return try await handler(HostRequest(
                    method: request.method,
                    path: request.path,
                    body: request.body,
                    local: false,
                    direct: true,
                    clientIP: clientIP,
                    hostHeader: nil,
                    query: request.query,
                    remotePeer: request.phoneId,
                    remoteOverTailscale: request.overTailscale
                ))
            } catch {
                return .error(error.localizedDescription, status: 400)
            }
        }
        guard request.method == "GET" || request.method == "HEAD" else {
            return .error("Method not supported.", status: 405)
        }
        guard let resource = Self.staticResource(for: request.path) else {
            return .error("Not found.", status: 404)
        }
        let url = webRoot.appendingPathComponent(resource.file)
        guard let body = try? await HTTPFileIO.run({ try Data(contentsOf: url) }) else {
            if resource.file == "icon-180.png", let png = appleTouchIconProvider?() ?? Self.cachedAppleTouchIconPNG {
                return HostResponse(status: 200, type: "image/png", body: png)
            }
            return .error("Web resource not found.", status: 404)
        }
        if resource.file == "index.html",
           let statusResp = try? await handler(HostRequest(
               method: "GET", path: "/api/status", body: Data(), local: false, direct: true,
               clientIP: clientIP, hostHeader: nil, remotePeer: request.phoneId
           )),
           statusResp.status == 200,
           let inlined = Self.inlineStatusHTML(body, statusJSON: statusResp.body) {
            var headers = ["Cache-Control": "no-store"]
            let root = webRoot
            if let version = try? await HTTPFileIO.run({ Self.webVersion(at: root) }) { headers["X-TR-Web"] = version }
            return HostResponse(status: 200, type: resource.mime, body: inlined, extraHeaders: headers)
        }
        return HostResponse(status: 200, type: resource.mime, body: body, extraHeaders: ["Cache-Control": "no-cache"])
    }

    func response(to request: HTTPRequest, local: Bool, direct: Bool, origin: String, clientIP: String?, hostHeader: String?, inlineStatus: Bool = true, authorization: DirectAuthorization? = nil) async -> HostResponse {
        if request.path == "/api/files/upload" && request.method == "POST" {
            guard originMatches(request.headers["origin"], expected: origin) else {
                return .error("Open this action from TailRemote.", status: 403)
            }
            guard await mayUpload(clientIP, direct) || local else { return HostController.watchingOnly }
            return await handleFileUpload(request)
        }
        if request.path == "/api/files/download" && request.method == "GET" {
            return await handleFileDownload(request)
        }
        if request.path.hasPrefix("/api/") {
            if request.method != "GET" && !originMatches(request.headers["origin"], expected: origin) {
                return .error("Open this action from TailRemote.", status: 403)
            }
            // JSON can encode each clipboard byte as a six-byte Unicode escape.
            let maxBytes = request.path == "/api/clipboard" ? (12 * 1024 * 1024 + 4096)
                : request.path == "/api/host-blank/picture" ? (9 * 1024 * 1024) : (512 * 1024)
            do {
                let body = try await request.readBodyData(maxBytes: maxBytes)
                if direct {
                    guard let clientIP, !auth.denied.contains(clientIP) else { return .error("Direct access denied.", status: 403) }
                    guard authorization?.active == true else { return .error("Direct access expired.", status: 401) }
                }
                if local, request.method == "DELETE", request.path.hasPrefix("/api/direct/credentials/") {
                    let id = String(request.path.dropFirst("/api/direct/credentials/".count))
                    try await revoke(id)
                    return try .json(["ok": true])
                }
                let input = HostRequest(
                    method: request.method,
                    path: request.path,
                    body: body,
                    local: local,
                    direct: direct,
                    authorization: authorization, isTLS: request.isTLS,
                    clientIP: clientIP,
                    hostHeader: hostHeader,
                    query: request.query
                )
                return try await handler(input)
            } catch HTTPBodyError.payloadTooLarge {
                return .error("Request body too large.", status: 413)
            } catch let error as PlatformError {
                return .error(error.localizedDescription, status: error.status)
            } catch {
                return .error(error.localizedDescription, status: 400)
            }
        }

        guard request.method == "GET" || request.method == "HEAD" else {
            return .error("Method not supported.", status: 405)
        }
        guard let resource = Self.staticResource(for: request.path) else {
            return .error("Not found.", status: 404)
        }
        let url = webRoot.appendingPathComponent(resource.file)
        if let body = try? await HTTPFileIO.run({ try Data(contentsOf: url) }) {
            if resource.file == "index.html", request.method == "GET", inlineStatus,
               let statusResp = try? await handler(HostRequest(
                   method: "GET",
                   path: "/api/status",
                   body: Data(),
                   local: local,
                   direct: direct,
                   authorization: authorization, isTLS: request.isTLS,
                   clientIP: clientIP,
                   hostHeader: hostHeader
               )),
               statusResp.status == 200,
               let inlined = Self.inlineStatusHTML(body, statusJSON: statusResp.body) {
                return HostResponse(status: 200, type: resource.mime, body: inlined, extraHeaders: ["Cache-Control": "no-store"])
            }
            // A new build's pages must not mix with the phone's copies of the
            // old ones (the browser kept old style or script files): check
            // every time.
            return HostResponse(status: 200, type: resource.mime, body: body, extraHeaders: ["Cache-Control": "no-cache"])
        }
        if resource.file == "icon-180.png", let png = appleTouchIconProvider?() ?? Self.cachedAppleTouchIconPNG {
            return HostResponse(status: 200, type: "image/png", body: png, extraHeaders: [
                "Cache-Control": "public, max-age=86400"
            ])
        }
        return .error("Web resource not found.", status: 404)
    }
}
