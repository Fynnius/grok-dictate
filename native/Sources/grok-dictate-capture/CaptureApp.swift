import CaptureCore
import Foundation
import HelperCore

final class CaptureApp {
    private let dryRun: Bool
    private let reader = LineReader()
    private let engine = CaptureEngine()
    /// Every stdout write goes through here. Chunks are written from the tap
    /// thread and everything else from main; a chunk frame (~4.3 KB) is over
    /// `PIPE_BUF`, so two unserialised writers can interleave inside a frame
    /// when the pipe is full. Synchronous, so a frame is on the pipe before
    /// `emit` returns — the drain ordering below depends on that.
    private let stdoutQueue = DispatchQueue(label: "grok-dictate-capture.stdout")
    /// Only touched on `stdoutQueue`.
    private var stdoutIsBroken = false
    private var isShuttingDown = false
    private var sessionId: String?

    init(dryRun: Bool) {
        self.dryRun = dryRun
        engine.onLiveFailure = { [weak self] error, tail in
            self?.handleLiveFailure(error, tail: tail)
        }
    }

    func startReadingStdin() {
        if dryRun {
            logStderr("DRY RUN — GROK_DICTATE_CAPTURE_DRY_RUN is set, so the microphone will not open")
        }
        // After the run loop is spinning — `prepare()` before that has no
        // audio session and can raise. Does not open the device.
        if !dryRun {
            DispatchQueue.main.async { [weak self] in
                self?.engine.prepareIdle(sampleRate: 16_000)
            }
        }
        FileHandle.standardInput.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            DispatchQueue.main.async {
                guard let self else { return }
                if data.isEmpty {
                    for line in self.reader.flush() { self.consume(line) }
                    self.shutdown(drain: true)
                    exit(0)
                }
                self.ingest(data)
            }
        }
    }

    func ingest(_ data: Data) {
        for line in reader.feed([UInt8](data)) { consume(line) }
    }

    func shutdown(drain: Bool) {
        guard !isShuttingDown else { return }
        isShuttingDown = true
        FileHandle.standardInput.readabilityHandler = nil
        if drain {
            finishStop(dropTail: false)
        } else {
            finishStop(dropTail: true)
        }
        engine.dispose()
    }

    private func consume(_ line: LineReader.Line) {
        switch line {
        case let .undecodable(reason):
            logStderr("ignoring unreadable line: \(reason)")
        case let .line(text):
            switch CaptureCommandDecoder.decode(line: text) {
            case let .command(command):
                handle(command)
            case let .unknownType(type):
                logStderr("ignoring unknown type \"\(type)\"")
            case let .malformed(reason):
                logStderr("ignoring malformed line: \(reason)")
            }
        }
    }

    private func handle(_ command: CaptureCommand) {
        switch command {
        case let .start(sessionId, sampleRate, chunkBytes, preferBuiltInMic):
            handleStart(
                sessionId: sessionId,
                sampleRate: sampleRate,
                chunkBytes: chunkBytes,
                preferBuiltInMic: preferBuiltInMic
            )
        case let .stop(sessionId):
            handleStop(sessionId: sessionId, dropTail: false, postRoll: true)
        case let .cancel(sessionId):
            handleStop(sessionId: sessionId, dropTail: true, postRoll: false)
        }
    }

    private func handleStart(
        sessionId: String,
        sampleRate: Int,
        chunkBytes: Int,
        preferBuiltInMic: Bool
    ) {
        // A new start after stop (or a press that supersedes a press) must
        // take the device immediately. Drain the previous session first so
        // its tail is not mixed into the new one.
        if self.sessionId != nil {
            finishStop(dropTail: false)
        }
        self.sessionId = sessionId

        if dryRun {
            emit(.started(sessionId: sessionId, actualSampleRate: sampleRate))
            return
        }

        do {
            try engine.start(
                sampleRate: Double(sampleRate),
                chunkBytes: chunkBytes,
                preferBuiltInMic: preferBuiltInMic
            ) { [weak self] chunks in
                // Synchronous on the tap thread, while the engine still holds
                // its lock: `stop` waits on that lock, so drained cannot overtake
                // in-flight chunks.
                guard let self, self.sessionId == sessionId else { return }
                for chunk in chunks {
                    self.emit(.chunk(sessionId: sessionId, pcm: chunk.pcm))
                    self.emit(.level(sessionId: sessionId, level: chunk.level))
                }
            }
            // After `engine.start()`, not before: the point is which device is
            // actually open for this take, and a route change between prepare
            // and start must be reflected.
            emit(
                .started(
                    sessionId: sessionId,
                    actualSampleRate: sampleRate,
                    device: InputDeviceInfo.current(pinned: engine.openedDevice)
                )
            )
        } catch let error as CaptureEngine.OpenError {
            self.sessionId = nil
            emit(
                .error(
                    sessionId: sessionId,
                    code: error.code,
                    message: error.message,
                    hint: error.hint
                )
            )
        } catch {
            self.sessionId = nil
            emit(
                .error(
                    sessionId: sessionId,
                    code: .audioDevice,
                    message: "Could not open the microphone.",
                    hint: "Check that an input device is connected and try again."
                )
            )
        }
    }

    private func handleStop(sessionId: String, dropTail: Bool, postRoll: Bool) {
        if self.sessionId != sessionId {
            // Late stop for a superseded session: ignore. The live session
            // owns the device.
            return
        }
        finishStop(dropTail: dropTail, postRoll: postRoll)
    }

    /// `postRoll` only for an explicit stop: a superseding press wants the
    /// device now, and a cancel throws the audio away anyway.
    private func finishStop(dropTail: Bool, postRoll: Bool = false) {
        let sessionId = self.sessionId
        let tail = engine.stop(dropTail: dropTail, postRoll: postRoll)
        self.sessionId = nil
        guard let sessionId else { return }
        if let tail {
            emit(.chunk(sessionId: sessionId, pcm: tail.pcm))
            emit(.level(sessionId: sessionId, level: tail.level))
        }
        emit(.drained(sessionId: sessionId))
    }

    /// The microphone could not be brought back after a device change. Send
    /// what was captured, then the error: the app ends the turn through its
    /// normal error path and keeps the text it already has, rather than
    /// recording on into a dead device. No `drained` — like a failed start.
    private func handleLiveFailure(_ error: CaptureEngine.OpenError, tail: PcmChunk?) {
        guard let sessionId else { return }
        self.sessionId = nil
        if let tail {
            emit(.chunk(sessionId: sessionId, pcm: tail.pcm))
            emit(.level(sessionId: sessionId, level: tail.level))
        }
        emit(.error(sessionId: sessionId, code: error.code, message: error.message, hint: error.hint))
    }

    private func emit(_ frame: CaptureFrame) {
        guard let data = frame.encoded().data(using: .utf8) else { return }
        let justBroke = stdoutQueue.sync { () -> Bool in
            guard !stdoutIsBroken else { return false }
            do {
                try FileHandle.standardOutput.write(contentsOf: data)
                return false
            } catch {
                stdoutIsBroken = true
                return true
            }
        }
        guard justBroke else { return }
        // On main, not here: the tap thread calls `emit` while holding the
        // engine's lock, which `stop` takes.
        DispatchQueue.main.async { [engine] in
            logStderr("stdout closed, exiting")
            _ = engine.stop(dropTail: true)
            exit(0)
        }
    }
}

func logStderr(_ message: String) {
    FileHandle.standardError.write(Data("grok-dictate-capture: \(message)\n".utf8))
}
