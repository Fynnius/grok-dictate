import Testing

@testable import CaptureCore

/// Drives the governor the way `CaptureEngine` does, against a fake engine
/// that posts a configuration change `notificationDelay` after every restart
/// (new graph or IO restarted): the shape of the 0.6.0 Bluetooth loop.
/// `graphMatches` returning `false` every time stands for a format that flaps,
/// or a live engine that stops itself after every restart.
private struct FakeEngineLoop {
    var governor = GraphRebuildGovernor()
    var notificationDelay = 0.2
    /// What the engine would find when it compares the graph to the system.
    var graphMatches: (Double) -> Bool = { _ in true }

    private(set) var rebuilds: [Double] = []
    private(set) var unpinnedRebuilds = 0
    private(set) var looks = 0
    private(set) var gaveUp = false
    private var notifications: [Double] = []
    private var scheduledLook: Double?

    mutating func build(at now: Double) {
        rebuilds.append(now)
        governor.didRestart(now: now)
        notifications.append(now + notificationDelay)
    }

    mutating func post(at time: Double) {
        notifications.append(time)
    }

    mutating func run(until end: Double) {
        while let next = nextEvent(), next.time <= end {
            if next.isLook {
                scheduledLook = nil
            } else {
                notifications.removeFirst()
                // A look is already scheduled: this notification is part of
                // the same burst.
                if scheduledLook != nil { continue }
            }
            evaluate(at: next.time)
        }
    }

    private mutating func evaluate(at now: Double) {
        looks += 1
        let matches = graphMatches(now)
        switch governor.configurationChanged(now: now, graphMatches: { matches }) {
        case let .lookAgain(at):
            scheduledLook = at
        case .keep:
            break
        case .restart:
            build(at: now)
        case .restartUnpinned:
            unpinnedRebuilds += 1
            build(at: now)
        case .giveUp:
            // The idle engine drops its graph, and with it the observer.
            gaveUp = true
            notifications.removeAll()
        }
    }

    private mutating func nextEvent() -> (time: Double, isLook: Bool)? {
        notifications.sort()
        switch (notifications.first, scheduledLook) {
        case let (n?, l?): return n < l ? (n, false) : (l, true)
        case let (n?, nil): return (n, false)
        case let (nil, l?): return (l, true)
        case (nil, nil): return nil
        }
    }
}

@Suite("Graph rebuild governor")
struct RebuildGovernorTests {
    @Test("a notification after every rebuild does not loop when nothing changed")
    func selfInflictedNotificationKeepsGraph() {
        for delay in [0.15, 0.2, 0.25, 0.5] {
            var loop = FakeEngineLoop()
            loop.notificationDelay = delay
            loop.build(at: 0)
            loop.run(until: 600)
            #expect(loop.rebuilds == [0], "delay \(delay)")
            #expect(loop.gaveUp == false)
        }
    }

    @Test("a graph that never matches is bounded by the breaker")
    func neverMatchingGraphIsBounded() {
        var loop = FakeEngineLoop()
        loop.graphMatches = { _ in false }
        loop.build(at: 0)
        loop.run(until: 600)
        // The first graph, `burstLimit - 1` pinned rebuilds that fill the
        // window, one unpinned attempt, then nothing.
        #expect(loop.rebuilds.count == loop.governor.burstLimit + 1)
        #expect(loop.unpinnedRebuilds == 1)
        #expect(loop.gaveUp)
        #expect(loop.governor.pinAllowed(now: loop.rebuilds.last!) == false)
    }

    @Test("notifications inside the settle window collapse into one look")
    func settleCoalesces() {
        var loop = FakeEngineLoop()
        loop.notificationDelay = 0.05
        loop.build(at: 0)
        loop.post(at: 0.1)
        loop.post(at: 0.12)
        loop.run(until: 10)
        // One look that is told to wait, one at the end of the window.
        #expect(loop.looks == 2)
        #expect(loop.rebuilds == [0])
    }

    @Test("a real change is rebuilt once, after the settle window")
    func realChangeRebuilds() {
        var loop = FakeEngineLoop()
        loop.build(at: 0)
        loop.run(until: 5)
        // The default input really changes at t=10; after the rebuild the
        // graph matches again.
        loop.graphMatches = { now in now < 10 || now > 10.01 }
        loop.post(at: 10)
        loop.run(until: 600)
        #expect(loop.rebuilds == [0, 10])
        #expect(loop.unpinnedRebuilds == 0)
    }

    @Test("device changes seconds apart never trip the breaker")
    func spacedChangesDoNotTrip() {
        var governor = GraphRebuildGovernor()
        for step in 0..<20 {
            let now = Double(step) * 2.5
            #expect(governor.configurationChanged(now: now, graphMatches: { false }) == .restart)
            governor.didRestart(now: now)
        }
    }

    @Test("the pin comes back once the suspension has passed")
    func pinSuspensionExpires() {
        var governor = GraphRebuildGovernor()
        for now in [0.0, 0.4, 0.8] {
            governor.didRestart(now: now)
        }
        #expect(governor.configurationChanged(now: 1.2, graphMatches: { false }) == .restartUnpinned)
        #expect(governor.pinAllowed(now: 1.2) == false)
        #expect(governor.pinAllowed(now: 1.2 + governor.pinSuspension) == true)
    }

    @Test("the settle window runs from the latest restart")
    func settleFromLatestRestart() {
        var governor = GraphRebuildGovernor()
        governor.didRestart(now: 0)
        governor.didRestart(now: 0.2)
        #expect(governor.configurationChanged(now: 0.3, graphMatches: { false }) == .lookAgain(at: 0.5))
        #expect(governor.configurationChanged(now: 0.5, graphMatches: { true }) == .keep)
    }
}
