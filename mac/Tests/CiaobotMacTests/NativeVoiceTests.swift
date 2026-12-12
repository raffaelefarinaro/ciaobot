import Speech
import WebKit
import XCTest
@testable import CiaobotMac

@MainActor
final class NativeVoiceTests: XCTestCase {
    func testInterruptionRevokesFollowUpButPreservesOnlyAFreshGesture() {
        let now = Date()
        var gate = VoiceActivation()
        for op in ["stop", "cancel"] {
            gate.completed("final", text: "hello", now: now)
            gate.record(now: now)
            gate.interrupt(op)
            XCTAssertTrue(gate.consume(now: now), op)
            XCTAssertFalse(gate.consume(now: now), op)

            gate.completed("final", text: "hello", now: now)
            gate.record(now: now)
            gate.interrupt(op)
            gate.completed("end", now: now)
            XCTAssertFalse(gate.consume(now: now.addingTimeInterval(2)), op)
        }
        gate.record(now: now)
        gate.completed("final", text: "hello", now: now)
        gate.clear()
        XCTAssertFalse(gate.consume(now: now))
    }

    func testFollowUpRequiresVoiceTurnAndSurvivesLongPlaybackOnlyOnce() {
        let start = Date()
        let end = start.addingTimeInterval(600)
        var gate = VoiceActivation()
        gate.completed("end", now: start)
        XCTAssertFalse(gate.consume(now: start), "Read-aloud alone cannot enable recording")
        gate.record(now: start)
        XCTAssertTrue(gate.consume(now: start))
        gate.completed("final", text: "open this chat", now: start)
        gate.completed("end", now: end)
        XCTAssertTrue(gate.consume(now: end))
        XCTAssertFalse(gate.consume(now: end))
        gate.completed("final", text: "another turn", now: end)
        gate.clear()
        gate.completed("end", now: end)
        XCTAssertFalse(gate.consume(now: end), "End must revoke pending follow-up")
        gate.completed("final", text: "open chat", now: start)
        XCTAssertTrue(gate.consume(now: start.addingTimeInterval(5)), "A silent reply can also resume")
        gate.completed("final", text: "long reply", now: start)
        gate.completed("end", now: end)
        gate.completed("end", now: end.addingTimeInterval(20))
        XCTAssertTrue(gate.consume(now: end.addingTimeInterval(22)), "Resume after the last speech chunk")
    }

    private final class Recording: VoiceRecording {
        var finishes = 0
        var cancelled = false
        func finish() { finishes += 1 }
        func cancel() { cancelled = true }
    }

    func testNoCloudRecognitionRequest() {
        let request = AppleRecording.makeRequest()
        XCTAssertTrue(request.requiresOnDeviceRecognition)
        XCTAssertTrue(request.shouldReportPartialResults)
    }

    func testFinishKeepsFinalAndDropsStaleCallbacksEvenForReusedID() {
        var events = [[String: String]]()
        var callbacks = [NativeVoice.RecognitionCallback]()
        var recordings = [Recording]()
        let voice = NativeVoice(emit: { events.append($0) }, listen: { _, callback in
            callbacks.append(callback)
            let recording = Recording()
            recordings.append(recording)
            return recording
        })
        func send(_ op: String, id: String = "a") {
            voice.receive(["op": op, "id": id, "language": "en-US"], activated: true)
        }
        send("listen")
        send("cancel", id: "other")
        XCTAssertFalse(recordings[0].cancelled)
        send("cancel")
        XCTAssertTrue(recordings[0].cancelled)
        send("listen")
        callbacks[0](.final("stale"))
        callbacks[1](.partial("one"))
        send("finish")
        send("finish")
        XCTAssertEqual(recordings[1].finishes, 1)
        callbacks[1](.final("one two"))
        callbacks[1](.error("late"))
        XCTAssertEqual(events, [
            ["id": "a", "type": "partial", "text": "one"],
            ["id": "a", "type": "final", "text": "one two"]
        ])
        XCTAssertTrue(recordings[1].cancelled)
    }

    func testRefusalsNeverStartCaptureAndResetSilencesPendingPermission() {
        let recording = Recording()
        var callback: NativeVoice.RecognitionCallback?
        var events = [[String: String]]()
        let voice = NativeVoice(emit: { events.append($0) }, listen: { _, result in
            callback = result
            return recording
        })
        let listen = ["op": "listen", "id": "a", "language": "auto"]
        voice.receive(listen, activated: false)
        voice.receive(["op": "listen", "id": "", "language": "auto"], activated: true)
        voice.receive(["op": "listen", "id": "a", "language": "auto", "cloud": true], activated: true)
        XCTAssertNil(callback)
        XCTAssertEqual(events.first?["type"], "error")
        voice.receive(listen, activated: true)
        voice.reset()
        XCTAssertTrue(recording.cancelled)
        let count = events.count
        callback?(.partial("late"))
        XCTAssertEqual(events.count, count)
    }
}
