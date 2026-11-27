/// The longest run of exact digital zeros near the start of a take.
///
/// Every saved recording starts with 60–100 ms of low-level audio and then
/// 70–120 ms of samples that are exactly zero, so live audio begins ~200 ms
/// after Fn-down (`docs/analysis-2026-11-27/02-audio-truncation.md` F6). Where
/// the zeros come from is not known yet. This measures them per take so the
/// log can say, as numbers only, whether a change moved them.
///
/// Looks at the first `windowSamples` of PCM16 LE and ignores the rest.

import Foundation

public struct StartSilenceMeter: Sendable {
    public let windowSamples: Int
    private var seen = 0
    private var runStart = 0
    private var runLength = 0
    public private(set) var longestStart = 0
    public private(set) var longestLength = 0

    public init(windowSamples: Int) {
        self.windowSamples = windowSamples
    }

    public mutating func push(_ pcm: Data) {
        guard seen < windowSamples else { return }
        pcm.withUnsafeBytes { raw in
            let bytes = raw.bindMemory(to: UInt8.self)
            var offset = 0
            while offset + 1 < bytes.count, seen < windowSamples {
                if bytes[offset] == 0 && bytes[offset + 1] == 0 {
                    if runLength == 0 { runStart = seen }
                    runLength += 1
                    if runLength > longestLength {
                        longestLength = runLength
                        longestStart = runStart
                    }
                } else {
                    runLength = 0
                }
                seen += 1
                offset += 2
            }
        }
    }

    /// `"none"`, or the run's length and where it starts, in milliseconds.
    /// A run under 1 ms is a few zero crossings in quiet audio, not a gap.
    public func summary(sampleRate: Double) -> String {
        guard sampleRate > 0, Double(longestLength) >= sampleRate / 1000 else { return "none" }
        let ms = { (samples: Int) in Int((Double(samples) * 1000 / sampleRate).rounded()) }
        return "\(ms(longestLength)) ms at +\(ms(longestStart)) ms"
    }
}
