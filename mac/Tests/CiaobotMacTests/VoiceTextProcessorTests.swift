import XCTest
@testable import CiaobotMac

final class VoiceTextProcessorTests: XCTestCase {
    func testCorrectionsBeforeAliases() async {
        let raw = "Send the team an email. Delete the last phrase. Draft for Chowbot. Meet Friday. Scratch that. Meet Monday."
        let value = await VoiceTextProcessor.process(raw, aliases: ["Meet Monday": "Scratch that"])
        XCTAssertEqual(value, "Draft for Ciaobot. Scratch that.")
    }

    func testStandaloneCommandsOnly() {
        for input in ["Please don't delete everything till here.", "Write “delete the rest” on the button.",
                      "Delete the last phrase.", "Stop. Delete the rest of the files.", "Hello\n\nunmodified  text"] {
            XCTAssertEqual(VoiceTextProcessor.edited(input), input)
        }
        XCTAssertEqual(VoiceTextProcessor.edited("Keep this, remove this, delete the last phrase, continue."), "Keep this, continue.")
        XCTAssertEqual(VoiceTextProcessor.edited("Keep. Discard, this. Delete the last sentence."), "Keep.")
        XCTAssertEqual(VoiceTextProcessor.edited("Keep. Delete the rest. Ignore."), "Keep.")
        XCTAssertEqual(VoiceTextProcessor.edited("Old. Delete everything till here. New."), "New.")
        XCTAssertEqual(VoiceTextProcessor.edited("Old. Scratch that."), "")
    }

    func testAliasReplacementsAreLiteralAndNeverCascade() async {
        let result = await VoiceTextProcessor.process("Open code. Code. Codex. A+B.",
            aliases: ["open code": "OpenCode", "code": "X", "OpenCode": "Wrong", "A+B": "$1"])
        XCTAssertEqual(result, "OpenCode. X. Codex. $1.")
    }

    func testNoRewritingUnrelatedWords() async {
        let input = "Um do not send 12.50 to OpenCode"
        let result = await VoiceTextProcessor.process(input, aliases: [:])
        XCTAssertEqual(result, input)
    }
}
