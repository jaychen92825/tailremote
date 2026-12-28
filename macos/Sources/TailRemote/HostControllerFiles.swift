import CryptoKit
import Foundation
import IOKit

// Files the Mac sends to the connected viewer (see PlatformSentFiles).
//   GET  /api/files/offers               {host, offers: [{id, files: [{token, name, size}]}]}, what waits for this viewer
//   POST /api/files/offers {id, state}   "saved" or "declined"
// A viewer is told to look by the word `files-offer` over its data channel,
// and looks by itself whenever it connects.
extension HostController {
    static let filesOffered = "files-offer"

    /// Who files would go to now; nil while nobody is connected.
    var fileViewer: PlatformSentFiles.Viewer? {
        guard let viewer = media.currentViewer else { return nil }
        let phone = viewer.phoneID
        let name = phone.flatMap { pairedPhoneName?($0) } ?? viewer.name
        return .init(addresses: viewer.addresses, name: name ?? "", sizeLimit: phone == nil ? nil : PlatformSentFiles.p2pSizeLimit)
    }

    /// Offers files to the connected viewer. nil: nobody is connected.
    func sendFiles(_ urls: [URL]) -> PlatformSentFiles.Refused? {
        guard let viewer = fileViewer else { return nil }
        let (batch, refused) = sentFiles.offer(urls, to: viewer)
        if batch != nil { media.tell(viewer.addresses, Self.filesOffered) }
        return refused
    }

    /// The person at the Mac takes back what the viewer hasn't saved.
    func withdrawFiles(_ id: String) {
        let addresses = sentFiles.batches.first { $0.id == id }?.viewer.addresses
        sentFiles.withdraw(id)
        if let addresses { media.tell(addresses, Self.filesOffered) }
    }

    func handleFilesRoute(_ req: HostRequest) throws -> HostResponse? {
        guard req.path == "/api/files/offers" else { return nil }
        let address = Self.normalizeClientIP(req.clientIP)
        switch req.method {
        case "GET":
            let offers = sentFiles.open(for: address).map { batch -> [String: Any] in
                ["id": batch.id, "files": batch.files.map { ["token": $0.token, "name": $0.file.name, "size": $0.file.size] as [String: Any] }]
            }
            return try .json(["host": Self.fileHost, "offers": offers] as [String: Any])
        case "POST":
            let body = try JSONObject.decode(req.body)
            guard let id = body["id"] as? String, let state = (body["state"] as? String).flatMap(PlatformSentFiles.State.init(rawValue:)),
                  state == .saved || state == .declined else { throw PlatformError("Invalid file offer.", status: 400) }
            // Taken back meanwhile: nothing left to say.
            _ = sentFiles.settle(id, as: state, by: address)
            return try .json([:] as [String: String])
        default:
            throw PlatformError("Method not supported.", status: 405)
        }
    }

    /// Tells this Mac from another one, so a page that comes back doesn't go
    /// on with a transfer that belongs to a different Mac.
    static let fileHost: String = {
        let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPlatformExpertDevice"))
        defer { if service != 0 { IOObjectRelease(service) } }
        let id = service == 0 ? nil : IORegistryEntryCreateCFProperty(service, kIOPlatformUUIDKey as CFString, kCFAllocatorDefault, 0)?
            .takeRetainedValue() as? String
        return SHA256.hash(data: Data(("tailremote-files|" + (id ?? Host.current().localizedName ?? "")).utf8)).prefix(8)
            .map { String(format: "%02x", $0) }.joined()
    }()
}
