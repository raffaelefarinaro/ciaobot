import AVFoundation

/// Mono 24 kHz decoder output. Keep original buffers until we know whether
/// their quiet samples are a pause or the end of the decoder prompt.
struct SilenceTrimmer {
    private static let window = 240       // 10 ms
    private static let tail = 2_880       // 120 ms
    private static let maxTrim = 24_000   // 1 s
    private static let meanSquare = 1e-6  // -60 dBFS

    private var pending: [AVAudioPCMBuffer] = []
    private var pendingFrames = 0
    private var quietFrames = 0
    private var windowFrames = 0
    private var energy = 0.0

    private mutating func closeWindow() {
        quietFrames = energy < Self.meanSquare * Double(windowFrames) ? quietFrames + windowFrames : 0
        windowFrames = 0
        energy = 0
    }

    mutating func append(_ buffer: AVAudioPCMBuffer) -> [AVAudioPCMBuffer] {
        let count = Int(buffer.frameLength)
        for sample in UnsafeBufferPointer(start: buffer.floatChannelData![0], count: count) {
            energy += Double(sample) * Double(sample)
            windowFrames += 1
            if windowFrames == Self.window { closeWindow() }
        }
        pending.append(buffer)
        pendingFrames += count

        // Even if the unfinished window is quiet, anything before this
        // suffix is safe to schedule. Never split a buffer mid-stream.
        let hold = min(Self.maxTrim, max(0, quietFrames + windowFrames - Self.tail))
        var ready: [AVAudioPCMBuffer] = []
        while let first = pending.first, pendingFrames - Int(first.frameLength) >= hold {
            pendingFrames -= Int(first.frameLength)
            ready.append(pending.removeFirst())
        }
        return ready
    }

    mutating func finish() -> [AVAudioPCMBuffer] {
        if windowFrames > 0 { closeWindow() }
        var trim = min(Self.maxTrim, max(0, quietFrames - Self.tail))
        while trim > 0, let last = pending.last {
            let count = Int(last.frameLength)
            if trim < count {
                last.frameLength -= AVAudioFrameCount(trim)
                break
            }
            pending.removeLast()
            trim -= count
        }
        defer { self = Self() }
        return pending
    }
}
