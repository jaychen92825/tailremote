import Foundation

/// Keeps this Mac registered with the signaling service over an outbound
/// WebSocket (nothing on the Mac is exposed to the internet). Proves the Mac
/// key on every connect, reconnects with backoff, and passes relayed messages
/// to RemoteConnect. Protocol: docs/NATIVE_P2P_IMPLEMENTATION.md section 4.
@MainActor
final class RemoteSignalingClient {
    enum State: Equatable {
        case stopped
        case connecting
        case online(macId: String)
        case waiting(retryIn: TimeInterval, error: String)
    }

    private(set) var state: State = .stopped { didSet { if state != oldValue { onStateChange?(state) } } }
    var onStateChange: ((State) -> Void)?
    var onPeerJoined: ((_ peer: String, _ phoneId: String, _ publicKey: String) -> Void)?
    var onPeerLeft: ((_ peer: String) -> Void)?
    var onMessage: ((_ peer: String, _ body: [String: Any]) -> Void)?

    private let identity: RemoteIdentity
    private let url: URL
    private var task: URLSessionWebSocketTask?
    private var session: URLSession?
    private var generation = 0
    private var attempt = 0
    private var pingTimer: Timer?
    private var retryWork: DispatchWorkItem?

    init(identity: RemoteIdentity, url: URL) {
        self.identity = identity
        self.url = url
    }

    func start() {
        switch state {
        case .stopped, .waiting: connect()
        case .connecting, .online: break
        }
    }

    func stop() {
        generation += 1
        retryWork?.cancel()
        retryWork = nil
        pingTimer?.invalidate()
        pingTimer = nil
        task?.cancel(with: .goingAway, reason: nil)
        task = nil
        session?.invalidateAndCancel()
        session = nil
        state = .stopped
    }

    /// Relays a message to one phone. Returns false while offline.
    @discardableResult
    func send(to peer: String, body: [String: Any]) -> Bool {
        guard case .online = state else {
            remoteLog.error("can't send \((body["k"] as? String) ?? "?", privacy: .public): signaling is not online")
            return false
        }
        return sendJSON(["t": "msg", "to": peer, "body": body])
    }

    private func connect() {
        generation += 1
        let gen = generation
        state = .connecting
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 15
        let session = URLSession(configuration: config)
        self.session = session
        let task = session.webSocketTask(with: url)
        task.maximumMessageSize = 64 * 1024
        self.task = task
        task.resume()
        sendJSON(["t": "hello", "role": "mac", "v": 1])
        receive(gen)
    }

    private func receive(_ gen: Int) {
        task?.receive { [weak self] result in
            Task { @MainActor in
                guard let self, gen == self.generation else { return }
                switch result {
                case .failure(let error):
                    self.fail(error.localizedDescription)
                case .success(let message):
                    if case .string(let text) = message { self.handle(text) }
                    self.receive(gen)
                }
            }
        }
    }

    private func handle(_ text: String) {
        guard let data = text.data(using: .utf8),
              let m = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let t = m["t"] as? String else { return }
        switch t {
        case "challenge":
            remoteLog.info("signaling challenge (server conn \((m["conn"] as? String) ?? "?", privacy: .public))")
            guard let nonce = m["nonce"] as? String,
                  let sig = try? identity.sign("tr-sig-v1|mac-auth|" + nonce) else { return fail("signing failed") }
            sendJSON(["t": "auth", "pub": identity.publicKeyB64, "sig": sig])
        case "ready":
            guard let macId = m["macId"] as? String, macId == identity.id else { return fail("server answered with another id") }
            attempt = 0
            state = .online(macId: macId)
            startPings()
        case "peer-joined":
            if let peer = m["peer"] as? String, let phoneId = m["phoneId"] as? String, let pub = m["pub"] as? String {
                onPeerJoined?(peer, phoneId, pub)
            }
        case "peer-left":
            if let peer = m["peer"] as? String { onPeerLeft?(peer) }
        case "msg":
            if let peer = m["from"] as? String, let body = m["body"] as? [String: Any] { onMessage?(peer, body) }
        case "error":
            remoteLog.error("signaling error \((m["code"] as? String) ?? "?", privacy: .public)")
        case "pong":
            break
        default:
            break
        }
    }

    private func startPings() {
        pingTimer?.invalidate()
        let gen = generation
        pingTimer = Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, gen == self.generation else { return }
                self.sendJSON(["t": "ping"])
            }
        }
    }

    @discardableResult
    private func sendJSON(_ object: [String: Any]) -> Bool {
        guard let task, let data = try? JSONSerialization.data(withJSONObject: object),
              let text = String(data: data, encoding: .utf8) else { return false }
        let gen = generation
        task.send(.string(text)) { [weak self] error in
            guard let error else { return }
            Task { @MainActor in
                guard let self, gen == self.generation else { return }
                self.fail(error.localizedDescription)
            }
        }
        return true
    }

    private func fail(_ message: String) {
        remoteLog.error("signaling connection lost: \(message, privacy: .public)")
        let gen = generation + 1
        generation = gen
        pingTimer?.invalidate()
        pingTimer = nil
        task?.cancel(with: .abnormalClosure, reason: nil)
        task = nil
        session?.invalidateAndCancel()
        session = nil
        let delays: [TimeInterval] = [1, 2, 5, 10, 30, 60]
        let delay = delays[min(attempt, delays.count - 1)]
        attempt += 1
        state = .waiting(retryIn: delay, error: message)
        let work = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self, gen == self.generation else { return }
                self.connect()
            }
        }
        retryWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }
}
