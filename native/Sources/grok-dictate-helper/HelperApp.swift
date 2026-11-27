/// The helper in protocol mode: NDJSON on stdin/stdout, an event tap, and the
/// insertion ladder. Everything is wired here and nowhere else.
///
/// Threading, stated once because the rest of the code depends on it: this
/// process is single-threaded apart from one serial queue. The main thread runs
/// a `CFRunLoop` that owns the event tap, both timers and every stdout write.
/// Insertion is the sole exception — it is pushed to a background serial queue
/// by `BackgroundInsertion`, because a tier that waits (the paste tier waits for
/// a read receipt; injection used to pace itself between chunks) would stall the
/// tap callback on the main thread long enough for macOS to disable the tap.
/// Results hop back to main before being emitted, so frame order is preserved
/// (contract §1). The tiers' own `log` lines are emitted from the insertion
/// queue, so `emit` serialises every stdout write on one queue of its own.
///
/// The paste tier hops back the *other* way for two short moments — promised
/// pasteboard data is serviced by AppKit on the main run loop, so publishing and
/// releasing have to happen there. `PasteInserter` documents that split; it is
/// the one place in this process where the insertion queue calls back into main.

import Foundation
import HelperCore

let helperVersion = "0.1.0"

final class HelperApp {
    private let settings: Settings
    private let recognizer = HotkeyRecognizer()
    private let reader = LineReader()

    private var tap: EventTapController?
    /// The last install error reported, so a retry that fails the same way
    /// stays quiet. Cleared by a successful install.
    private var lastTapInstallFailure: String?
    private let permissions = ChangeTracker<Permissions>()
    private var secureInput: SecureInputMonitor?
    private var workspace: WorkspaceMonitor?
    private var router: CommandRouter?
    private var insertion: BackgroundInsertion?
    private var outputMute: OutputMuting?
    private var pasteInserter: PasteInserter?
    /// Every stdout write, and `stdoutIsBroken`, belong to this queue. See `emit`.
    private let stdoutQueue = DispatchQueue(label: "com.grokdictate.helper.stdout")
    private var stdoutIsBroken = false
    private var isShuttingDown = false

    /// How long `shutdown` waits for an insert that is already running. The
    /// app sends `shutdown`, waits, then SIGTERM, then SIGKILL (contract §3),
    /// so this has to finish comfortably inside that first wait — otherwise the
    /// helper is killed mid-drain and gains nothing.
    private static let shutdownDrainBudget: TimeInterval = 0.8

    init(settings: Settings) {
        self.settings = settings
    }

    // MARK: - Lifecycle

