/// AVAudioEngine capture. Prepare and start are different operations.
///
/// Every hold used to construct a new engine, `prepare()`, install a tap and
/// `start()` it, then `stop()` which **releases the prepare() allocations**
/// (Apple's own note on `stop()`). That is a cold HAL open on every Fn press,
/// typically a few hundred milliseconds, and speech during it is never a
/// sample — the first word of a hold, every time. Connect-time buffering
/// cannot rescue audio from a device that is not open yet.
///
/// The graph is now built and `prepare()`d while idle (process launch, and
/// again after a device change). `start` only installs the tap and starts
/// hardware. `stop` **pauses** rather than `stop()`s so those allocations
/// survive; `pause()` stops the audio hardware (orange indicator off) and
/// does not deallocate `prepare()`. Process exit is the one path that
/// `stop()`s, via `dispose()`.
///
/// Idea from FluidVoice's prepare/start split; reimplemented against
/// AVAudioEngine. No source copied.
///
/// There is no voice-processing IO, no echo canceller, no AGC — a raw tap
/// on the HAL input, converted to 16 kHz mono PCM16.
///
/// **Which input.** The system default, except when that is a Bluetooth
/// headset and the built-in microphone is usable: then the input node is
/// pinned to the built-in microphone so the headset never leaves A2DP
/// (`InputRouting` has the measurements). The pin is decided at graph build
/// time and re-checked on every `start`, so plugging AirPods in or out while
/// idle is picked up by the next hold.
///
/// **Configuration changes.** `GraphRebuildGovernor` decides whether an
/// `AVAudioEngineConfigurationChange` is worth a rebuild. Rebuilding on every
/// one is what looped at ~5 Hz with a Bluetooth default input in 0.6.0.
///
/// **Orange indicator.** `prepare()` must not light it; `start()` must; `pause()`
/// must turn it off. If a real Mac ever shows orange while idle, `pause()`
/// is the first thing to look at — fall back to `stop()` + `prepare()` on
/// the session-end path rather than leaving the indicator on.

import AVFoundation
import CaptureCore
import CaptureObjC
import Foundation

final class CaptureEngine {
    struct OpenError: Error {
        let code: CaptureErrorCode
        let message: String
        let hint: String
    }

    /// 512 frames. **Chosen, not measured.** The previous 4096 at 48 kHz is
    /// ~85 ms before the first tap callback; 512 is ~11 ms. The callback still
    /// contains those frames, so this is delivery latency for the HUD level
    /// and `first_pcm_main`, not clipping — clipping is the device not being
    /// open. Apple treats the value as a hint.
    private static let tapBufferFrames: AVAudioFrameCount = 512

    /// Longest `stop` waits for the tap to deliver audio up to the moment of
    /// the stop. About 75 ms (median) used to be lost there: the buffer still
    /// in the IO cycle. Main waits up to 250 ms for `drained`, so this has to
    /// stay well inside that.
    private static let postRollCap: DispatchTimeInterval = .milliseconds(120)

    private var engine: AVAudioEngine?
    private var converter: AVAudioConverter?
    private var outputFormat: AVAudioFormat?
    private var hardwareFormat: AVAudioFormat?
    private var chunker = PcmChunker(chunkBytes: 3200)
    private var tapInstalled = false
    /// Our own latch. After `pause()`, `engine.isRunning` can stay true, so
    /// it is not a safe stand-in for "hardware is capturing".
    private var ioRunning = false
    private var onChunks: (([PcmChunk]) -> Void)?
    private let lock = NSLock()
    private var configObserver: NSObjectProtocol?
    private var handlingConfigChange = false
    private var governor = GraphRebuildGovernor()
    /// A configuration change is waiting out the governor's settle window.
    private var lookAgainScheduled = false
    /// What `captureTarget` returned when the graph was built, whether or not
    /// the pin then took. Comparing against `pinnedDevice` instead would see
    /// a failed pin as a change on every look.
    private var graphTarget: AudioDeviceID?
    /// The device that target resolved to at build time: the pin, or the
    /// system default when following it. A new default input is a change even
    /// when its format happens to match the old one.
    private var graphDevice: AudioDeviceID?
    /// The pin state last written to stderr, so the line appears when it
    /// changes and not on every rebuild.
    private var loggedPinned = false
    /// Set while `stop` waits for the post-roll; the tap signals once a
    /// buffer reaches `hostTime`.
    private var postRoll: (hostTime: UInt64, done: DispatchSemaphore)?
    private var startSilence = StartSilenceMeter(windowSamples: 16_000)
    /// A live take whose microphone could not be brought back after a device
    /// change. Main thread. Gets the session's partial chunk; the session is
    /// already released.
    var onLiveFailure: ((OpenError, PcmChunk?) -> Void)?
    /// The latest `start`'s setting, so idle re-prepares (launch, device
    /// change) build the graph the next hold will want. Starts `true` to
    /// match the app's default; the first `start` corrects it.
    private var preferBuiltInMic = true
    /// The device the current graph's input node is pinned to; `nil` when it
    /// follows the system default.
    private var pinnedDevice: AudioDeviceID?

