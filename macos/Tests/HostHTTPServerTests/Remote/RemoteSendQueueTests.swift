import XCTest
@testable import TailRemote

final class RemoteSendQueueTests: XCTestCase {
    private struct Frame: Equatable {
        let type: UInt8
        let id: UInt32
        let payload: Data
    }

    private func take(_ queue: inout RemoteSendQueue) -> Frame? {
        guard let data = queue.next() else { return nil }
        queue.sent()
        let b = [UInt8](data)
        let id = UInt32(b[1]) << 24 | UInt32(b[2]) << 16 | UInt32(b[3]) << 8 | UInt32(b[4])
        return Frame(type: b[0], id: id, payload: Data(b[5...]))
    }

    private func bytes(_ count: Int, seed: Int) -> Data {
        Data((0..<count).map { UInt8(truncatingIfNeeded: $0 &* 31 &+ seed) })
    }

    func testSmallAnswerOvertakesABigOne() {
        var queue = RemoteSendQueue()
        queue.add(id: 1, head: Data("big".utf8), body: bytes(1_000_000, seed: 1))
        for _ in 0..<5 { _ = take(&queue) }
        queue.add(id: 2, head: Data("small".utf8), body: bytes(200, seed: 2))
        var before = 0
        while let frame = take(&queue), frame.id != 2 { before += frame.payload.count }
        XCTAssertLessThanOrEqual(before, RemoteSendQueue.pieceSize)
        XCTAssertEqual(take(&queue), Frame(type: 0x12, id: 2, payload: bytes(200, seed: 2)))
        XCTAssertEqual(take(&queue), Frame(type: 0x13, id: 2, payload: Data()))
        XCTAssertEqual(take(&queue)?.id, 1)
    }

    func testEveryAnswerArrivesWholeAndInOrder() {
        var queue = RemoteSendQueue()
        let sizes = [0, 1, RemoteSendQueue.pieceSize, RemoteSendQueue.pieceSize + 1, 300_000]
        for (i, size) in sizes.enumerated() {
            // A slice, as a body cut out of a larger buffer is.
            queue.add(id: UInt32(i), head: Data("h\(i)".utf8), body: (Data([9, 9, 9]) + bytes(size, seed: i)).dropFirst(3))
        }
        var bodies: [UInt32: Data] = [:]
        var ended: Set<UInt32> = []
        while let frame = take(&queue) {
            XCTAssertFalse(ended.contains(frame.id))
            switch frame.type {
            case 0x11:
                XCTAssertNil(bodies[frame.id])
                XCTAssertEqual(frame.payload, Data("h\(frame.id)".utf8))
                bodies[frame.id] = Data()
            case 0x12:
                XCTAssertLessThanOrEqual(frame.payload.count, RemoteSendQueue.pieceSize)
                bodies[frame.id]?.append(frame.payload)
            default:
                XCTAssertEqual(frame.type, 0x13)
                ended.insert(frame.id)
            }
        }
        XCTAssertEqual(ended.count, sizes.count)
        for (i, size) in sizes.enumerated() { XCTAssertEqual(bodies[UInt32(i)], bytes(size, seed: i)) }
        XCTAssertTrue(queue.isEmpty)
    }

    func testAFrameNotTakenIsOfferedAgainAndUrgentGoesNext() {
        var queue = RemoteSendQueue()
        queue.add(id: 1, head: Data("h".utf8), body: bytes(50_000, seed: 1))
        let first = queue.next()
        queue.addUrgent(RemoteSendQueue.frame(0x21, 0, Data()))
        XCTAssertEqual(queue.next(), first)
        queue.sent()
        XCTAssertEqual(take(&queue)?.type, 0x21)
        XCTAssertEqual(take(&queue)?.type, 0x12)
    }

    func testWindowFollowsTheLink() {
        /// Sends without end over a link of `rate` bytes a second.
        func settle(rate: Double, rtt: Double) -> Int {
            var window = RemoteSendWindow()
            var accepted = 0.0, arrived = 0.0, now = 0.0
            var confirmations: [(at: Double, total: Double)] = []
            var confirmed = 0.0
            while now < 10 {
                while let first = confirmations.first, first.at <= now { confirmed = first.total; confirmations.removeFirst() }
                let unacked = Int(accepted - confirmed)
                window.update(unacked: unacked, busy: true, now: now)
                if window.hasRoom(unacked: unacked) { accepted += 16384; window.accept(16384) }
                arrived = min(accepted, arrived + rate * 0.002)
                confirmations.append((now + rtt, arrived))
                now += 0.002
            }
            return window.limit
        }
        XCTAssertEqual(settle(rate: 60_000, rtt: 0.08), RemoteSendWindow.smallest)
        XCTAssertEqual(settle(rate: 5_000_000, rtt: 0.05), RemoteSendWindow.largest)
        let middle = settle(rate: 500_000, rtt: 0.08)
        XCTAssertGreaterThan(middle, 200_000)
        XCTAssertLessThan(middle, 320_000)
    }
}
