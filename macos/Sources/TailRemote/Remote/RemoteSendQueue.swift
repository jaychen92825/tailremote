import Foundation

/// What waits to go to the phone over the control channel. Answers take turns,
/// one piece each, so a small one doesn't wait behind a big download. The
/// pieces of one answer keep their order.
struct RemoteSendQueue {
    static let pieceSize = 16 * 1024

    private struct Answer {
        let id: UInt32
        var head: Data?
        let body: Data
        var offset = 0
    }

    private var urgent: [Data] = []
    private var answers: [Answer] = []
    /// Cut already, but not taken by the connection yet.
    private var ready: Data?

    var isEmpty: Bool { ready == nil && urgent.isEmpty && answers.isEmpty }

    /// Goes before everything else that hasn't been cut yet.
    mutating func addUrgent(_ frame: Data) { urgent.append(frame) }

    mutating func add(id: UInt32, head: Data, body: Data) {
        answers.append(Answer(id: id, head: head, body: body))
    }

    /// The frame to send now. The same one again until `sent()`.
    mutating func next() -> Data? {
        if ready == nil { ready = cut() }
        return ready
    }

    mutating func sent() { ready = nil }

    mutating func removeAll() { self = RemoteSendQueue() }

    private mutating func cut() -> Data? {
        if !urgent.isEmpty { return urgent.removeFirst() }
        guard !answers.isEmpty else { return nil }
        var answer = answers.removeFirst()
        if let head = answer.head {
            answer.head = nil
            // The rest of a small answer comes right after its head.
            answers.insert(answer, at: 0)
            return Self.frame(0x11, answer.id, head)
        }
        guard answer.offset < answer.body.count else { return Self.frame(0x13, answer.id, Data()) }
        let start = answer.body.startIndex + answer.offset
        let end = min(start + Self.pieceSize, answer.body.endIndex)
        let piece = Self.frame(0x12, answer.id, answer.body[start..<end])
        answer.offset += end - start
        if answer.offset < answer.body.count {
            answers.append(answer)
        } else {
            // Nothing but the end mark left: no need to wait a round for it.
            answers.insert(answer, at: 0)
        }
        return piece
    }

    static func frame(_ type: UInt8, _ id: UInt32, _ payload: Data) -> Data {
        var out = Data(capacity: payload.count + 5)
        out.append(contentsOf: [type, UInt8(id >> 24 & 0xff), UInt8(id >> 16 & 0xff), UInt8(id >> 8 & 0xff), UInt8(id & 0xff)])
        out.append(payload)
        return out
    }
}

/// How much may be under way to the phone at once: about half a second of what
/// the link has been carrying. More would only wait inside the connection,
/// where a small answer can't overtake it.
struct RemoteSendWindow {
    static let smallest = 96 * 1024
    static let largest = 512 * 1024
    private static let seconds = 0.5
    private static let measureEvery = 0.25

    private(set) var limit = 160 * 1024
    private var accepted = 0
    private var since: (time: Double, delivered: Int)?

    mutating func accept(_ bytes: Int) { accepted += bytes }

    /// `unacked`: bytes the phone hasn't confirmed. `busy`: more is waiting, so
    /// what arrives says what the link can carry.
    mutating func update(unacked: Int, busy: Bool, now: Double) {
        guard busy else { since = nil; return }
        let delivered = accepted - unacked
        guard let from = since else { since = (now, delivered); return }
        let elapsed = now - from.time
        guard elapsed >= Self.measureEvery else { return }
        since = (now, delivered)
        let carried = Double(delivered - from.delivered) / elapsed * Self.seconds
        limit = min(Self.largest, max(Self.smallest, Int(carried)))
    }

    func hasRoom(unacked: Int) -> Bool { unacked < limit }
}
