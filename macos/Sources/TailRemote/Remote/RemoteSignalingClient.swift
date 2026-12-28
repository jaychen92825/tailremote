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
    /// Pings sent since the last answer. A connection can be dead without the
    /// Mac being told (it slept, changed networks): then none come back.
    private var unanswered = 0
    /// Whether this server answers pings at all.
    private var answersPings = false
    private var retryWork: DispatchWorkItem?
    /// This server can give paired phones access to a relay (it says so).
    private var offersRelay = false
    private var relayRequests: [String: ([[String: Any]]?) -> Void] = [:]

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
        dropRelayRequests()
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

    /// Asks the server for access to its relay, for one phone and a limited
    /// time. nil: it has none for this Mac, or it didn't answer.
    func requestRelay(_ done: @escaping ([[String: Any]]?) -> Void) {
        // A server from before this drops the connection on a message it
        // doesn't know, so only ask one that offers a relay.
        guard case .online = state, offersRelay else { return done(nil) }
        let id = UUID().uuidString
        relayRequests[id] = done
        sendJSON(["t": "turn", "id": id])
        DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
            MainActor.assumeIsolated { self?.relayRequests.removeValue(forKey: id)?(nil) }
        }
    }

    private func dropRelayRequests() {
        offersRelay = false
        let waiting = relayRequests
        relayRequests.removeAll()
        for done in waiting.values { done(nil) }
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
            offersRelay = (m["turn"] as? Bool) == true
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
        case "turn":
            guard let id = m["id"] as? String else { return }
            relayRequests.removeValue(forKey: id)?(m["servers"] as? [[String: Any]])
        case "error":
            remoteLog.error("signaling error \((m["code"] as? String) ?? "?", privacy: .public)")
        case "pong":
            answersPings = true
            unanswered = 0
        default:
            break
        }
    }

    private func startPings() {
        pingTimer?.invalidate()
        unanswered = 0
        let gen = generation
        pingTimer = Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, gen == self.generation else { return }
                self.ping()
            }
        }
        ping()
    }

    private func ping() {
        if answersPings, unanswered > 0 { return fail("no answer") }
        unanswered += 1
        sendJSON(["t": "ping"])
    }

    /// Looks now whether the connection still works, and makes a new one if
    /// not, instead of waiting for the next ping or retry.
    func check() {
        switch state {
        case .online:
            let gen = generation
            startPings()
            DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
                MainActor.assumeIsolated {
                    guard let self, gen == self.generation, self.answersPings, self.unanswered > 0 else { return }
                    self.fail("no answer")
                }
            }
        case .waiting:
            retryWork?.cancel()
            attempt = 0
            connect()
        case .stopped, .connecting:
            break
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
        dropRelayRequests()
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
