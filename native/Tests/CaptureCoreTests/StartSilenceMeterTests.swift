import Foundation
import Testing

@testable import CaptureCore

@Suite("Start-of-take silence")
struct StartSilenceMeterTests {
    private func pcm(_ samples: [Int16]) -> Data {
        var data = Data()
        for sample in samples {
            let bits = UInt16(bitPattern: sample)
            data.append(UInt8(bits & 0xFF))
            data.append(UInt8(bits >> 8))
        }
        return data
    }

    @Test("finds the zero run after the first audio, across pushes")
    func runAfterAudio() {
        var meter = StartSilenceMeter(windowSamples: 16_000)
        // 64 ms of low audio, then 112 ms of exact zeros split over two
        // pushes, then audio again.
        meter.push(pcm(Array(repeating: 3, count: 1024)))
        meter.push(pcm(Array(repeating: 0, count: 1000)))
        meter.push(pcm(Array(repeating: 0, count: 792) + Array(repeating: -4, count: 100)))
        #expect(meter.longestStart == 1024)
        #expect(meter.longestLength == 1792)
        #expect(meter.summary(sampleRate: 16_000) == "112 ms at +64 ms")
    }

    @Test("a run from the very first sample is a leading run")
    func leadingRun() {
        var meter = StartSilenceMeter(windowSamples: 16_000)
        meter.push(pcm(Array(repeating: 0, count: 160) + [5]))
        #expect(meter.summary(sampleRate: 16_000) == "10 ms at +0 ms")
    }

    @Test("zero crossings in quiet audio are not a gap")
    func shortRunsAreNone() {
        var meter = StartSilenceMeter(windowSamples: 16_000)
        meter.push(pcm([3, 0, 0, -2, 0, 4]))
        #expect(meter.summary(sampleRate: 16_000) == "none")
    }

    @Test("ignores everything after the window")
    func windowBound() {
        var meter = StartSilenceMeter(windowSamples: 100)
        meter.push(pcm(Array(repeating: 7, count: 100)))
        meter.push(pcm(Array(repeating: 0, count: 1000)))
        #expect(meter.longestLength == 0)
    }
}
