import Darwin
import Foundation

// Files over the P2P connection (RemoteControlSession). Everything there
// travels in small frames and the connection can drop at any time, so files go
// in pieces: either side can go on from where it stopped, and nothing has to
// hold a whole file in memory.

/// Which bytes of a file have arrived. Pieces may come in any order.
struct ByteRanges: Equatable {
    private(set) var ranges: [Range<Int64>] = []

    mutating func insert(_ new: Range<Int64>) {
        guard !new.isEmpty else { return }
        var merged = new
        var kept: [Range<Int64>] = []
        for range in ranges {
            if range.upperBound < merged.lowerBound || range.lowerBound > merged.upperBound {
                kept.append(range)
            } else {
                merged = min(range.lowerBound, merged.lowerBound)..<max(range.upperBound, merged.upperBound)
            }
        }
        let place = kept.firstIndex { $0.lowerBound > merged.lowerBound } ?? kept.endIndex
        kept.insert(merged, at: place)
        ranges = kept
    }

    /// How much is there from the start without a gap.
    var fromStart: Int64 {
        guard let first = ranges.first, first.lowerBound == 0 else { return 0 }
        return first.upperBound
    }
}

/// Files a viewer is sending in pieces. They grow in a folder of their own and
/// move to where they belong once complete, so a broken one never shows up in
/// Downloads.
actor PartialUploads {
    struct Target: Sendable {
        var filename: String
        var destination = "downloads"
        var relativePath: String?
        var transferId: String?
        var destinationPath: String?
    }

    struct Stored: Sendable, Equatable {
        let name: String
        let path: String
        let destination: String
        let size: Int64
    }

    enum Progress: Sendable, Equatable {
        case received(Int64)
        case stored(Stored)
    }

    private struct Upload {
        let size: Int64
        let target: Target
        let url: URL
        let handle: FileHandle
        var received = ByteRanges()
        var touched: Date
    }

    static let maxPiece = 1024 * 1024
    static let maxUploads = 64
    /// No file is larger, so sums of sizes and offsets stay in range.
    static let maxSize: Int64 = 1 << 50
    /// Kept this long for a viewer that lost its connection.
    static let keepFor: TimeInterval = 60 * 60
    /// Left free on the disk.
    static let spareRoom: Int64 = 200 * 1024 * 1024

    private let folder: URL
    private let freeSpace: @Sendable (URL) -> Int64?
    private let now: @Sendable () -> Date
    private var uploads: [String: Upload] = [:]
    /// The answer to a finished one may get lost with the connection.
    private var stored: [String: (result: Stored, at: Date)] = [:]
    /// On their way to their place, which takes a while on another disk.
    private var finishing: [String: Task<Stored, Error>] = [:]

    init(
        folder: URL = FileManager.default.temporaryDirectory.appendingPathComponent("TailRemoteUploads", isDirectory: true),
        freeSpace: @escaping @Sendable (URL) -> Int64? = {
            (try? $0.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]))?.volumeAvailableCapacityForImportantUsage
        },
        now: @escaping @Sendable () -> Date = { Date() }
    ) {
        self.folder = folder
        self.freeSpace = freeSpace
        self.now = now
    }

    /// Starts an upload, or says how much of it is here already.
    func begin(owner: String, id: String, size: Int64, target: Target) async throws -> Progress {
        let key = try Self.key(owner, id)
        prune()
        if let done = stored[key] { return .stored(done.result) }
        if let last = finishing[key], let result = try? await last.value { return .stored(result) }
        if var known = uploads[key], known.size == size {
            known.touched = now()
            uploads[key] = known
            return .received(known.received.fromStart)
        }
        guard (0...Self.maxSize).contains(size) else { throw PlatformError("Invalid file size.", status: 400) }
        remove(key)
        guard uploads.count < Self.maxUploads else { throw PlatformError("Too many file transfers at once.", status: 429) }
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        if let free = freeSpace(folder), free < size + Self.spareRoom {
            throw PlatformError("Not enough free space on the Mac.", status: 507)
        }
        let url = folder.appendingPathComponent(UUID().uuidString)
        let fd = Darwin.open(url.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
        guard fd >= 0 else { throw PlatformError("Couldn't store the file on the Mac.", status: 500) }
        uploads[key] = Upload(size: size, target: target, url: url,
                              handle: FileHandle(fileDescriptor: fd, closeOnDealloc: true), touched: now())
        return .received(0)
    }

    /// Returns how much is here from the start without a gap.
    func write(owner: String, id: String, offset: Int64, data: Data) async throws -> Int64 {
        let key = try Self.key(owner, id)
        guard let upload = uploads[key] else { throw PlatformError("Unknown file transfer.", status: 404) }
        guard offset >= 0, data.count <= Self.maxPiece, offset <= upload.size, Int64(data.count) <= upload.size - offset else {
            throw PlatformError("Invalid piece of a file.", status: 400)
        }
        let handle = upload.handle
        try await HTTPFileIO.run {
            var done = 0
            while done < data.count {
                let wrote = data.withUnsafeBytes { pwrite(handle.fileDescriptor, $0.baseAddress! + done, data.count - done, off_t(offset) + off_t(done)) }
                if wrote < 0, errno == EINTR { continue }
                guard wrote > 0 else {
                    throw errno == ENOSPC ? PlatformError("Not enough free space on the Mac.", status: 507)
                        : PlatformError("Couldn't store the file on the Mac.", status: 500)
                }
                done += wrote
            }
        }
        // Cancelled, or begun anew, while this was being written.
        guard var current = uploads[key], current.url == upload.url else { throw PlatformError("Unknown file transfer.", status: 404) }
        current.received.insert(offset..<offset + Int64(data.count))
        current.touched = now()
        uploads[key] = current
        return current.received.fromStart
    }

    /// Puts a complete file where it belongs. Asked again meanwhile, both get
    /// the same answer.
    func finish(owner: String, id: String, create: @escaping HostHTTPServer.UploadCreator) async throws -> Stored {
        let key = try Self.key(owner, id)
        if let done = stored[key] { return done.result }
        if let last = finishing[key] { return try await last.value }
        guard let upload = uploads[key] else { throw PlatformError("Unknown file transfer.", status: 404) }
        guard upload.received.fromStart == upload.size else { throw PlatformError("The file isn't complete yet.", status: 409) }
        let work = Task {
            let target = upload.target
            let (place, handle, path, release) = try await create(
                target.filename, target.destination, target.relativePath, target.transferId, false, target.destinationPath)
            defer { release?() }
            try await HTTPFileIO.run { try Self.move(upload.url, to: place, handle: handle) }
            return Stored(name: place.lastPathComponent, path: path, destination: target.destination, size: upload.size)
        }
        finishing[key] = work
        defer { finishing[key] = nil }
        let result = try await work.value
        uploads[key] = nil
        stored[key] = (result, now())
        return result
    }

    func cancel(owner: String, id: String) {
        guard let key = try? Self.key(owner, id) else { return }
        remove(key)
    }

    private func remove(_ key: String) {
        guard finishing[key] == nil, let upload = uploads.removeValue(forKey: key) else { return }
        try? FileManager.default.removeItem(at: upload.url)
    }

    private func prune() {
        let cutoff = now().addingTimeInterval(-Self.keepFor)
        for (key, upload) in uploads where upload.touched < cutoff { remove(key) }
        stored = stored.filter { $0.value.at >= cutoff }
        // What an earlier run of the app left behind. Only old ones: another
        // copy of the app may be at work here.
        let mine = Set(uploads.values.map(\.url.lastPathComponent))
        let left = (try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        for url in left where !mine.contains(url.lastPathComponent) && UUID(uuidString: url.lastPathComponent) != nil {
            let changed = (try? url.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate
            if let changed, changed < cutoff { try? FileManager.default.removeItem(at: url) }
        }
    }

    private static func key(_ owner: String, _ id: String) throws -> String {
        guard PlatformTransfer.isValidTransferId(id) else { throw PlatformError("Invalid transfer ID.", status: 400) }
        return owner + "\n" + id
    }

    /// `place` exists already, empty, and is open as `handle`: that kept its
    /// name free.
    private static func move(_ source: URL, to place: URL, handle: FileHandle?) throws {
        do {
            if Darwin.rename(source.path, place.path) == 0 {
                chmod(place.path, 0o644)
            } else if errno == EXDEV, let handle {
                // Another disk.
                let input = try FileHandle(forReadingFrom: source)
                while let chunk = try input.read(upToCount: 1024 * 1024), !chunk.isEmpty { try handle.write(contentsOf: chunk) }
                try input.close()
                try FileManager.default.removeItem(at: source)
            } else {
                throw PlatformError("Couldn't store the file on the Mac.", status: 500)
            }
            try? handle?.close()
        } catch {
            try? handle?.close()
            try? FileManager.default.removeItem(at: place)
            throw error
        }
    }
}

/// A file on this Mac that a viewer may fetch, as it was when it was offered.
struct FileOnOffer: Sendable, Equatable {
    let url: URL
    let name: String
    let size: Int64
    let modified: Date

    /// nil for folders, and for what can't be read.
    init?(url: URL) {
        var st = stat()
        guard fstatat(AT_FDCWD, url.path, &st, 0) == 0, (st.st_mode & S_IFMT) == S_IFREG, Darwin.access(url.path, R_OK) == 0 else { return nil }
        self.url = url
        name = url.lastPathComponent
        size = Int64(st.st_size)
        modified = Self.modified(st)
    }

    private static func modified(_ st: stat) -> Date {
        Date(timeIntervalSince1970: Double(st.st_mtimespec.tv_sec) + Double(st.st_mtimespec.tv_nsec) / 1e9)
    }

    /// One piece. A file that has changed since is refused: the pieces
    /// wouldn't belong together.
    func piece(offset: Int64, length: Int) throws -> Data {
        guard offset >= 0, length > 0, offset <= size else { throw PlatformError("Invalid piece of a file.", status: 400) }
        let fd = Darwin.open(url.path, O_RDONLY | O_NONBLOCK | O_CLOEXEC)
        guard fd >= 0 else { throw PlatformError("File is no longer available.", status: 404) }
        defer { Darwin.close(fd) }
        var st = stat()
        guard fstat(fd, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG else { throw PlatformError("File is no longer available.", status: 404) }
        guard Int64(st.st_size) == size, Self.modified(st) == modified else {
            throw PlatformError("The file has changed on the Mac. Send it again.", status: 409)
        }
        let wanted = Int(min(Int64(min(length, PartialUploads.maxPiece)), size - offset))
        var data = Data(count: wanted)
        var done = 0
        while done < wanted {
            let got = data.withUnsafeMutableBytes { pread(fd, $0.baseAddress! + done, wanted - done, off_t(offset) + off_t(done)) }
            if got < 0, errno == EINTR { continue }
            guard got > 0 else { throw PlatformError("File is no longer available.", status: 404) }
            done += got
        }
        return data
    }
}
