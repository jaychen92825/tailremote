import Foundation
import XCTest
@testable import TailRemote

/// Several devices on one Mac: who operates it, and how that changes hands.
final class ControlDeskTests: XCTestCase {
    @MainActor
    private final class Room {
        let desk = ControlDesk()
        var idle: Set<String> = []
        var replies: [String] = []

        init(_ keys: String...) {
            desk.isIdle = { [weak self] in self?.idle.contains($0) == true }
            desk.onReply = { [weak self] in self?.replies.append($0 + " " + $1.rawValue) }
            for key in keys { arrive(key) }
        }

        func arrive(_ key: String) { desk.arrive(key, name: key, addresses: [key + "-address"]) }
        func id(_ key: String) -> String { desk.devices[key]?.id ?? "" }
    }

    @MainActor
    func testTheFirstOperatesAndTheNextWatches() {
        let room = Room("phone", "laptop")
        XCTAssertEqual(room.desk.operating, "phone")
        XCTAssertTrue(room.desk.mayOperate(address: "phone-address", keys: ["phone"]))
        XCTAssertFalse(room.desk.mayOperate(address: "laptop-address", keys: ["laptop"]))
        XCTAssertFalse(room.desk.mayOperate(address: "tablet-address", keys: []))
    }

    @MainActor
    func testAskedForItIsHandedOverOrNot() {
        let room = Room("phone", "laptop", "tablet")
        room.desk.ask("laptop")
        XCTAssertEqual(room.desk.asking?.key, "laptop")
        XCTAssertEqual(room.desk.operating, "phone")
        room.desk.ask("tablet")
        XCTAssertEqual(room.replies, ["tablet busy"])
        // Only the one that operates has a say.
        room.desk.answer("tablet", handOver: true)
        XCTAssertEqual(room.desk.operating, "phone")
        room.desk.answer("phone", handOver: false)
        XCTAssertEqual(room.replies, ["tablet busy", "laptop declined"])
        XCTAssertNil(room.desk.asking)
        room.desk.ask("laptop")
        room.desk.answer("phone", handOver: true)
        XCTAssertEqual(room.desk.operating, "laptop")
        XCTAssertNil(room.desk.asking)
    }

    @MainActor
    func testWithoutAnAnswerItIsHandedOver() async throws {
        let room = Room("phone", "laptop")
        room.desk.askTime = .milliseconds(80)
        room.desk.ask("laptop")
        try await Task.sleep(for: .milliseconds(20))
        XCTAssertEqual(room.desk.operating, "phone")
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(room.desk.operating, "laptop")
    }

    @MainActor
    func testTakenBackOrDeclinedItStays() async throws {
        let room = Room("phone", "laptop")
        room.desk.askTime = .milliseconds(60)
        room.desk.ask("laptop")
        room.desk.withdraw("laptop")
        room.desk.ask("laptop")
        room.desk.answer("phone", handOver: false)
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(room.desk.operating, "phone")
    }

    @MainActor
    func testNobodyLooksSoNobodyIsAsked() {
        let room = Room("phone", "laptop")
        room.idle = ["phone"]
        room.desk.ask("laptop")
        XCTAssertEqual(room.desk.operating, "laptop")
        XCTAssertNil(room.desk.asking)
        // One that comes to a Mac nobody looks at operates it at once.
        room.idle = ["phone", "laptop"]
        room.arrive("tablet")
        XCTAssertEqual(room.desk.operating, "tablet")
    }

    @MainActor
    func testHandedOverUnasked() {
        let room = Room("phone", "laptop")
        room.desk.give("laptop", to: room.id("laptop"))
        XCTAssertEqual(room.desk.operating, "phone")
        room.desk.give("phone", to: "nobody")
        XCTAssertEqual(room.desk.operating, "phone")
        room.desk.give("phone", to: room.id("laptop"))
        XCTAssertEqual(room.desk.operating, "laptop")
    }

    @MainActor
    func testAShortDropKeepsTheRole() async throws {
        let room = Room("phone", "laptop")
        room.desk.lostGrace = .milliseconds(150)
        room.desk.leave("phone", .lost)
        XCTAssertEqual(room.desk.operating, "phone")
        XCTAssertFalse(room.desk.mayOperate(address: "laptop-address", keys: ["laptop"]))
        // Its requests before it is connected again.
        XCTAssertTrue(room.desk.mayOperate(address: "phone-address", keys: []))
        room.arrive("phone")
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(room.desk.operating, "phone")
        // Gone for good: nobody operates, and nobody is made to.
        room.desk.leave("phone", .lost)
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertNil(room.desk.operating)
        room.desk.ask("laptop")
        XCTAssertEqual(room.desk.operating, "laptop")
    }

    @MainActor
    func testOneThatComesBackByItselfDoesNotTakeOver() {
        let room = Room("phone", "laptop")
        room.idle = ["phone"]
        room.desk.leave("laptop", .lost)
        room.arrive("laptop")
        XCTAssertEqual(room.desk.operating, "phone")
        // After Disconnect it was opened anew by somebody.
        room.desk.leave("laptop", .finished)
        room.arrive("laptop")
        XCTAssertEqual(room.desk.operating, "laptop")
    }

    @MainActor
    func testDisconnectedItIsFree() {
        let room = Room("phone", "laptop")
        room.desk.leave("phone", .finished)
        XCTAssertNil(room.desk.operating)
        room.arrive("tablet")
        XCTAssertEqual(room.desk.operating, "tablet")
        // Somebody waiting for an answer has it.
        room.desk.ask("laptop")
        room.desk.leave("tablet", .finished)
        XCTAssertEqual(room.desk.operating, "laptop")
    }

    func testWhatOnlyTheOneThatOperatesMayDo() {
        for path in ["/api/clipboard", "/api/displays", "/api/displays/1/mode", "/api/windows/move", "/api/windows/autofit", "/api/apps/open",
                     "/api/apps/quit", "/api/host-blank", "/api/away", "/api/main-display/auto", "/api/background-hold", "/api/mic/install",
                     "/api/unlock", "/api/drop-target", "/api/update/install"] {
            XCTAssertTrue(HostController.needsControl("POST", path), path)
        }
        XCTAssertTrue(HostController.needsControl("DELETE", "/api/displays/1"))
        XCTAssertTrue(HostController.needsControl("GET", "/api/clipboard"))
        // Its own picture, and what it only looks at.
        for path in ["/api/offer", "/api/sessions/1/display", "/api/sessions/1/disconnect", "/api/files/offers", "/api/disk-unlock"] {
            XCTAssertFalse(HostController.needsControl("POST", path), path)
        }
        for path in ["/api/status", "/api/windows", "/api/apps", "/api/files/offers"] {
            XCTAssertFalse(HostController.needsControl("GET", path), path)
        }
    }

    @MainActor
    func testThreeAtMostButAForgottenOneGivesWay() {
        let room = Room("phone", "laptop", "tablet")
        XCTAssertFalse(room.desk.isFull(for: "laptop"))
        XCTAssertTrue(room.desk.isFull(for: "other"))
        XCTAssertNil(room.desk.spare)
        room.idle = ["phone"]
        XCTAssertEqual(room.desk.spare, "phone")
        room.idle = ["phone", "tablet"]
        XCTAssertEqual(room.desk.spare, "tablet")
    }
}
