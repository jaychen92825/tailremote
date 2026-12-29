import Foundation
import Security

// The saved Mac password moves from the installed version to a new one.
//
// The Keychain lets a program read the password by the hash of its code, as
// it does for everything that isn't signed with a certificate from Apple. So
// each new build had to ask for it, with a dialog on the Mac that wants the
// login password: nobody could update the Mac from somewhere else.
//
//   <installed app>/Contents/MacOS/TailRemote unlock-handover <new app>
//
// starts the new version with a pipe and, once macOS confirms that what runs
// there has this app's identifier and certificate, takes the item out of the
// Keychain and sends the password. The new version checks who started it the
// same way and puts the item back as its own. If that fails, the old version
// does. The password is never in an argument, a file or the output.
enum UnlockHandover {
    static let giveCommand = "unlock-handover"
    static let takeCommand = "unlock-takeover"

    /// 0: the new version has the password, or none is saved.
    static func give(to app: String?) -> Int32 {
        guard let app, let program = Bundle(path: app)?.executableURL else { return fail("No app there.") }
        guard PlatformUnlock.keychainItemExists else {
            print("No unlock password is saved.")
            return 0
        }
        guard let password = PlatformUnlock.readPassword() else {
            return fail("This version may not read the saved password itself.")
        }
        let taker = Process(), pipe = Pipe()
        taker.executableURL = program
        taker.arguments = [takeCommand]
        // Nothing from here that could load other code into it.
        taker.environment = [:]
        taker.standardInput = pipe
        // A new version that is gone already must not end this one.
        signal(SIGPIPE, SIG_IGN)
        do { try taker.run() } catch { return fail("The new version didn't start.") }
        guard isThisApp(taker.processIdentifier) else {
            taker.terminate()
            return fail("The new version isn't signed like this one.")
        }
        guard PlatformUnlock.deleteKeychainItem() == errSecSuccess else {
            taker.terminate()
            return fail("The saved password couldn't be moved.")
        }
        try? pipe.fileHandleForWriting.write(contentsOf: Data(password.utf8))
        try? pipe.fileHandleForWriting.close()
        taker.waitUntilExit()
        if taker.terminationReason == .exit, taker.terminationStatus == 0 {
            print("The new version has the unlock password.")
            return 0
        }
        let kept = PlatformUnlock.addKeychainItem(password) == errSecSuccess
        return fail(kept ? "The new version didn't take the password. This one keeps it."
                         : "The password is no longer saved. Save it again in the TailRemote window.")
    }

    static func take() -> Int32 {
        guard isThisApp(getppid()),
              let data = try? FileHandle.standardInput.read(upToCount: 4096),
              let password = String(data: data, encoding: .utf8), !password.isEmpty,
              PlatformUnlock.addKeychainItem(password) == errSecSuccess,
              PlatformUnlock.readPassword() == password else { return 1 }
        return 0
    }

    /// The running program has this app's identifier and certificate, and its
    /// code is unchanged.
    static func isThisApp(_ pid: pid_t) -> Bool {
        var own: SecCode?, file: SecStaticCode?, requirement: SecRequirement?, other: SecCode?
        guard SecCodeCopySelf([], &own) == errSecSuccess, let own,
              SecCodeCopyStaticCode(own, [], &file) == errSecSuccess, let file,
              SecCodeCopyDesignatedRequirement(file, [], &requirement) == errSecSuccess, let requirement,
              SecCodeCopyGuestWithAttributes(nil, [kSecGuestAttributePid: pid] as CFDictionary, [], &other) == errSecSuccess,
              let other else { return false }
        return SecCodeCheckValidity(other, [], requirement) == errSecSuccess
    }

    private static func fail(_ message: String) -> Int32 {
        fputs(message + "\n", stderr)
        return 1
    }
}
