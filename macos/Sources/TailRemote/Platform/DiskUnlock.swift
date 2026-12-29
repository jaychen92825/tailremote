import Darwin
import Foundation
import os
import SystemConfiguration

// One Mac helps another past the disk password.
//
// After a restart a Mac with FileVault waits for that password, and only
// macOS's own programs run: no TailRemote, no Tailscale. With Remote Login on,
// macOS (26 and later) takes the password over SSH there (`man
// apple_ssh_and_filevault`). A browser can't speak SSH, but another Mac on the
// same network can, and the phone reaches that one as always:
//
//   1. While the phone is connected to a Mac, the page keeps that Mac's card:
//      its name, account, addresses at home and public SSH host keys. It comes
//      over the paired connection, so the keys are known to be the right ones.
//   2. When that Mac waits for its disk password, the page, now connected to
//      the other Mac, sends it the card and the password somebody just typed.
//   3. The other Mac looks for the first one, and passes the password on only
//      to a machine that proves it holds one of the keys on the card (macOS
//      uses the same host keys before the disk is unlocked).
//
// Nothing is kept on the Mac that helps, neither the card nor the password.
// The password goes to ssh through a named pipe that only this account can
// open, never through an argument, the environment or a file.
struct DiskUnlock: Sendable {
    /// What it takes to find a Mac and to know that it is the right one.
    struct Card: Equatable, Sendable {
        var user: String
        var hosts: [String]
        /// "ssh-ed25519 AAAA…", as in a known_hosts file.
        var keys: [String]
    }

    enum State: String, Sendable {
        /// It waits for the disk password.
        case locked
        /// It is past that.
        case running
        /// Something answers at its address that isn't this Mac.
        case unrecognized
        case missing
        case wrongPassword = "wrong-password"
        /// It took the password; the disk opens in a moment.
        case sent
    }

    var ssh = "/usr/bin/ssh"
    /// Answers ssh's question for the password (see `answerIfAsked`).
    var helper = Bundle.main.executablePath ?? ""
    var port = 22
    /// Where else to look when none of the card's addresses is the Mac.
    var neighbours: @Sendable () -> [String] = { DiskUnlock.neighbourhood(WakeOnLAN.activeLANInterfaces()) }

    // MARK: The card

    static func card(from raw: Any?) throws -> Card {
        guard let raw = raw as? [String: Any], let user = raw["user"] as? String,
              let hosts = raw["hosts"] as? [String], let keys = raw["keys"] as? [String],
              let card = Card(user: user, hosts: hosts, keys: keys).checked else {
            throw PlatformError("Unknown Mac.", status: 400)
        }
        return card
    }

    /// This Mac's own card; nil when nobody could help it: without FileVault
    /// there is nothing to unlock, without Remote Login nothing answers.
    static func ownCard() -> Card? {
        guard readiness() == .ready else { return nil }
        let name = SCDynamicStoreCopyLocalHostName(nil) as String? ?? ""
        return Card(user: NSUserName(), hosts: [name + ".local"] + WakeOnLAN.activeLANInterfaces().map(\.ip), keys: ownKeys()).checked
    }

