import Foundation
import Testing

@testable import HelperCore

@Suite("Output mute restore")
struct OutputMuteRestoreTests {
    private let speakers = OutputMuteSnapshot(
        deviceUID: "BuiltInSpeakerDevice",
        method: .mute,
        previousMute: false
    )

    @Test("restores the snapshotted device even when it is no longer the default")
    func restoresOriginalWhenDefaultChanged() {
        // The bug: unmute compared the numeric default-output id, dropped the
        // lock, and returned — speakers stayed muted, headphones now default.
        let decision = OutputMuteRestore.decide(
            snapshot: speakers,
            snapshottedDeviceExists: true,
            currentMute: true,
            currentVolume: nil
        )
        #expect(decision == .restore(speakers))
        #expect(OutputMuteRestore.dropLock(after: decision, applySucceeded: true))
        // Apply failed: lock stays so a later unmute can retry.
        #expect(OutputMuteRestore.dropLock(after: decision, applySucceeded: false) == false)
    }

    @Test("keeps the lock when the muted device has vanished")
    func missingDeviceRetries() {
        let decision = OutputMuteRestore.decide(
            snapshot: speakers,
            snapshottedDeviceExists: false,
            currentMute: nil,
            currentVolume: nil
        )
        #expect(decision == .retryLater(reason: "snapshotted device BuiltInSpeakerDevice is not present"))
        #expect(OutputMuteRestore.dropLock(after: decision, applySucceeded: true) == false)
    }

    @Test("does not unmute a user who already unmuted")
    func doesNotClobberUnmute() {
        let decision = OutputMuteRestore.decide(
            snapshot: speakers,
            snapshottedDeviceExists: true,
            currentMute: false,
            currentVolume: nil
        )
        #expect(decision == .abandon(reason: "user already unmuted"))
        #expect(OutputMuteRestore.dropLock(after: decision, applySucceeded: false))
    }

    @Test("does not stamp volume over a user who turned it up")
    func doesNotClobberVolume() {
        let snapshot = OutputMuteSnapshot(
            deviceUID: "BuiltInSpeakerDevice",
            method: .volume,
            previousVolume: 0.42
        )
        let decision = OutputMuteRestore.decide(
            snapshot: snapshot,
            snapshottedDeviceExists: true,
            currentMute: nil,
            currentVolume: 0.5
        )
        #expect(decision == .abandon(reason: "user changed volume"))
    }

    @Test("restores volume when it is still at zero")
    func restoresVolumeWhenStillOurs() {
        let snapshot = OutputMuteSnapshot(
            deviceUID: "BuiltInSpeakerDevice",
            method: .volume,
            previousVolume: 0.42
        )
        let decision = OutputMuteRestore.decide(
            snapshot: snapshot,
            snapshottedDeviceExists: true,
            currentMute: nil,
            currentVolume: 0
        )
        #expect(decision == .restore(snapshot))
    }

    @Test("drops a leftover lock from the numeric-id build rather than retrying forever")
    func legacyNumericIDAbandons() {
        let snapshot = OutputMuteSnapshot(deviceUID: "87", method: .mute, previousMute: false)
        let decision = OutputMuteRestore.decide(
            snapshot: snapshot,
            snapshottedDeviceExists: false,
            currentMute: nil,
            currentVolume: nil
        )
        #expect(decision == .abandon(reason: "legacy numeric device id; cannot restore"))
        #expect(OutputMuteRestore.dropLock(after: decision, applySucceeded: false))
    }

    @Test("a vanished real UID is retried, not abandoned")
    func realUIDMissingRetries() {
        #expect(OutputMuteRestore.isLegacyNumericID("BuiltInSpeakerDevice") == false)
        #expect(OutputMuteRestore.isLegacyNumericID("87"))
        #expect(OutputMuteRestore.isLegacyNumericID("") == false)
    }

    // MARK: - Lock owner

    private func lock(owner: Int32?) -> OutputMuteSnapshot {
        OutputMuteSnapshot(
            deviceUID: "BuiltInSpeakerDevice", method: .mute, previousMute: false, ownerPid: owner)
    }

    @Test("a running helper's lock is left alone")
    func liveOwnerKeepsItsLock() {
        // The bug: a test run's helper launched while the app was recording,
        // restored the app's lock and unmuted the user mid-dictation.
        var asked: [Int32] = []
        let owner = OutputMuteRestore.ownerOfLock(
            lock(owner: 500), currentPid: 900, isAlive: { asked.append($0); return true })
        #expect(owner == .liveProcess(pid: 500))
        #expect(asked == [500])
    }

    @Test("a dead helper's lock is restored")
    func deadOwnerIsAbandoned() {
        let owner = OutputMuteRestore.ownerOfLock(
            lock(owner: 500), currentPid: 900, isAlive: { _ in false })
        #expect(owner == .abandoned)
    }

    @Test("a lock from before owner pids is restored, as that build would have")
    func legacyLockIsAbandoned() throws {
        // Decoded from the exact shape the previous build wrote, so the missing
        // field is proven to decode rather than to throw and strand the lock.
        let json = #"{"deviceUID":"BuiltInSpeakerDevice","method":"mute","previousMute":false}"#
        let legacy = try JSONDecoder().decode(OutputMuteSnapshot.self, from: Data(json.utf8))
        #expect(legacy.ownerPid == nil)
        let owner = OutputMuteRestore.ownerOfLock(
            legacy, currentPid: 900, isAlive: { _ in Issue.record("no pid to ask about"); return true })
        #expect(owner == .abandoned)
    }

    @Test("a lock carrying this process's own pid is a dead helper's, not ours")
    func reusedPidIsAbandoned() {
        // This process would be holding the snapshot in memory if it had muted,
        // so a lock with its pid on disk was left by a helper whose pid was
        // reused. Asking `kill(pid, 0)` would answer "alive" — about ourselves.
        let owner = OutputMuteRestore.ownerOfLock(
            lock(owner: 900), currentPid: 900, isAlive: { _ in true })
        #expect(owner == .abandoned)
    }

    @Test("the owner pid survives the round trip through the lock file")
    func ownerPidRoundTrips() throws {
        let written = lock(owner: 4242)
        let read = try JSONDecoder().decode(
            OutputMuteSnapshot.self, from: JSONEncoder().encode(written))
        #expect(read == written)
    }
}
