/// What to do about an `AVAudioEngineConfigurationChange`, and when to stop
/// restarting.
///
/// ## Why this exists
///
/// The notification used to mean "throw the graph away": a new
/// `AVAudioEngine`, the built-in microphone pinned again, `prepare()`. With a
/// Bluetooth headset as the default input, each new pinned engine was
/// followed ~150–250 ms later by another configuration change, so 0.6.0
/// rebuilt the graph about five times a second for minutes at a time, and
/// every hold inside that loop recorded nothing
/// (`docs/analysis-2026-11-27/04-bugs.md` B1).
///
/// Three rules break the loop:
///
/// 1. **Restart only when something changed**: the device capture should
///    open, the input node's hardware format, or — during a take — the
///    engine stopped. The engine works that out and passes it in as
///    `graphMatches`; a notification that changes none of them keeps the
///    graph as it is.
/// 2. **Settle after our own work.** A notification within `settleWindow` of
///    a restart this process made is looked at again once the window has
///    passed, and the notifications in between collapse into that one look.
/// 3. **Circuit breaker.** At `burstLimit` restarts inside `burstWindow`, the
///    next one drops the pin for `pinSuspension` and follows the system
///    default. If restarts still come that fast without the pin, give up: an
///    idle engine stops rebuilding until the next take, and a live take fails
///    so the app ends the turn instead of recording into a dead microphone.
///
/// A restart is a new graph or IO started again on the existing one; both
/// can post a notification of their own, so both count.
///
/// Times are seconds on one monotonic clock; the engine passes system uptime.
public struct GraphRebuildGovernor: Sendable {
    public enum Action: Equatable, Sendable {
        /// Our own restart just happened. Look again at this time.
        case lookAgain(at: Double)
        /// Nothing changed: leave the graph alone.
        case keep
        case restart
        /// The breaker just tripped: restart following the system default.
        case restartUnpinned
        /// Restarts are looping even without the pin. Stop.
        case giveUp
    }

    public let settleWindow: Double
    public let burstWindow: Double
    public let burstLimit: Int
    public let pinSuspension: Double

    private var recentRestarts: [Double] = []
    private var lastRestart: Double?
    private var pinSuspendedUntil: Double?

    public init(
        settleWindow: Double = 0.3,
        burstWindow: Double = 2,
        burstLimit: Int = 3,
        pinSuspension: Double = 60
    ) {
        self.settleWindow = settleWindow
        self.burstWindow = burstWindow
        self.burstLimit = burstLimit
        self.pinSuspension = pinSuspension
    }

    /// `false` while the breaker has the built-in-microphone pin suspended.
    public func pinAllowed(now: Double) -> Bool {
        guard let until = pinSuspendedUntil else { return true }
        return now >= until
    }

    /// For one configuration-change notification. `graphMatches` is only
    /// asked once the settle window has passed, and should compare against
    /// the target `pinAllowed(now:)` gives.
    public mutating func configurationChanged(now: Double, graphMatches: () -> Bool) -> Action {
        if let last = lastRestart, now < last + settleWindow {
            return .lookAgain(at: last + settleWindow)
        }
        if graphMatches() { return .keep }

        recentRestarts.removeAll { $0 <= now - burstWindow }
        guard recentRestarts.count >= burstLimit else { return .restart }
        if pinAllowed(now: now) {
            pinSuspendedUntil = now + pinSuspension
            return .restartUnpinned
        }
        return .giveUp
    }

    /// Every graph this process builds, whatever asked for it, and every IO
    /// restart on an existing one.
    public mutating func didRestart(now: Double) {
        recentRestarts.append(now)
        lastRestart = now
    }
}