    static func ownKeys(in folder: String = "/etc/ssh") -> [String] {
        ["ed25519", "ecdsa", "rsa"].compactMap { kind in
            guard let line = try? String(contentsOfFile: "\(folder)/ssh_host_\(kind)_key.pub", encoding: .utf8) else { return nil }
            return line.split(separator: " ").prefix(2).joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }

    enum Readiness: Equatable, Sendable { case ready, remoteLoginOff, noFileVault }

    /// Runs two small programs of macOS: not for the main thread.
    static func readiness() -> Readiness {
        guard exitStatus("/usr/bin/fdesetup", ["isactive"]) == 0 else { return .noFileVault }
        return exitStatus("/bin/launchctl", ["print", "system/com.openssh.sshd"]) == 0 ? .ready : .remoteLoginOff
    }

    // MARK: Looking and unlocking

    /// `thorough`: also ask everything on this network that speaks SSH. Before
    /// the disk is unlocked the Mac may have another address than usual.
    func look(for card: Card, thorough: Bool) async -> State {
        await find(card, thorough: thorough).state
    }

    func unlock(_ card: Card, password: String) async throws -> State {
        guard !password.isEmpty, password.utf8.count <= 1024, !password.contains(where: \.isNewline) else {
            throw PlatformError("Supply the password.", status: 400)
        }
        let found = await find(card, thorough: true)
        guard found.state == .locked, let host = found.host else { return found.state }
        // One try only: macOS makes people wait after a few wrong ones.
        let method = found.methods.isEmpty || found.methods.contains("password") ? "password" : "keyboard-interactive"
        let taken = OSAllocatedUnfairLock(initialState: false)
        let said = await run(card, host: host, method: method, password: password, limit: 25) { taken.withLock { $0 = true } }
        switch Self.read(said) {
        case .unrecognized: return .unrecognized
        case .locked, .running: return .wrongPassword   // "Permission denied"
        // It hangs up to open the disk. Without the question for the password
        // the connection was lost before that.
        default: return taken.withLock { $0 } ? .sent : .missing
        }
    }

    private struct Found: Sendable {
        var state = State.missing
        var host: String?
        var methods: [String] = []
    }

    private func find(_ card: Card, thorough: Bool) async -> Found {
        let known = await ask(card.hosts, card)
        guard known.state == .missing || known.state == .unrecognized, thorough else { return known }
        let tried = Set(card.hosts)
        let port = port, neighbours = neighbours
        let others = await Self.offMain { Self.answering(neighbours().filter { !tried.contains($0) }, port: port) }
        let found = await ask(others, card)
        // What somebody else's machine answers doesn't matter.
        return found.state == .locked || found.state == .running ? found : known
    }

    /// Asks all of them at once, without a password: ssh first checks the
    /// keys, and then the Mac says whether it is locked.
    private func ask(_ hosts: [String], _ card: Card) async -> Found {
        await withTaskGroup(of: Found.self) { group in
            for host in hosts {
                group.addTask {
                    let said = await run(card, host: host, method: "none", password: nil, limit: 9)
                    return Found(state: Self.read(said), host: host, methods: Self.methods(in: said))
                }
            }
            var best = Found()
            let order: [State] = [.locked, .running, .unrecognized, .missing]
            for await found in group where order.firstIndex(of: found.state)! < order.firstIndex(of: best.state)! { best = found }
            return best
        }
    }

    /// What ssh's words mean when it tried to log in without success.
    static func read(_ said: String) -> State {
        if said.contains("Host key verification failed") || said.contains("REMOTE HOST IDENTIFICATION HAS CHANGED") { return .unrecognized }
        guard said.contains("Permission denied (") else { return .missing }
        // macOS says "This system is locked. To unlock it, …" there, and takes
        // a password only.
        return said.contains("system is locked") || !methods(in: said).contains("publickey") ? .locked : .running
    }

    static func methods(in said: String) -> [String] {
        guard let line = said.range(of: "Permission denied (", options: .backwards), let end = said[line.upperBound...].firstIndex(of: ")") else { return [] }
        return said[line.upperBound..<end].split(separator: ",").map(String.init)
    }

    // MARK: ssh

    private static let alias = "tailremote-disk-unlock"
    private static let answerKey = "TAILREMOTE_SSH_ANSWER"

    /// What ssh printed. Nothing of this account's SSH setup is used, and a
    /// machine without one of the card's keys gets no further than showing its
    /// own.
    private func run(_ card: Card, host: String, method: String, password: String?, limit: Double,
                     onTaken: @escaping @Sendable () -> Void = {}) async -> String {
        await Self.offMain {
            let folder = FileManager.default.temporaryDirectory.appending(path: "tailremote-\(UUID().uuidString)").path
            guard mkdir(folder, 0o700) == 0 else { return "" }
            defer { try? FileManager.default.removeItem(atPath: folder) }
            let known = folder + "/known_hosts", pipe = folder + "/answer"
            let lines = card.keys.map { "\(Self.alias) \($0)\n" }.joined()
            guard (try? lines.write(toFile: known, atomically: false, encoding: .utf8)) != nil else { return "" }

            let process = Process(), output = Pipe()
            process.executableURL = URL(fileURLWithPath: ssh)
            process.arguments = [
                "-F", "/dev/null", "-T", "-x", "-a", "-p", String(port), "-l", card.user,
                "-o", "HostKeyAlias=\(Self.alias)", "-o", "UserKnownHostsFile=\(known)", "-o", "GlobalKnownHostsFile=/dev/null",
                "-o", "StrictHostKeyChecking=yes", "-o", "UpdateHostKeys=no", "-o", "VerifyHostKeyDNS=no",
                "-o", "PreferredAuthentications=\(method)", "-o", "PubkeyAuthentication=no", "-o", "NumberOfPasswordPrompts=1",
                "-o", "ConnectTimeout=5", "-o", "ConnectionAttempts=1", "-o", "ServerAliveInterval=5", "-o", "ControlPath=none",
                "-o", "LogLevel=INFO", "--", host,
            ]
            var environment = ["PATH": "/usr/bin:/bin", "HOME": NSHomeDirectory(), "LC_ALL": "C"]
            if password != nil {
                guard mkfifo(pipe, 0o600) == 0 else { return "" }
                environment["SSH_ASKPASS"] = helper
                environment["SSH_ASKPASS_REQUIRE"] = "force"
                environment[Self.answerKey] = pipe
            }
            process.environment = environment
            process.standardInput = FileHandle.nullDevice
            process.standardOutput = FileHandle.nullDevice
            process.standardError = output
            guard (try? process.run()) != nil else { return "" }
            let clock = DispatchQueue.global(qos: .userInitiated)
            let stop = DispatchWorkItem { process.terminate() }
            clock.asyncAfter(deadline: .now() + limit, execute: stop)
            if let password { clock.async { if Self.give(password, to: pipe, while: { process.isRunning }) { onTaken() } } }
            let said = output.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            stop.cancel()
            return String(decoding: said, as: UTF8.self)
        }
    }

    /// Waits for the program ssh starts to open the pipe, for as long as ssh runs.
    private static func give(_ password: String, to pipe: String, while running: () -> Bool) -> Bool {
        signal(SIGPIPE, SIG_IGN)
        while running() {
            let end = open(pipe, O_WRONLY | O_NONBLOCK)
            if end >= 0 {
                _ = Array(password.utf8).withUnsafeBytes { write(end, $0.baseAddress, $0.count) }
                close(end)
                return true
            }
            usleep(20_000)
        }
        return false
    }

    /// ssh starts this program again to ask for the password, with its question
    /// as the argument and the name of the pipe in the environment.
    static func answerIfAsked() {
        guard let pipe = ProcessInfo.processInfo.environment[answerKey] else { return }
        guard CommandLine.arguments.dropFirst().first?.lowercased().contains("password") == true else { exit(1) }
        alarm(20)
        let end = open(pipe, O_RDONLY | O_NOFOLLOW)
        guard end >= 0, let password = try? FileHandle(fileDescriptor: end).readToEnd(), !password.isEmpty else { exit(1) }
        FileHandle.standardOutput.write(password + Data("\n".utf8))
        exit(0)
    }

    // MARK: The network at home

    /// The other addresses of the /24 around each of this Mac's own.
    static func neighbourhood(_ interfaces: [LANInterface]) -> [String] {
        let own = Set(interfaces.map(\.ip))
        var seen = Set<String>()
        return interfaces.filter { Card.isAtHome($0.ip) }.flatMap { interface -> [String] in
            let net = interface.ip.split(separator: ".").prefix(3).joined(separator: ".")
            guard seen.insert(net).inserted else { return [] }
            return (1...254).map { "\(net).\($0)" }.filter { !own.contains($0) }
        }
    }

    /// Those that take a connection on the port, asked 64 at a time.
    static func answering(_ hosts: [String], port: Int, within ms: Int32 = 700) -> [String] {
        stride(from: 0, to: hosts.count, by: 64).flatMap { start -> [String] in
            var open: [(host: String, fd: Int32)] = []
            defer { for one in open { close(one.fd) } }
            for host in hosts[start..<min(start + 64, hosts.count)] {
                var address = sockaddr_in()
                address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
                address.sin_family = sa_family_t(AF_INET)
                address.sin_port = in_port_t(truncatingIfNeeded: port).bigEndian
                guard inet_pton(AF_INET, host, &address.sin_addr) == 1 else { continue }
                let fd = socket(AF_INET, SOCK_STREAM, 0)
                guard fd >= 0 else { continue }
                _ = fcntl(fd, F_SETFL, O_NONBLOCK)
                let result = withUnsafePointer(to: &address) {
                    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
                }
                if result == 0 || errno == EINPROGRESS { open.append((host, fd)) } else { close(fd) }
            }
            var found: [String] = []
            var waiting = open
            let end = DispatchTime.now().uptimeNanoseconds + UInt64(ms) * 1_000_000
            while !waiting.isEmpty {
                let now = DispatchTime.now().uptimeNanoseconds
                guard now < end else { break }
                var polls = waiting.map { pollfd(fd: $0.fd, events: Int16(POLLOUT), revents: 0) }
                guard poll(&polls, nfds_t(polls.count), Int32((end - now) / 1_000_000) + 1) > 0 else { break }
                for (index, item) in polls.enumerated().reversed() where item.revents != 0 {
                    var error: Int32 = 0
                    var size = socklen_t(MemoryLayout<Int32>.size)
                    getsockopt(item.fd, SOL_SOCKET, SO_ERROR, &error, &size)
                    if error == 0, item.revents & Int16(POLLHUP) == 0 { found.append(waiting[index].host) }
                    waiting.remove(at: index)
                }
            }
            return found
        }
    }

    // MARK: Small things

    private static func exitStatus(_ program: String, _ arguments: [String]) -> Int32 {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: program)
        process.arguments = arguments
        process.standardOutput = FileHandle.nullDevice
        process.standardError = FileHandle.nullDevice
        guard (try? process.run()) != nil else { return -1 }
        process.waitUntilExit()
        return process.terminationStatus
    }