    func start() {
        let workspace = WorkspaceMonitor { [weak self] app in
            // Unsolicited push: no `id` (contract §2).
            self?.emit(.frontmost(bundleId: app.bundleId, name: app.name, id: nil))
        }
        self.workspace = workspace

        let paste: PasteInserting
        let accessibility: AccessibilityInserting
        let unicode: UnicodeInserting
        if settings.dryRun {
            let dryRun = DryRunInserter()
            paste = dryRun
            accessibility = dryRun
            unicode = dryRun
        } else {
            let emitLog: (LogLevel, String) -> Void = { [weak self] level, message in
                self?.emit(.log(level: level, message: message))
            }
            // The AX tier logs for itself, at `warn`, when an application takes
            // a write and discards it (`AXWriteVerification`). The ladder's own
            // log reports every decline at `info`; that one is a diagnosis of
            // the other application and belongs a level up.
            let pasteInserter = PasteInserter(settings: settings, log: emitLog)
            // Held so `shutdown` can take the pasteboard back: the release
            // happens after the insertion has already been reported, and a quit
            // in that window would otherwise leave the transcript on the
            // clipboard for good.
            self.pasteInserter = pasteInserter
            paste = pasteInserter
            accessibility = AXInserter(verifyWrites: settings.verifyAXWrites, log: emitLog)
            unicode = UnicodeInserter(settings: settings, log: emitLog)
        }

        let ladder = InsertionLadder(
            paste: paste,
            accessibility: accessibility,
            unicode: unicode,
            frontmost: workspace,
            log: { [weak self] level, message in
                self?.emit(.log(level: level, message: message))
            }
        )

        let insertion = BackgroundInsertion(ladder: ladder)
        self.insertion = insertion

        let muteLog: (LogLevel, String) -> Void = { [weak self] level, message in
            self?.emit(.log(level: level, message: message))
        }
        let outputMute: OutputMuting =
            settings.dryRun ? DryRunOutputMute(log: muteLog) : SystemOutputMute(log: muteLog)
        self.outputMute = outputMute

        router = CommandRouter(
            insertion: insertion,
            pasteboard: SystemPasteboard(),
            frontmost: workspace,
            outputMute: outputMute,
            emit: { [weak self] frame in self?.emit(frame) },
            onHotkeysChanged: { [weak self] configuration in
                self?.recognizer.setConfiguration(configuration)
            }
        )

        // First frame, before anything that might warn (contract §2).
        emit(.ready(version: helperVersion, caps: [.paste, .ax, .unicode]))

        // A previous process may have died muted — leaving the user muted is the
        // worst bug in this pass. Straight after `ready` rather than before it,
        // because a restore logs and nothing may precede `ready`; stdin is not
        // read until the end of `start()`, so no command can arrive first.
        outputMute.unmute()

        if settings.dryRun {
            emit(
                .log(
                    level: .warn,
                    message:
                        "DRY RUN — GROK_DICTATE_HELPER_DRY_RUN is set, so no text will be inserted anywhere"
                )
            )
        }

        if !settings.verifyAXWrites {
            // Said out loud because the symptom of running this way is text
            // that never appears while the pill turns green, and a machine
            // where somebody set this variable months ago and forgot is the
            // hardest version of that to diagnose.
            emit(
                .log(
                    level: .warn,
                    message:
                        "GROK_DICTATE_AX_VERIFY is off — an AX write will be trusted on its return "
                        + "code alone, so an app that discards it silently loses the dictation"
                )
            )
        }

        reportPermissions()
        installTap()
        publishPermissionsIfChanged()

        let secureInput = SecureInputMonitor(
            onChange: { [weak self] enabled, holder in
                self?.emit(.secureInput(enabled: enabled, holder: holder))
                // Secure Input tears the tap down system-wide (§4.6), so the
                // hotkey's liveness changes with it.
                self?.publishPermissionsIfChanged()
                if enabled {
                    self?.emit(.log(level: .warn, message: Self.secureInputWarnMessage(holder: holder)))
                }
            },
            onPoll: { [weak self] secureInputActive in
                self?.recheckHotkeyWhileDead(secureInputActive: secureInputActive)
            }
        )
        secureInput.start(pollInterval: settings.secureInputPollInterval)
        self.secureInput = secureInput

        workspace.start(pollInterval: settings.secureInputPollInterval)
        startReadingStdin()
    }

    /// The existing Secure Input warn line, with the holder's name appended
    /// when `SecureInputMonitor` could resolve one. Naming it is the whole
    /// point of carrying a holder at all — a log line that says "something is
    /// blocking you" and a log line that says "1Password is blocking you" are
    /// the difference between a mystery and something to go and close.
    private static func secureInputWarnMessage(holder: SecureInputHolder?) -> String {
        let base = "Secure Input is active — macOS blocks every third-party event tap "
            + "while it is, so the hotkey is dead until the app holding it lets go"
        guard let name = holder?.name else { return base }
        return "\(base) (held by \(name))"
    }

    /// Reported independently of the tap, because it is independent
    /// information: Accessibility gates both the tap *and* the AX insertion
    /// tier, so its absence is worth saying even when the tap was deliberately
    /// skipped.
    private func reportPermissions() {
        if !isAccessibilityTrusted(prompt: settings.promptForAccessibility) {
            emit(
                .log(
                    level: .error,
                    message:
                        "Accessibility permission is missing. Fn will not be detected and text "
                        + "cannot be inserted with the AX tier. Grant it in System Settings → "
                        + "Privacy & Security → Accessibility."
                )
            )
        }
    }

    /// What the app needs to know to tell the truth about the hotkey.
    private struct Permissions: Equatable {
        let accessibility: Bool
        let hotkeyActive: Bool
    }

