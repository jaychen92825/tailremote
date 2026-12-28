import Foundation

/// Files the person at the Mac sends to the connected viewer ("Send Files" in
/// the menu, or dropped on the menu bar icon). The viewer shows them with a
/// Save button until they are saved or turned down, also after it was away:
/// a browser can't put a file on a phone by itself.
@MainActor
final class PlatformSentFiles {
    /// Where files go: a viewer with a session, by the addresses it may ask
    /// from (see MediaEngine.fileViewer).
    struct Viewer: Equatable {
        let addresses: Set<String>
        let name: String
        /// Over P2P the viewer keeps the file in memory until it is saved.
        let sizeLimit: Int64?
    }

    enum State: String { case waiting, sending, saved, declined }

    struct Batch: Identifiable {
        let id: String
        let viewer: Viewer
        let files: [(token: String, file: FileOnOffer)]
        let added: Date
        fileprivate(set) var state = State.waiting
        fileprivate(set) var fetched: [String: Int64] = [:]
        fileprivate(set) var settled: Date?

        var size: Int64 { files.reduce(0) { $0 + $1.file.size } }
        /// 0 to 1, of what the viewer has asked for so far.
        var progress: Double {
            size > 0 ? min(1, Double(fetched.values.reduce(0, +)) / Double(size)) : (state == .saved ? 1 : 0)
        }
        var isOpen: Bool { state == .waiting || state == .sending }
    }

    /// What couldn't be sent.
    struct Refused: Equatable {
        var folders: [String] = []
        var unreadable: [String] = []
        var tooBig: [String] = []
        var tooMany = false
        var isEmpty: Bool { self == Refused() }
    }

    static let maxFiles = 50
    static let p2pSizeLimit: Int64 = 500 * 1024 * 1024
    private static let keepOpen: TimeInterval = 24 * 60 * 60
    private static let keepSettled: TimeInterval = 10 * 60

    private(set) var batches: [Batch] = []
    /// The list, a state or the progress changed.
    var onChange: (() -> Void)?
    private let now: () -> Date

    init(now: @escaping () -> Date = Date.init) { self.now = now }

    /// Offers what can be sent; the rest comes back with the reason.
    func offer(_ urls: [URL], to viewer: Viewer) -> (batch: Batch?, refused: Refused) {
        prune()
        var refused = Refused()
        var files: [(String, FileOnOffer)] = []
        for url in urls {
            var isFolder: ObjCBool = false
            if FileManager.default.fileExists(atPath: url.path, isDirectory: &isFolder), isFolder.boolValue {
                refused.folders.append(url.lastPathComponent)
            } else if let file = FileOnOffer(url: url.resolvingSymlinksInPath()) {
                if let limit = viewer.sizeLimit, file.size > limit {
                    refused.tooBig.append(file.name)
                } else if files.count >= Self.maxFiles {
                    refused.tooMany = true
                } else {
                    files.append((UUID().uuidString, file))
                }
            } else {
                refused.unreadable.append(url.lastPathComponent)
            }
        }
        guard !files.isEmpty else { return (nil, refused) }
        let batch = Batch(id: UUID().uuidString, viewer: viewer, files: files, added: now())
        batches.append(batch)
        onChange?()
        return (batch, refused)
    }

    /// The person at the Mac takes it back.
    func withdraw(_ id: String) {
        batches.removeAll { $0.id == id }
        onChange?()
    }

    // MARK: Asked by the viewer

    func open(for address: String?) -> [Batch] {
        prune()
        guard let address else { return [] }
        return batches.filter { $0.isOpen && $0.viewer.addresses.contains(address) }
    }

    func settle(_ id: String, as state: State, by address: String?) -> Bool {
        guard let i = batches.firstIndex(where: { $0.id == id }), let address, batches[i].viewer.addresses.contains(address) else { return false }
        guard batches[i].isOpen else { return true }
        batches[i].state = state
        if state == .saved || state == .declined { batches[i].settled = now() }
        onChange?()
        return true
    }

    func file(_ token: String) -> FileOnOffer? {
        for batch in batches where batch.state != .declined {
            if let match = batch.files.first(where: { $0.token == token }) { return match.file }
        }
        return nil
    }

    func noteFetched(_ token: String, upTo end: Int64) {
        guard let i = batches.firstIndex(where: { $0.files.contains { $0.token == token } }), batches[i].isOpen,
              end > batches[i].fetched[token] ?? -1 else { return }
        let before = Int(batches[i].progress * 100)
        let was = batches[i].state
        batches[i].fetched[token] = end
        batches[i].state = .sending
        if was != .sending || Int(batches[i].progress * 100) != before { onChange?() }
    }

    private func prune() {
        let time = now()
        batches.removeAll { batch in
            if let settled = batch.settled { return time.timeIntervalSince(settled) > Self.keepSettled }
            return time.timeIntervalSince(batch.added) > Self.keepOpen
        }
    }
}
