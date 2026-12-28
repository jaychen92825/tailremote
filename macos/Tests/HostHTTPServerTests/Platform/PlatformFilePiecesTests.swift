import XCTest
@testable import TailRemote

/// Files over the P2P connection in pieces, and the ones the Mac sends.
@MainActor
final class PlatformFilePiecesTests: XCTestCase {
    private var folder: URL!

    override func setUp() async throws {
        folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try FileManager.default.createDirectory(at: folder.appending(path: "to"), withIntermediateDirectories: true)
    }

    override func tearDown() async throws { try? FileManager.default.removeItem(at: folder) }

    private func bytes(_ count: Int) -> Data { Data((0..<count).map { UInt8(($0 * 7 + $0 >> 8) & 255) }) }

    private func status(_ work: () async throws -> Void) async -> Int? {
        do { try await work(); return nil } catch { return (error as? PlatformError)?.status ?? -1 }
    }

    /// Like PlatformTransfer: an empty file that keeps its name free.
    private func creator() -> HostHTTPServer.UploadCreator {
        let to = folder.appending(path: "to")
        return { name, _, _, transfer, _, _ in
            var url = to.appending(path: name)
            var n = 1
            while FileManager.default.fileExists(atPath: url.path) {
                n += 1
                url = to.appending(path: "\(n) \(name)")
            }
            FileManager.default.createFile(atPath: url.path, contents: nil)
            return (url, try FileHandle(forWritingTo: url), (transfer ?? "") + "/" + name, nil)
        }
    }

    // MARK: Pieces

    func testPiecesInAnyOrder() {
        var got = ByteRanges()
        got.insert(20..<30)
        XCTAssertEqual(got.fromStart, 0)
        got.insert(0..<10)
        XCTAssertEqual(got.fromStart, 10)
        got.insert(5..<15)
        got.insert(40..<50)
        XCTAssertEqual(got.ranges, [0..<15, 20..<30, 40..<50])
        got.insert(15..<20)
        XCTAssertEqual(got.ranges, [0..<30, 40..<50])
        got.insert(30..<40)
        got.insert(7..<7)
        XCTAssertEqual(got.ranges, [0..<50])
    }

    func testNumbersOutOfRangeAreRefused() async throws {
        let uploads = PartialUploads(folder: folder.appending(path: "range"), freeSpace: { _ in .max })
        for size in [Int64.max, -1, PartialUploads.maxSize + 1] {
            do {
                _ = try await uploads.begin(owner: "a", id: UUID().uuidString, size: size, target: .init(filename: "x"))
                XCTFail("a file of \(size) bytes")
            } catch let error as PlatformError { XCTAssertEqual(error.status, 400) }
        }
        let id = UUID().uuidString
        _ = try await uploads.begin(owner: "a", id: id, size: 10, target: .init(filename: "x"))
        for offset in [Int64.max, -1, 11, 8] {
            do {
                _ = try await uploads.write(owner: "a", id: id, offset: offset, data: Data(count: 4))
                XCTFail("a piece at \(offset)")
            } catch let error as PlatformError { XCTAssertEqual(error.status, 400) }
        }
    }