    /// Emit `permissions` when the answer changes, and **retry the tap when the
    /// grant arrives**.
    ///
    /// Both halves matter and the second is the one that saves a restart. On the
    /// first launch of a packaged build Accessibility is ungranted — a packaged
    /// `.app` is its own TCC identity (docs/phase-2-report.md §4, HT-1) — so the
    /// tap fails, and until Phase 5 the only way out was to grant the permission
    /// and then quit and reopen the app, with nothing on screen saying so.
    /// Polling here means granting it is enough.
    ///
    /// This rides the Secure Input timer rather than adding one: the two
    /// questions are asked at the same rate and answered by the same thread,
    /// and a second timer would be a second thing to get wrong. Until
    /// 2026-11-27 it only ran on a Secure Input *change*, so after a grant the
    /// hotkey stayed dead until a relaunch; `recheckHotkeyWhileDead` is the
    /// per-tick call that was missing.
    private func publishPermissionsIfChanged() {
        let trusted = isAccessibilityTrusted()

        // A tap that never installed, or that macOS has torn down, when the
        // permission is now in place: try again rather than wait for a restart.
        if trusted, settings.installTap, tap?.isEnabled != true {
            if tap != nil {
                emit(.log(level: .info, message: "retrying the event tap"))
                tap?.uninstall()
                tap = nil
            }
            installTap()
        }

        let current = Permissions(accessibility: trusted, hotkeyActive: tap?.isEnabled == true)
        guard let changed = permissions.observe(current) else { return }
        emit(
            .permissions(accessibility: changed.accessibility, hotkeyActive: changed.hotkeyActive)
        )
    }

    /// The 1 s tick, while the hotkey is not working.
    ///
    /// Runs while the tap is missing or disabled, and for one more tick after it
    /// comes back so the recovery is published too. A healthy hotkey costs one
    /// Mach-port query here and no Accessibility check. Skipped while Secure
    /// Input is on: the tap cannot work then, retrying it every second would
    /// only log, and `onChange` already calls `publishPermissionsIfChanged` on
    /// both edges.
    private func recheckHotkeyWhileDead(secureInputActive: Bool) {
        guard !secureInputActive else { return }
        guard tap?.isEnabled != true || permissions.current?.hotkeyActive != true else { return }
        publishPermissionsIfChanged()
    }

    private func installTap() {
        guard settings.installTap else {
            emit(
                .log(
                    level: .warn,
                    message:
                        "GROK_DICTATE_HELPER_NO_TAP is set — the event tap was not installed and "
                        + "no hotkey will be reported"
                )
            )
            return
        }

        let controller = EventTapController(
            recognizer: recognizer,
            log: { [weak self] level, message in
                self?.emit(.log(level: level, message: message))
            },
            onActions: { [weak self] actions, timestampMs in
                for action in actions {
                    self?.emit(.hotkey(action: action, timestampMs: timestampMs))
                }
            }
        )
        do {
            try controller.install(watchdogInterval: settings.tapWatchdogInterval)
            tap = controller
            lastTapInstallFailure = nil
            emit(.log(level: .info, message: "event tap installed"))
        } catch {
            // Deliberately not fatal. The app still needs a helper that can
            // insert text and answer `get_frontmost`; refusing to start would
            // take those down too, and would replace a specific, actionable
            // message with a process that vanishes.
            let detail = (error as? EventTapController.InstallError)?.description ?? "\(error)"
            // Once per distinct failure: the 1 s recheck retries the install,
            // and the same error every second would bury everything else.
            guard detail != lastTapInstallFailure else { return }
            lastTapInstallFailure = detail
            emit(.log(level: .error, message: "the hotkey is not active — \(detail)"))
        }
    }

    func shutdown() {
        // Before anything else: a paste that has been reported but not yet
        // released would otherwise leave the transcript on the clipboard.
        pasteInserter?.settleNow()
        outputMute?.unmute()
        tap?.uninstall()
        secureInput?.stop()
        workspace?.stop()
        FileHandle.standardInput.readabilityHandler = nil
    }

    // MARK: - stdin