    /// Build and `prepare()` the graph without starting IO.
    ///
    /// Safe at process launch: `prepare()` does not start hardware. Skipped
    /// when microphone permission is not yet granted, so a first-run TCC
    /// prompt still happens at the first press rather than at launch. Failures
    /// are swallowed; `start` retries and is what reports to the user.
    func prepareIdle(sampleRate: Double) {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized:
            break
        default:
            return
        }
        do {
            _ = try ensureGraph(sampleRate: sampleRate)
        } catch let error as OpenError {
            logStderr("idle prepare skipped: \(error.message)")
        } catch {
            logStderr("idle prepare skipped")
        }
    }

    /// The device this graph opens: the pin, or `nil` for the system default.
    var openedDevice: AudioDeviceID? { pinnedDevice }

    func start(
        sampleRate: Double,
        chunkBytes: Int,
        preferBuiltInMic: Bool,
        onChunks: @escaping ([PcmChunk]) -> Void
    ) throws {
        let t0 = CFAbsoluteTimeGetCurrent()
        _ = releaseSession(dropTail: true)
        self.preferBuiltInMic = preferBuiltInMic

        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .denied, .restricted:
            throw OpenError(
                code: .audioPermission,
                message: "Grok Dictate is not allowed to use the microphone.",
                hint: "Open System Settings → Privacy & Security → Microphone and switch Grok Dictate on, then try again."
            )
        default:
            break
        }

        lock.lock()
        self.onChunks = onChunks
        chunker = PcmChunker(chunkBytes: chunkBytes)
        startSilence = StartSilenceMeter(windowSamples: Int(sampleRate))
        lock.unlock()

        let reused: Bool
        do {
            reused = try openIO(sampleRate: sampleRate)
        } catch {
            // No session: a later configuration change must not try to
            // restart one.
            lock.lock()
            self.onChunks = nil
            lock.unlock()
            throw error
        }

        let ms = Int(((CFAbsoluteTimeGetCurrent() - t0) * 1000).rounded())
        logStderr("engine start \(ms) ms (\(reused ? "warm" : "cold"))")
    }

    /// Build or reuse the graph, install the tap and start hardware. Leaves
    /// the session — callback and chunker — alone, so a restart after a
    /// device change keeps the partial chunk.
    private func openIO(sampleRate: Double) throws -> Bool {
        let reused = try ensureGraph(sampleRate: sampleRate)
        guard let engine else {
            throw OpenError(
                code: .audioDevice,
                message: "Could not build a 16 kHz mono PCM16 stream.",
                hint: "Try dictating again. If it keeps happening, rebuild the capture binary with `./native/build.sh`."
            )
        }

        if !tapInstalled {
            try installTap(on: engine)
        }

        do {
            try startEngine(engine)
        } catch {
            removeTap(from: engine)
            throw OpenError(
                code: .audioDevice,
                message: "Could not start the microphone.",
                hint: "Check System Settings → Privacy & Security → Microphone and switch Grok Dictate on."
            )
        }
        return reused
    }

    private func startEngine(_ engine: AVAudioEngine) throws {
        var failure: Error?
        try objcAudio("start") {
            do {
                try engine.start()
            } catch {
                failure = error
            }
        }
        if let failure { throw failure }
        ioRunning = true
    }

    /// - Parameter postRoll: keep the tap delivering until a buffer reaches
    ///   the moment of this call (at most `postRollCap`), so the audio still
    ///   in the IO cycle — the end of the last word — is not thrown away.
    ///   Blocks the calling thread for that long; the tap runs on its own.
    func stop(dropTail: Bool, postRoll: Bool = false) -> PcmChunk? {
        var postRollMs: Int?
        if postRoll, !dropTail, ioRunning {
            let t0 = CFAbsoluteTimeGetCurrent()
            let done = DispatchSemaphore(value: 0)
            lock.lock()
            let live = onChunks != nil
            if live { self.postRoll = (mach_absolute_time(), done) }
            lock.unlock()
            if live {
                _ = done.wait(timeout: .now() + Self.postRollCap)
                lock.lock()
                self.postRoll = nil
                lock.unlock()
                postRollMs = Int(((CFAbsoluteTimeGetCurrent() - t0) * 1000).rounded())
            }
        }
        return releaseSession(dropTail: dropTail, postRollMs: postRollMs)
    }

    /// Full release. Process exit only — this is the one `engine.stop()` that
    /// is allowed to throw away `prepare()`.
    func dispose() {
        _ = releaseSession(dropTail: true)
        if let observer = configObserver {
            NotificationCenter.default.removeObserver(observer)
            configObserver = nil
        }
        if let engine {
            engine.stop()
        }
        self.engine = nil
        self.converter = nil
        self.outputFormat = nil
        self.hardwareFormat = nil
        self.ioRunning = false
        self.tapInstalled = false
        self.pinnedDevice = nil
        self.graphTarget = nil
        self.graphDevice = nil
    }

    /// End a live session without tearing the graph down.
    ///
    /// Removes the tap so session N cannot leak into N+1, `pause()`s so the
    /// orange indicator goes off and `prepare()` survives, resets the
    /// converter so codec state does not carry across holds. Logs one line
    /// per take: the start-of-take digital silence and the post-roll, as
    /// numbers only.
    @discardableResult
    private func releaseSession(dropTail: Bool, postRollMs: Int? = nil) -> PcmChunk? {
        lock.lock()
        let engine = self.engine
        let hadTap = self.tapInstalled
        let hadSession = self.onChunks != nil
        self.onChunks = nil
        converter?.reset()
        let tail: PcmChunk?
        if dropTail {
            chunker.reset()
            tail = nil
        } else {
            tail = chunker.flush()
        }
        let silence = startSilence.summary(sampleRate: outputFormat?.sampleRate ?? 16_000)
        lock.unlock()

        if hadSession {
            let roll = postRollMs.map { "\($0) ms" } ?? "none"
            logStderr("take ended: digital silence in the first second \(silence); post-roll \(roll)")
        }

        if let engine {
            if hadTap {
                removeTap(from: engine)
            }
            if ioRunning {
                _ = GDCatchException { engine.pause() }
                ioRunning = false
            }
        }
        return tail
    }

    /// - Returns: `true` when the existing prepared graph was reused.
    @discardableResult
    private func ensureGraph(sampleRate: Double) throws -> Bool {
        let target = currentTarget()
        if outputFormat?.sampleRate == sampleRate, graphStillMatches(target: target) {
            // Already prepared and paused. `start()` will resume IO.
            // Calling `prepare()` again is unnecessary and, on a graph that
            // has not yet created its nodes, aborts the process (NSException
            // `inputNode != nullptr || outputNode != nullptr`).
            return true
        }

        rebuildGraph()
        try finishRebuild(sampleRate: sampleRate, device: target)
        return false
    }

    /// The device to open: the system default, or the built-in microphone
    /// in its place — unless the governor has the pin suspended.
    private func currentTarget() -> AudioDeviceID? {
        let pinAllowed = governor.pinAllowed(now: ProcessInfo.processInfo.systemUptime)
        return InputDeviceInfo.captureTarget(preferBuiltInMic: preferBuiltInMic && pinAllowed)
    }

    /// The graph was built for `target`, that still means the same device,
    /// and the hardware still has the format its converter expects.
    private func graphStillMatches(target: AudioDeviceID?) -> Bool {
        guard let engine, converter != nil else { return false }
        return graphTarget == target
            && graphDevice == (target ?? InputDeviceInfo.defaultInputDevice())
            && hardwareFormatStillValid(engine)
    }

    private func rebuildGraph() {
        if let observer = configObserver {
            NotificationCenter.default.removeObserver(observer)
            configObserver = nil
        }
        if let engine {
            if tapInstalled {
                removeTap(from: engine)
            }
            if ioRunning || engine.isRunning {
                _ = GDCatchException { engine.stop() }
            }
        }
        self.engine = nil
        lock.lock()
        self.converter = nil
        lock.unlock()
        self.outputFormat = nil
        self.hardwareFormat = nil
        self.ioRunning = false
        self.pinnedDevice = nil
        self.graphTarget = nil
        self.graphDevice = nil
    }

    private func finishRebuild(sampleRate: Double, device: AudioDeviceID?) throws {
        // Non-interleaved: `int16ChannelData` is nil for an interleaved
        // format, and we would emit empty chunks while the tap still ran.
        // Mono is the same layout either way.
        guard
            let outputFormat = AVAudioFormat(
                commonFormat: .pcmFormatInt16,
                sampleRate: sampleRate,
                channels: 1,
                interleaved: false
            )
        else {
            throw OpenError(
                code: .audioDevice,
                message: "Could not build a 16 kHz mono PCM16 stream.",
                hint: "Try dictating again. If it keeps happening, rebuild the capture binary with `./native/build.sh`."
            )
        }

        let engine = AVAudioEngine()
        // Accessing `inputNode` is what creates it. `prepare()` before that
        // raises NSException `inputNode != nullptr || outputNode != nullptr`
        // and aborts the process — Swift `catch` does not see it. The 2026-09-11
        // crash reports were exactly this, at first Fn press.
        let input = engine.inputNode
        // Before `prepare()`: the device is part of what prepare allocates.
        // A failed pin is not a failed capture — fall back to the default,
        // which is what every hold did before the pin existed.
        var pinned: AudioDeviceID?
        if let device {
            do {
                try input.auAudioUnit.setDeviceID(device)
                pinned = device
            } catch {
                logStderr("could not pin the built-in microphone; using the default input: \(error)")
            }
        }
        try objcAudio("prepare") { engine.prepare() }
        let hardwareFormat = input.inputFormat(forBus: 0)
        if hardwareFormat.sampleRate <= 0 || hardwareFormat.channelCount == 0 {
            throw OpenError(
                code: .audioDevice,
                message: "No microphone is available.",
                hint: "Plug in or enable an input device and try again."
            )
        }

        guard let converter = AVAudioConverter(from: hardwareFormat, to: outputFormat) else {
            throw OpenError(
                code: .audioDevice,
                message: "Could not convert the microphone to 16 kHz mono PCM16.",
                hint: "The input device's format is not usable. Try a different microphone."
            )
        }

        self.outputFormat = outputFormat
        self.hardwareFormat = hardwareFormat
        lock.lock()
        self.converter = converter
        lock.unlock()
        self.engine = engine
        self.pinnedDevice = pinned
        self.graphTarget = device
        self.graphDevice = device ?? InputDeviceInfo.defaultInputDevice()
        if (pinned != nil) != loggedPinned {
            loggedPinned = pinned != nil
            logStderr(
                loggedPinned
                    ? "default input is a Bluetooth headset; capturing from the built-in microphone"
                    : "capturing from the system default input"
            )
        }
        governor.didRestart(now: ProcessInfo.processInfo.systemUptime)
        observe(engine)
    }

    private func hardwareFormatStillValid(_ engine: AVAudioEngine) -> Bool {
        guard let cached = hardwareFormat, let current = currentHardwareFormat(engine) else {
            return false
        }
        return current.sampleRate > 0
            && current.channelCount > 0
            && current.sampleRate == cached.sampleRate
            && current.channelCount == cached.channelCount
    }

    /// `nil` if reading it raised: a graph mid-change is not one to keep.
    private func currentHardwareFormat(_ engine: AVAudioEngine) -> AVAudioFormat? {
        var format: AVAudioFormat?
        _ = GDCatchException { format = engine.inputNode.inputFormat(forBus: 0) }
        return format
    }

    private func installTap(on engine: AVAudioEngine) throws {
        let input = engine.inputNode
        let format = input.inputFormat(forBus: 0)
        try objcAudio("installTap") {
            input.installTap(onBus: 0, bufferSize: Self.tapBufferFrames, format: format) {
                [weak self] buffer, when in
                self?.handleTap(buffer, at: when)
            }
        }
        tapInstalled = true
    }

    private func removeTap(from engine: AVAudioEngine) {
        guard tapInstalled else { return }
        // `removeTap` with no tap is an NSException, not an error. A device
        // change can invalidate the tap under us.
        _ = GDCatchException { engine.inputNode.removeTap(onBus: 0) }
        tapInstalled = false
    }

    /// AVAudioEngine raises `NSException` for illegal graph states. Those
    /// abort the process unless caught here; the user then sees "capture
    /// process stopped unexpectedly" instead of a recoverable device error.
    private func objcAudio(_ label: String, _ body: () -> Void) throws {
        if let exception = GDCatchException(body) {
            logStderr("\(label) raised \(exception.name.rawValue): \(exception.reason ?? "")")
            throw OpenError(
                code: .audioDevice,
                message: "Could not start the microphone.",
                hint: "Try dictating again. If it keeps happening, rebuild the capture binary with `./native/build.sh`."
            )
        }
    }

    private func observe(_ engine: AVAudioEngine) {
        if let observer = configObserver {
            NotificationCenter.default.removeObserver(observer)
        }
        configObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: engine,
            queue: OperationQueue.main
        ) { [weak self] _ in
            self?.handleConfigurationChange()
        }
    }

    /// The system has paused the engine (default input changed, AirPods, etc.).
    /// `GraphRebuildGovernor` decides what that is worth: nothing, a restart
    /// (IO again on the same graph, or a new graph if the device or format
    /// changed), or — when restarts loop — giving up. A live session is kept
    /// going so a mid-hold device switch does not sit in silence until the
    /// no-speech watchdog; when it cannot be, `onLiveFailure` tells the app,
    /// which ends the turn.
    private func handleConfigurationChange() {
        guard !handlingConfigChange, !lookAgainScheduled else { return }
        handlingConfigChange = true
        defer { handlingConfigChange = false }

        lock.lock()
        let live = onChunks != nil
        lock.unlock()

        let now = ProcessInfo.processInfo.systemUptime
        let target = InputDeviceInfo.captureTarget(
            preferBuiltInMic: preferBuiltInMic && governor.pinAllowed(now: now)
        )
        // A paused idle engine is fine as it is; a live one has to be running.
        let stopped = live && engine?.isRunning != true
        let matches = !stopped && graphStillMatches(target: target)
        switch governor.configurationChanged(now: now, graphMatches: { matches }) {
        case let .lookAgain(at):
            lookAgainScheduled = true
            DispatchQueue.main.asyncAfter(deadline: .now() + max(0, at - now)) { [weak self] in
                guard let self else { return }
                self.lookAgainScheduled = false
                self.handleConfigurationChange()
            }
        case .keep:
            break
        case .restart:
            logStderr(
                "restarting after a configuration change: \(describeGraph(stopped: stopped)) → \(describeTarget(target))"
            )
            restartAfterChange(live: live)
        case .restartUnpinned:
            logStderr(
                "capture restarted \(governor.burstLimit) times in \(Int(governor.burstWindow)) s; "
                    + "following the system default input for \(Int(governor.pinSuspension)) s"
            )
            restartAfterChange(live: live)
        case .giveUp:
            logStderr("capture keeps restarting; leaving it until the next take")
            if live {
                failLive()
            }
            // No graph, no observer: nothing left to post another change.
            // The next `start` builds a fresh one.
            rebuildGraph()
        }
    }

    /// Idle: re-prepare, which rebuilds only if the graph no longer fits.
    /// Live: the same, then tap and IO again, keeping the session's
    /// partial chunk.
    private func restartAfterChange(live: Bool) {
        let sampleRate = outputFormat?.sampleRate ?? 16_000
        guard live else {
            prepareIdle(sampleRate: sampleRate)
            return
        }
        if let engine {
            removeTap(from: engine)
        }
        ioRunning = false
        do {
            let reused = try openIO(sampleRate: sampleRate)
            if reused {
                // A new graph is counted in `finishRebuild`.
                governor.didRestart(now: ProcessInfo.processInfo.systemUptime)
            }
            logStderr("engine restarted after a configuration change")
        } catch {
            failLive()
        }
    }

    /// End the live session, keeping what it captured, and tell the app.
    private func failLive() {
        logStderr("engine could not restart after a configuration change")
        let tail = releaseSession(dropTail: false)
        onLiveFailure?(
            OpenError(
                code: .audioDevice,
                message: "The microphone stopped after the audio device changed.",
                hint: "Try dictating again."
            ),
            tail
        )
    }

    /// For the log: the device and format the graph was built for, and what
    /// the hardware reports now. No device names or IDs — see
    /// `InputDeviceInfo`.
    private func describeGraph(stopped: Bool) -> String {
        guard let engine else { return "no graph" }
        let now = currentHardwareFormat(engine)
        return "\(describeTarget(graphTarget)) \(describeFormat(hardwareFormat)) "
            + "(now \(describeFormat(now))\(stopped ? ", engine stopped" : ""))"
    }

    private func describeTarget(_ target: AudioDeviceID?) -> String {
        target == nil ? "default input" : "built-in microphone"
    }

    private func describeFormat(_ format: AVAudioFormat?) -> String {
        guard let format else { return "unknown format" }
        return "\(Int(format.sampleRate)) Hz \(format.channelCount) ch"
    }

    private func handleTap(_ buffer: AVAudioPCMBuffer, at when: AVAudioTime) {
        // Convert, chunk and deliver while holding the lock. `releaseSession`
        // takes the same lock, so a drain cannot be emitted until this tap
        // has written its chunks. The buffer is only valid inside the tap
        // callback.
        lock.lock()
        defer { lock.unlock() }
        guard onChunks != nil, let converter else { return }
        if let converted = convert(buffer, with: converter) {
            startSilence.push(converted)
            let chunks = chunker.push(converted)
            if !chunks.isEmpty {
                onChunks?(chunks)
            }
        }
        // `when` is the buffer's first sample. Host time is
        // `mach_absolute_time`, the clock `stop` stamped.
        if let postRoll, when.isHostTimeValid, buffer.format.sampleRate > 0 {
            let duration = Double(buffer.frameLength) / buffer.format.sampleRate
            if when.hostTime + AVAudioTime.hostTime(forSeconds: duration) >= postRoll.hostTime {
                self.postRoll = nil
                postRoll.done.signal()
            }
        }
    }

    private func convert(_ buffer: AVAudioPCMBuffer, with converter: AVAudioConverter) -> Data? {
        let outputFormat = converter.outputFormat
        let ratio = outputFormat.sampleRate / buffer.format.sampleRate
        let capacity = AVAudioFrameCount((Double(buffer.frameLength) * ratio).rounded(.up) + 32)
        guard
            let output = AVAudioPCMBuffer(pcmFormat: outputFormat, frameCapacity: max(capacity, 1))
        else {
            return nil
        }

        var consumed = false
        var error: NSError?
        let status = converter.convert(to: output, error: &error) { _, status in
            if consumed {
                status.pointee = .noDataNow
                return nil
            }
            consumed = true
            status.pointee = .haveData
            return buffer
        }
        if status == .error { return nil }
        return int16Bytes(output)
    }
}

private func int16Bytes(_ buffer: AVAudioPCMBuffer) -> Data {
    let frames = Int(buffer.frameLength)
    if frames == 0 { return Data() }
    let channels = Int(buffer.format.channelCount)
    let sampleCount = frames * max(channels, 1)
    guard let pointer = buffer.int16ChannelData?[0] else { return Data() }
    return Data(bytes: pointer, count: sampleCount * MemoryLayout<Int16>.size)
}