    static func offMain<T: Sendable>(_ work: @escaping @Sendable () -> T) async -> T {
        await withCheckedContinuation { done in
            DispatchQueue.global(qos: .userInitiated).async { done.resume(returning: work()) }
        }
    }
}

extension DiskUnlock.Card {
    /// A card comes from a page and ends up in a command and a file: only
    /// what belongs there, and only addresses that are on a home network.
    var checked: Self? {
        let hosts = hosts.filter { Self.isAtHome($0) || Self.matches($0, #"[A-Za-z0-9][A-Za-z0-9-]{0,62}\.local"#) }
        let keys = keys.filter { Self.matches($0, #"(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)) [A-Za-z0-9+/]{40,1200}={0,2}"#) }
        guard Self.matches(user, "[A-Za-z0-9_][A-Za-z0-9._-]{0,63}"), !hosts.isEmpty, !keys.isEmpty else { return nil }
        return .init(user: user, hosts: Array(hosts.prefix(8)), keys: Array(keys.prefix(8)))
    }

    private static func matches(_ text: String, _ pattern: String) -> Bool {
        text.range(of: "^(?:\(pattern))\\z", options: .regularExpression) != nil
    }

    static func isAtHome(_ address: String) -> Bool {
        var parsed = in_addr()
        guard inet_pton(AF_INET, address, &parsed) == 1 else { return false }
        let value = UInt32(bigEndian: parsed.s_addr)
        return value >> 24 == 10 || value >> 20 == 0xAC1 || value >> 16 == 0xC0A8 || value >> 16 == 0xA9FE
    }
}