    func testAnUploadGoesOnWhereItStopped() async throws {
        let uploads = PartialUploads(folder: folder.appending(path: "parts"), freeSpace: { _ in nil })
        let data = bytes(300_000)
        let target = PartialUploads.Target(filename: "a.bin")
        let begin = { try await uploads.begin(owner: "p2p:one", id: "tr-1", size: Int64(data.count), target: target) }
        let start = try await begin()
        XCTAssertEqual(start, .received(0))
        let second = try await uploads.write(owner: "p2p:one", id: "tr-1", offset: 100_000, data: data[100_000..<200_000])
        XCTAssertEqual(second, 0, "a gap before it")
        let first = try await uploads.write(owner: "p2p:one", id: "tr-1", offset: 0, data: data[0..<100_000])
        XCTAssertEqual(first, 200_000)
        let early = await status { _ = try await uploads.finish(owner: "p2p:one", id: "tr-1", create: self.creator()) }
        XCTAssertEqual(early, 409)
        let again = try await begin()
        XCTAssertEqual(again, .received(200_000))
        // Nobody else gets at it, and nothing goes past its end.
        let other = await status { _ = try await uploads.write(owner: "p2p:two", id: "tr-1", offset: 0, data: Data([1])) }
        XCTAssertEqual(other, 404)
        let past = await status { _ = try await uploads.write(owner: "p2p:one", id: "tr-1", offset: 299_999, data: Data([1, 2])) }
        XCTAssertEqual(past, 400)
        _ = try await uploads.write(owner: "p2p:one", id: "tr-1", offset: 200_000, data: data[200_000...])
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: folder.appending(path: "to").path), [], "not there before it is whole")

        // The answer may get lost: asked twice, it is stored once.
        async let one = uploads.finish(owner: "p2p:one", id: "tr-1", create: creator())
        async let two = uploads.finish(owner: "p2p:one", id: "tr-1", create: creator())
        let (a, b) = try await (one, two)
        XCTAssertEqual(a, b)
        let known = try await begin()
        XCTAssertEqual(known, .stored(a))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: folder.appending(path: "to").path), ["a.bin"])
        XCTAssertEqual(try Data(contentsOf: folder.appending(path: "to/a.bin")), data)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: folder.appending(path: "parts").path), [])
    }

    func testWhatIsLeftBehindGoesAway() async throws {
        let parts = folder.appending(path: "parts")
        try FileManager.default.createDirectory(at: parts, withIntermediateDirectories: true)
        let old = parts.appending(path: UUID().uuidString), fresh = parts.appending(path: UUID().uuidString)
        for url in [old, fresh] { try Data([1]).write(to: url) }
        try FileManager.default.setAttributes([.modificationDate: Date() - PartialUploads.keepFor - 60], ofItemAtPath: old.path)
        let clock = Clock()
        let uploads = PartialUploads(folder: parts, freeSpace: { _ in 300 * 1024 * 1024 }, now: { clock.now })
        let target = PartialUploads.Target(filename: "a.bin")
        _ = try await uploads.begin(owner: "o", id: "tr-1", size: 10, target: target)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: parts.path).count, 2, "an earlier run's is gone")
        XCTAssertTrue(FileManager.default.fileExists(atPath: fresh.path), "another copy of the app may still write it")
        try FileManager.default.removeItem(at: fresh)
        let big = await status { _ = try await uploads.begin(owner: "o", id: "tr-2", size: 200 * 1024 * 1024, target: target) }
        XCTAssertEqual(big, 507)
        await uploads.cancel(owner: "o", id: "tr-1")
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: parts.path).count, 0)
        _ = try await uploads.begin(owner: "o", id: "tr-3", size: 10, target: target)
        clock.now += PartialUploads.keepFor + 1
        _ = try await uploads.begin(owner: "o", id: "tr-4", size: 10, target: target)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: parts.path).count, 1)
        let odd = await status { _ = try await uploads.begin(owner: "o", id: "../x", size: 10, target: target) }
        XCTAssertEqual(odd, 400)
    }

    private final class Clock: @unchecked Sendable { var now = Date() }

    func testAFileIsServedInPiecesAsLongAsItIsTheSame() async throws {
        let url = folder.appending(path: "photo.jpg")
        let data = bytes(5000)
        try data.write(to: url)
        let file = try XCTUnwrap(FileOnOffer(url: url))
        XCTAssertEqual(try file.piece(offset: 0, length: 4096) + file.piece(offset: 4096, length: 4096), data)
        XCTAssertEqual(try file.piece(offset: 5000, length: 10), Data())
        XCTAssertNil(FileOnOffer(url: folder))
        try (data + [1]).write(to: url)
        let changed = await status { _ = try file.piece(offset: 0, length: 10) }
        XCTAssertEqual(changed, 409)
        try FileManager.default.removeItem(at: url)
        let gone = await status { _ = try file.piece(offset: 0, length: 10) }
        XCTAssertEqual(gone, 404)
    }

    // MARK: From the Mac

    func testOffersWaitForTheirViewer() throws {
        let sent = PlatformSentFiles()
        var changes = 0
        sent.onChange = { changes += 1 }
        let a = folder.appending(path: "a.txt"), b = folder.appending(path: "b.txt")
        try bytes(1000).write(to: a)
        try bytes(3000).write(to: b)
        let phone = PlatformSentFiles.Viewer(addresses: ["p2p:abc"], name: "Phone", sizeLimit: 2000)
        let (batch, refused) = sent.offer([a, b, folder, folder.appending(path: "none")], to: phone)
        XCTAssertEqual(refused.tooBig, ["b.txt"])
        XCTAssertEqual(refused.folders, [folder.lastPathComponent])
        XCTAssertEqual(refused.unreadable, ["none"])
        let id = try XCTUnwrap(batch?.id), token = try XCTUnwrap(batch?.files.first?.token)
        XCTAssertEqual(sent.open(for: "p2p:abc").map(\.id), [id])
        XCTAssertEqual(sent.open(for: "p2p:other").count, 0)
        XCTAssertEqual(sent.open(for: nil).count, 0)
        XCTAssertEqual(AppDelegate.sentTitle(sent.batches[0]).hasPrefix("a.txt"), true)

        sent.noteFetched(token, upTo: 500)
        XCTAssertEqual(sent.batches[0].state, .sending)
        XCTAssertEqual(sent.batches[0].progress, 0.5)
        sent.noteFetched(token, upTo: 100)
        XCTAssertEqual(sent.batches[0].progress, 0.5)
        XCTAssertFalse(sent.settle(id, as: .saved, by: "p2p:other"))
        XCTAssertTrue(sent.settle(id, as: .saved, by: "p2p:abc"))
        XCTAssertEqual(sent.open(for: "p2p:abc").count, 0)
        XCTAssertNotNil(sent.file(token), "a download that has begun may end")
        XCTAssertEqual(changes, 3)
    }

    func testOffersEndByThemselves() throws {
        let clock = Clock()
        let sent = PlatformSentFiles(now: { clock.now })
        let a = folder.appending(path: "a.txt")
        try bytes(10).write(to: a)
        let viewer = PlatformSentFiles.Viewer(addresses: ["100.64.0.1"], name: "", sizeLimit: nil)
        let first = try XCTUnwrap(sent.offer([a], to: viewer).batch)
        XCTAssertTrue(sent.settle(first.id, as: .declined, by: "100.64.0.1"))
        XCTAssertNil(sent.file(first.files[0].token))
        clock.now += 11 * 60
        XCTAssertEqual(sent.open(for: "100.64.0.1").count, 0)
        XCTAssertEqual(sent.batches.count, 0)
        _ = sent.offer([a], to: viewer)
        clock.now += 25 * 60 * 60
        XCTAssertEqual(sent.open(for: "100.64.0.1").count, 0)
    }
}