    private func startReadingStdin() {
        FileHandle.standardInput.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                if data.isEmpty {
                    // The app closed the pipe. Leave by the same door as an
                    // explicit `shutdown`, so an insert that is still running
                    // gets its chance to report — an EOF arriving one line
                    // after an `insert` is the normal shape when the app quits.
                    for line in self.reader.flush() { self.consume(line) }
                    self.beginShutdown()
                    return
                }
                self.ingest(data)
            }
        }
    }

    func ingest(_ data: Data) {
        for line in reader.feed([UInt8](data)) { consume(line) }
    }

    private func consume(_ line: LineReader.Line) {
        switch line {
        case let .undecodable(reason):
            emit(.log(level: .warn, message: "ignoring unreadable line: \(reason)"))
        case let .line(text):
            guard let router else { return }
            for effect in router.handle(line: text) {
                switch effect {
                case .shutdown:
                    emit(.log(level: .info, message: "shutting down"))
                    beginShutdown()
                }
            }
        }
    }

    // MARK: - stdout

    /// The single writer. Contract §1: "The helper must not write anything to
    /// stdout that is not a frame."
    ///
    /// Called from main *and* from the insertion queue — the tiers log while
    /// they work — so every write goes through `stdoutQueue`. Without it two
    /// frames could interleave once the pipe is full and a write is split, and
    /// `stdoutIsBroken` was a flag two threads read and wrote. `sync`, so a
    /// frame is on the wire when `emit` returns, as before.
    func emit(_ frame: HelperFrame) {
        guard let data = frame.encoded().data(using: .utf8) else { return }
        let brokeNow: Bool = stdoutQueue.sync {
            guard !stdoutIsBroken else { return false }
            do {
                try FileHandle.standardOutput.write(contentsOf: data)
                return false
            } catch {
                // The app is gone or its pipe is closed. Stop writing — with
                // SIGPIPE ignored this would otherwise repeat on every frame.
                stdoutIsBroken = true
                return true
            }
        }
        guard brokeNow else { return }
        // Leave through the same door as an EOF on stdin, on main, where
        // everything `shutdown` touches lives.
        FileHandle.standardError.write(Data("grok-dictate-helper: stdout closed, exiting\n".utf8))
        DispatchQueue.main.async { [weak self] in self?.exitCleanly(code: 0) }
    }

    private func exitCleanly(code: Int32) -> Never {
        shutdown()
        exit(code)
    }

    /// Contract §3, `shutdown`: "Remove the event tap, flush stdout, exit 0."
    ///
    /// The tap and the timers go first, so no new work can arrive. Then a
    /// bounded wait for an insert that is already running — insertion happens
    /// on a background queue, and exiting immediately would drop its
    /// `insert_result`. Contract §4 is explicit that "requests are never
    /// silently dropped", and while the app *does* synthesise a failure for an
    /// in-flight insert when the helper dies, that turns a successful insertion
    /// into a reported failure and a spurious "not inserted" pill.
    private func beginShutdown() {
        guard !isShuttingDown else { return }
        isShuttingDown = true
        pasteInserter?.settleNow()
        tap?.uninstall()
        secureInput?.stop()
        workspace?.stop()
        FileHandle.standardInput.readabilityHandler = nil
        waitForInsertsToDrain(deadline: Date().addingTimeInterval(Self.shutdownDrainBudget))
    }

    private func waitForInsertsToDrain(deadline: Date) {
        let pending = insertion?.pendingCount ?? 0
        if pending == 0 { exitCleanly(code: 0) }
        if Date() >= deadline {
            emit(
                .log(
                    level: .warn,
                    message: "exiting with \(pending) insert(s) still running; they will be reported as failures"
                )
            )
            exitCleanly(code: 0)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.02) { [weak self] in
            self?.waitForInsertsToDrain(deadline: deadline)
        }
    }
}

/// Moves the insertion ladder off the main thread. See the note at the top of
/// this file. The queue is **serial** on purpose: two overlapping Unicode
/// injections would interleave their characters, producing text that is not
/// either transcript.
final class BackgroundInsertion: InsertionPerforming {
    private let ladder: InsertionLadder
    private let queue = DispatchQueue(label: "com.grokdictate.helper.insertion", qos: .userInitiated)

    /// Read and written only on the main thread — `perform` is called from the
    /// command router and the completion hops back — so no lock is needed.
    private(set) var pendingCount = 0

    init(ladder: InsertionLadder) {
        self.ladder = ladder
    }

    func perform(
        text: String,
        targetBundleId: String?,
        route: InsertRoutePreference,
        completion: @escaping (InsertionOutcome) -> Void
    ) {
        pendingCount += 1
        queue.async { [weak self, ladder] in
            let outcome = ladder.run(text: text, targetBundleId: targetBundleId, route: route)
            DispatchQueue.main.async { [weak self] in
                self?.pendingCount -= 1
                completion(outcome)
            }
        }
    }
}
