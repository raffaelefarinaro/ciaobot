import Foundation
import UniformTypeIdentifiers
import WebKit
import XCTest
@testable import CiaobotMac
@testable import CiaobotWidgetData

/// Records every request the share flow makes and answers from a script, so
/// the upload/prompt contract is checked without a server.
private final class FakeShareServer {
    var requests: [ShareHTTPRequest] = []
    var answers: [String: ShareHTTPResponse] = [:]

    func answer(_ method: String, _ path: String, _ status: Int, _ json: String) {
        answers["\(method) \(path)"] = ShareHTTPResponse(status: status, body: Data(json.utf8))
    }

    func answer(_ method: String, _ path: String, _ json: String) {
        answer(method, path, 200, json)
    }

    var transport: ShareDelivery.Transport {
        { [unowned self] request in
            requests.append(request)
            guard let answer = answers["\(request.method) \(request.path)"] else {
                return ShareHTTPResponse(status: 404, body: Data(#"{"error":"not scripted"}"#.utf8))
            }
            return answer
        }
    }

    func paths() -> [String] { requests.map { "\($0.method) \($0.path)" } }

    func json(_ method: String, _ path: String) throws -> [String: Any] {
        let request = try XCTUnwrap(requests.first { $0.method == method && $0.path == path })
        return try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(request.body)) as? [String: Any])
    }

    /// The part names of a multipart body, in order.
    func uploadedNames(_ path: String) throws -> [String] {
        let request = try XCTUnwrap(requests.first { $0.path == path })
        let text = String(decoding: try XCTUnwrap(request.body), as: UTF8.self)
        return text.components(separatedBy: "filename=\"").dropFirst().map { String($0.prefix { $0 != "\"" }) }
    }
}

private func png(_ name: String = "shot.png", bytes: Int = 16) -> ShareUpload {
    ShareUpload(filename: name, mimeType: "image/png", data: Data(repeating: 1, count: bytes))
}

private func pdf(_ name: String = "notes.pdf") -> ShareUpload {
    ShareUpload(filename: name, mimeType: "application/pdf", data: Data("%PDF".utf8))
}

final class ShareDeliveryTests: XCTestCase {
    private func server() -> FakeShareServer {
        let server = FakeShareServer()
        server.answer("POST", "/api/projects/p1/chats", #"{"chat_id":"c1"}"#)
        server.answer("POST", "/api/chats/c1/prompt", #"{"ok":true}"#)
        server.answer("DELETE", "/api/chats/c1", #"{"ok":true}"#)
        return server
    }

    func testShareTitleKeepsTheIOSRules() {
        XCTAssertEqual(ShareTitle.make(from: "  \n"), "From iPhone")
        XCTAssertEqual(ShareTitle.make(from: "", fallback: "Shared from Mac"), "Shared from Mac")
        XCTAssertEqual(ShareTitle.make(from: "Summarise this\nmore"), "Summarise this")
        XCTAssertEqual(ShareTitle.make(from: String(repeating: "a", count: 80)).count, 60)
    }

    func testImagesGoToTheImageStoreAndFilesBecomeDropReferences() async throws {
        let server = server()
        server.answer("POST", "/api/chats/c1/images", #"[{"ref":"img-1","mime_type":"image/png","filename":"shot.png"}]"#)
        server.answer("POST", "/api/chats/c1/attachments", #"{"file_refs":[{"ref":"r-1","name":"notes.pdf"}],"errors":[]}"#)

        let result = try await ShareDelivery(transport: server.transport).deliver(
            note: "Look at these", contents: [.file(png()), .link("https://example.com/a"), .file(pdf())],
            projectID: "p1", fallbackTitle: "Shared from Mac")

        XCTAssertEqual(result, .init(chatID: "c1", notices: []))
        XCTAssertEqual(server.paths(), ["POST /api/projects/p1/chats", "POST /api/chats/c1/images",
                                        "POST /api/chats/c1/attachments", "POST /api/chats/c1/prompt"])
        XCTAssertEqual(try server.uploadedNames("/api/chats/c1/images"), ["shot.png"])
        XCTAssertEqual(try server.uploadedNames("/api/chats/c1/attachments"), ["notes.pdf"])
        XCTAssertEqual(try server.json("POST", "/api/projects/p1/chats")["title"] as? String, "Look at these")
        let prompt = try server.json("POST", "/api/chats/c1/prompt")
        XCTAssertEqual(prompt["images"] as? [String], ["img-1"])
        XCTAssertEqual(prompt["prompt"] as? String,
                       "Look at these\n\nhttps://example.com/a\n\nAttached files:\n- notes.pdf: ciao-drop:r-1")
    }

    /// The bug the iOS extension had: a per-file `/images` error was dropped
    /// and the prompt went out without the picture. Here nothing is sent, the
    /// empty chat is removed and the file is named.
    func testAnImageTheServerRefusesStopsTheShareBeforeThePrompt() async throws {
        let server = server()
        server.answer("POST", "/api/chats/c1/images",
                      #"[{"ref":"img-1"},{"error":"unsupported image","filename":"broken.png"}]"#)

        do {
            _ = try await ShareDelivery(transport: server.transport).deliver(
                note: "", contents: [.file(png()), .file(png("broken.png"))], projectID: "p1", fallbackTitle: "Shared from Mac")
            XCTFail("a refused image must fail the share")
        } catch let error as ShareDeliveryError {
            XCTAssertEqual(error, .files([.init(name: "broken.png", reason: "unsupported image")]))
            XCTAssertTrue(error.localizedDescription.contains("Nothing was sent"), error.localizedDescription)
        }
        XCTAssertFalse(server.paths().contains("POST /api/chats/c1/prompt"))
        XCTAssertEqual(server.paths().last, "DELETE /api/chats/c1")
    }

    func testAnImageWithNoAnswerIsAFailureNotASilentDrop() async throws {
        let server = server()
        server.answer("POST", "/api/chats/c1/images", "[]")
        do {
            _ = try await ShareDelivery(transport: server.transport).deliver(
                note: "hi", contents: [.file(png())], projectID: "p1", fallbackTitle: "Shared from Mac")
            XCTFail("an unanswered image must fail the share")
        } catch ShareDeliveryError.files(let failures) {
            XCTAssertEqual(failures.map(\.name), ["shot.png"])
        }
        XCTAssertFalse(server.paths().contains("POST /api/chats/c1/prompt"))
    }

    func testARefusedAttachmentIsReported() async throws {
        let server = server()
        server.answer("POST", "/api/chats/c1/attachments",
                      #"{"file_refs":[],"errors":[{"filename":"notes.pdf","error":"upload is too large"}]}"#)
        do {
            _ = try await ShareDelivery(transport: server.transport).deliver(
                note: "hi", contents: [.file(pdf())], projectID: "p1", fallbackTitle: "Shared from Mac")
            XCTFail("a refused file must fail the share")
        } catch ShareDeliveryError.files(let failures) {
            XCTAssertEqual(failures, [.init(name: "notes.pdf", reason: "upload is too large")])
        }
        XCTAssertFalse(server.paths().contains("POST /api/chats/c1/prompt"))
    }

    func testAHEICKeptAsAFileIsSentWithItsNotice() async throws {
        let server = server()
        server.answer("POST", "/api/chats/c1/images",
                      #"[{"filename":"photo.heic","file_ref":{"ref":"r-9","name":"photo.heic"},"notice":"Kept as a file."}]"#)
        let heic = ShareUpload(filename: "photo.heic", mimeType: "image/heic", data: Data([1, 2]))
        let result = try await ShareDelivery(transport: server.transport).deliver(
            note: "", contents: [.file(heic)], projectID: "p1", fallbackTitle: "Shared from Mac")
        XCTAssertEqual(result.notices, ["photo.heic: Kept as a file."])
        let prompt = try server.json("POST", "/api/chats/c1/prompt")
        XCTAssertEqual(prompt["prompt"] as? String, "Attached files:\n- photo.heic: ciao-drop:r-9")
        XCTAssertEqual(prompt["images"] as? [String], [])
    }

    func testAnImageOnlyShareSaysSoAndIsTitledByItsFile() async throws {
        let server = server()
        server.answer("POST", "/api/chats/c1/images", #"[{"ref":"a"},{"ref":"b"}]"#)
        _ = try await ShareDelivery(transport: server.transport).deliver(
            note: "  ", contents: [.file(png("one.png")), .file(png("two.png"))], projectID: "p1", fallbackTitle: "Shared from Mac")
        let prompt = try server.json("POST", "/api/chats/c1/prompt")
        XCTAssertEqual(prompt["prompt"] as? String, "Here are some images.")
        XCTAssertEqual(prompt["images"] as? [String], ["a", "b"])
        XCTAssertEqual(try server.json("POST", "/api/projects/p1/chats")["title"] as? String, "one.png")
    }

    func testAnImageTooLargeForTheImageStoreGoesInAsAFile() async throws {
        let server = server()
        server.answer("POST", "/api/chats/c1/attachments", #"{"file_refs":[{"ref":"r-2","name":"big.png"}],"errors":[]}"#)
        let big = png("big.png", bytes: ShareLimits.maxImageBytes + 1)
        _ = try await ShareDelivery(transport: server.transport).deliver(
            note: "big", contents: [.file(big)], projectID: "p1", fallbackTitle: "Shared from Mac")
        XCTAssertFalse(server.paths().contains("POST /api/chats/c1/images"))
        XCTAssertEqual(try server.uploadedNames("/api/chats/c1/attachments"), ["big.png"])
    }

    func testARefusedPromptKeepsTheChatAndSaysSo() async throws {
        let server = server()
        server.answer("POST", "/api/chats/c1/prompt", 409, #"{"error":"chat is busy"}"#)
        do {
            _ = try await ShareDelivery(transport: server.transport).deliver(
                note: "hi", contents: [], projectID: "p1", fallbackTitle: "Shared from Mac")
            XCTFail("a refused prompt must fail")
        } catch let error as ShareDeliveryError {
            XCTAssertEqual(error, .promptRefused(chatID: "c1", reason: "chat is busy"))
        }
        XCTAssertFalse(server.paths().contains("DELETE /api/chats/c1"))
    }

    /// The image store takes only PNG, JPEG, GIF, WebP and HEIC; a TIFF or
    /// BMP still reaches the agent, as an attachment.
    func testPicturesTheImageStoreRefusesGoInAsFiles() async throws {
        let server = server()
        server.answer("POST", "/api/chats/c1/attachments", #"{"file_refs":[{"ref":"r-1","name":"scan.tiff"}],"errors":[]}"#)
        let tiff = ShareUpload(filename: "scan.tiff", mimeType: "image/tiff", data: Data([1]))
        _ = try await ShareDelivery(transport: server.transport).deliver(
            note: "scan", contents: [.file(tiff)], projectID: "p1", fallbackTitle: "Shared from Mac")
        XCTAssertFalse(server.paths().contains("POST /api/chats/c1/images"))
        XCTAssertEqual(try server.uploadedNames("/api/chats/c1/attachments"), ["scan.tiff"])
        XCTAssertTrue(ShareUpload(filename: "big.heic", mimeType: "image/heic",
                                  data: Data(count: ShareLimits.maxImageBytes + 1)).goesToImageStore,
                      "a HEIC is converted by the server, so its size limit is the file limit")
    }

    /// A prompt whose outcome is unknown keeps the chat and reports its id,
    /// so the sheet never retries it into a duplicate.
    func testAPromptLostInTransitReportsTheChat() async throws {
        let server = server()
        var transport = server.transport
        transport = { [transport] request in
            if request.path == "/api/chats/c1/prompt" { throw ShareDeliveryError.unreachable("The request timed out.") }
            return try await transport(request)
        }
        do {
            _ = try await ShareDelivery(transport: transport).deliver(note: "hi", contents: [], projectID: "p1", fallbackTitle: "x")
            XCTFail("a lost prompt must fail")
        } catch ShareDeliveryError.promptRefused(let chatID, _) {
            XCTAssertEqual(chatID, "c1")
        }
        XCTAssertFalse(server.paths().contains("DELETE /api/chats/c1"))
        XCTAssertFalse(ShareDeliveryError.unreachable(code: .serverCertificateUntrusted).localizedDescription.contains("."
            + "example"), "transport errors use fixed text, never a host name")
    }

    func testMultipartNamesCannotBreakTheirQuotes() {
        let body = String(decoding: ShareDelivery.multipartBody([ShareUpload(filename: "a\\\"b\r\n.png", mimeType: "image/png", data: Data())],
                                                                boundary: "B"), as: UTF8.self)
        XCTAssertTrue(body.contains(#"filename="a_'b.png""#), body)
    }

    func testSignedOutAndInvalidChatIDs() async throws {
        let server = FakeShareServer()
        server.answer("POST", "/api/projects/p1/chats", 401, "{}")
        do {
            _ = try await ShareDelivery(transport: server.transport).deliver(note: "hi", contents: [], projectID: "p1", fallbackTitle: "x")
            XCTFail("401 must be signed out")
        } catch let error as ShareDeliveryError { XCTAssertEqual(error, .signedOut) }
        server.answer("POST", "/api/projects/p1/chats", #"{"chat_id":"../x"}"#)
        do {
            _ = try await ShareDelivery(transport: server.transport).deliver(note: "hi", contents: [], projectID: "p1", fallbackTitle: "x")
            XCTFail("a chat id that is not a path segment must be refused")
        } catch let error as ShareDeliveryError { XCTAssertEqual(error, .invalidResponse) }
    }

    func testProjectsHideSystemProjectsAndDefaultToGeneral() async throws {
        let server = FakeShareServer()
        server.answer("GET", "/api/projects", """
            [{"project_id":"m","name":"Memory","workspace":"Home","is_system":true},
             {"project_id":"x","name":"Launch","workspace":"Home"},
             {"project_id":"g","name":"General","workspace":"Home","is_auto":true}]
            """)
        let listed = try await ShareDelivery(transport: server.transport).projects()
        XCTAssertEqual(listed.projects.map(\.id), ["x", "g"])
        XCTAssertEqual(listed.defaultID, "g")
    }

    func testProjectIDsAreEscapedIntoOnePathSegment() async throws {
        let server = FakeShareServer()
        _ = try? await ShareDelivery(transport: server.transport).deliver(
            note: "hi", contents: [], projectID: "a/../b?c", fallbackTitle: "x")
        XCTAssertEqual(server.requests.first?.path, "/api/projects/a%2F%2E%2E%2Fb%3Fc/chats")
    }
}

final class ShareHandoffTests: XCTestCase {
    private var root: URL!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("share-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: root)
    }

    func testWakeURLIsOnlyTheBareShareLink() throws {
        XCTAssertTrue(ShareHandoff.isWakeURL(ShareHandoff.wakeURL))
        XCTAssertFalse(ShareHandoff.isWakeURL(try XCTUnwrap(URL(string: "ciaobot-widget://share/x"))))
        XCTAssertFalse(ShareHandoff.isWakeURL(try XCTUnwrap(URL(string: "ciaobot-widget://share?x=1"))))
        XCTAssertFalse(ShareHandoff.isWakeURL(try XCTUnwrap(URL(string: "ciaobot-widget://open"))))
        XCTAssertNil(WidgetLink(url: ShareHandoff.wakeURL), "the wake link is never a widget link")
    }

    func testStagedNamesAreIndexesOnly() {
        XCTAssertTrue(ShareHandoff.isValidStagedName("0"))
        XCTAssertTrue(ShareHandoff.isValidStagedName("9"))
        for name in ["10", "01", "-1", "../0", "a", ""] { XCTAssertFalse(ShareHandoff.isValidStagedName(name), name) }
    }

    func testRequestsRoundTripAndStagedFilesRefuseLinksAndOversize() throws {
        let mailbox = ShareMailbox(root: root)
        let id = UUID()
        let request = ShareRequest.send(id: id, serverID: "s", projectID: "p", note: "n",
                                        items: [.text("t"), .file(filename: "a.png", mimeType: "image/png", staged: "0")])
        try mailbox.write(request)
        XCTAssertEqual(mailbox.request(at: mailbox.folder(id))?.items, request.items)
        try Data("png".utf8).write(to: mailbox.filesFolder(id).appendingPathComponent("0"))
        XCTAssertEqual(mailbox.stagedFile("0", request: id), Data("png".utf8))

        let secret = root.appendingPathComponent("secret")
        try Data("secret".utf8).write(to: secret)
        try FileManager.default.createSymbolicLink(at: mailbox.filesFolder(id).appendingPathComponent("1"), withDestinationURL: secret)
        XCTAssertNil(mailbox.stagedFile("1", request: id), "a staged file is never followed through a link")
        XCTAssertNil(mailbox.stagedFile("../secret", request: id))

        // A files folder that is a link is refused too: the app is not sandboxed.
        let elsewhere = root.appendingPathComponent("elsewhere", isDirectory: true)
        try FileManager.default.createDirectory(at: elsewhere, withIntermediateDirectories: true)
        try Data("outside".utf8).write(to: elsewhere.appendingPathComponent("0"))
        let linked = UUID()
        try FileManager.default.createDirectory(at: mailbox.folder(linked), withIntermediateDirectories: true)
        try FileManager.default.createSymbolicLink(at: mailbox.filesFolder(linked), withDestinationURL: elsewhere)
        XCTAssertNil(mailbox.stagedFile("0", request: linked))
        XCTAssertTrue(mailbox.claim(id))
        XCTAssertFalse(mailbox.claim(id), "only one process takes a request")

        try mailbox.write(.failed("nope"), for: id)
        XCTAssertEqual(mailbox.response(for: id)?.message, "nope")

        // A request file copied into another folder does not answer for that folder.
        let other = UUID()
        _ = try mailbox.makeFolder(other)
        try FileManager.default.copyItem(at: mailbox.folder(id).appendingPathComponent(ShareHandoff.requestFile),
                                         to: mailbox.folder(other).appendingPathComponent(ShareHandoff.requestFile))
        XCTAssertNil(mailbox.request(at: mailbox.folder(other)))
    }

    func testContentsReportMissingFilesInsteadOfDroppingThem() throws {
        let mailbox = ShareMailbox(root: root)
        let id = UUID()
        let request = ShareRequest.send(id: id, serverID: "s", projectID: "p", note: "",
                                        items: [.file(filename: "gone.png", mimeType: "image/png", staged: "0")])
        try mailbox.write(request)
        guard case .failure(.files(let failures)) = ShareDraft.contents(of: request, mailbox: mailbox) else {
            return XCTFail("a missing staged file must be a failure")
        }
        XCTAssertEqual(failures.map(\.name), ["gone.png"])
    }

    func testContentsSanitiseNamesAndTypes() throws {
        let mailbox = ShareMailbox(root: root)
        let id = UUID()
        let request = ShareRequest.send(id: id, serverID: "s", projectID: "p", note: "",
                                        items: [.file(filename: "../../etc/passwd", mimeType: "text/plain\r\nX: y", staged: "0"),
                                                .link("javascript:alert(1)")])
        try mailbox.write(request)
        try Data("x".utf8).write(to: mailbox.filesFolder(id).appendingPathComponent("0"))
        guard case .failure(.files(let failures)) = ShareDraft.contents(of: request, mailbox: mailbox) else {
            return XCTFail("a non-web link must be refused")
        }
        XCTAssertEqual(failures.map(\.name), ["Link"])
        XCTAssertEqual(ShareDraft.sanitizedFilename("../../etc/passwd"), "passwd")
        XCTAssertEqual(ShareDraft.sanitizedMIME("text/plain\r\nX: y"), "application/octet-stream")
        XCTAssertEqual(ShareDraft.sanitizedMIME("image/PNG"), "image/png")
    }
}

final class ShareItemLoaderTests: XCTestCase {
    private var folder: URL!

    override func setUpWithError() throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("share-load-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: folder)
    }

    private func source(_ name: String, _ contents: Data) throws -> URL {
        let directory = folder.appendingPathComponent("source", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let url = directory.appendingPathComponent(name)
        try contents.write(to: url)
        return url
    }

    private func stagedFolder() throws -> URL {
        let url = folder.appendingPathComponent("files", isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    func testAFinderFileIsCopiedIntoTheRequest() async throws {
        let url = try source("Screenshot 1.png", Data([0x89, 0x50, 0x4E, 0x47]))
        let staged = try stagedFolder()
        let items = await ShareItemLoader(filesFolder: staged).load([NSItemProvider(item: url as NSURL, typeIdentifier: UTType.fileURL.identifier)])
        guard case .file(let file) = items.first?.kind else { return XCTFail("\(items)") }
        XCTAssertEqual(file.filename, "Screenshot 1.png")
        XCTAssertEqual(file.mimeType, "image/png")
        XCTAssertTrue(file.isImage)
        XCTAssertEqual(try Data(contentsOf: staged.appendingPathComponent(file.staged)), Data([0x89, 0x50, 0x4E, 0x47]))
    }

    /// An image offered only as a file representation (Photos, Preview) is
    /// copied while the provider's file still exists.
    func testAnImageRepresentationIsStagedWithItsOwnType() async throws {
        let url = try source("IMG_1.heic", Data([1, 2, 3]))
        let provider = NSItemProvider()
        provider.suggestedName = "IMG_1"
        provider.registerFileRepresentation(forTypeIdentifier: UTType.heic.identifier, fileOptions: [], visibility: .all) { completion in
            completion(url, false, nil)
            return nil
        }
        let staged = try stagedFolder()
        let items = await ShareItemLoader(filesFolder: staged).load([provider])
        guard case .file(let file) = items.first?.kind else { return XCTFail("\(items)") }
        XCTAssertEqual(file.filename, "IMG_1.heic")
        XCTAssertEqual(file.mimeType, "image/heic")
        XCTAssertEqual(try Data(contentsOf: staged.appendingPathComponent(file.staged)), Data([1, 2, 3]))
    }

    func testAnImageOfferedAsTIFFAndPNGIsStagedAsPNG() async throws {
        let provider = NSItemProvider()
        for type in [UTType.tiff, UTType.png] {
            provider.registerDataRepresentation(forTypeIdentifier: type.identifier, visibility: .all) { completion in
                completion(Data(type == .png ? [1] : [2]), nil)
                return nil
            }
        }
        let items = await ShareItemLoader(filesFolder: try stagedFolder()).load([provider])
        guard case .file(let file) = items.first?.kind else { return XCTFail("\(items)") }
        XCTAssertEqual(file.mimeType, "image/png")
        XCTAssertTrue(file.filename.hasSuffix(".png"), file.filename)
    }

    func testImageBytesAreStaged() async throws {
        let provider = NSItemProvider(item: Data([9, 9]) as NSData, typeIdentifier: UTType.png.identifier)
        let staged = try stagedFolder()
        let items = await ShareItemLoader(filesFolder: staged).load([provider])
        guard case .file(let file) = items.first?.kind else { return XCTFail("\(items)") }
        XCTAssertEqual(file.mimeType, "image/png")
        XCTAssertEqual(try Data(contentsOf: staged.appendingPathComponent(file.staged)), Data([9, 9]))
    }

    func testUnreadableItemsStayVisibleAsFailures() async throws {
        let provider = NSItemProvider()
        provider.suggestedName = "Broken"
        provider.registerDataRepresentation(forTypeIdentifier: UTType.jpeg.identifier, visibility: .all) { completion in
            completion(nil, CocoaError(.fileReadUnknown))
            return nil
        }
        let directory = folder.appendingPathComponent("A folder", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let items = await ShareItemLoader(filesFolder: try stagedFolder()).load([
            provider, NSItemProvider(item: directory as NSURL, typeIdentifier: UTType.fileURL.identifier),
        ])
        XCTAssertEqual(items.count, 2)
        XCTAssertTrue(items.allSatisfy(\.isFailed), "\(items)")
        XCTAssertFalse(ShareDraft.canSend(items: items, note: "hello"), "a failed item blocks Send until it is removed")
    }

    func testTextLinksAndSafariPages() async throws {
        let items = await ShareItemLoader(filesFolder: try stagedFolder()).load([
            NSItemProvider(item: URL(string: "https://example.com/page")! as NSURL, typeIdentifier: UTType.url.identifier),
            NSItemProvider(item: "Example page" as NSString, typeIdentifier: UTType.plainText.identifier),
        ])
        var note = ""
        let normalized = ShareDraft.normalize(items + [.init(kind: .text("Second text"))], note: &note)
        XCTAssertEqual(note, "Example page\nSecond text", "no text is lost when a link is shared")
        XCTAssertEqual(normalized.map(\.kind), [.link(URL(string: "https://example.com/page")!)])

        let text = await ShareItemLoader(filesFolder: try stagedFolder()).load([
            NSItemProvider(item: " https://example.org/x " as NSString, typeIdentifier: UTType.plainText.identifier),
            NSItemProvider(item: "Some words" as NSString, typeIdentifier: UTType.plainText.identifier),
        ])
        XCTAssertEqual(text.map(\.kind), [.link(URL(string: "https://example.org/x")!), .text("Some words")])
        XCTAssertTrue(ShareDraft.canSend(items: text, note: ""))
        XCTAssertFalse(ShareDraft.canSend(items: [], note: "  "))
        XCTAssertFalse(ShareDraft.canSend(items: [], note: String(repeating: "a", count: ShareLimits.maxPromptCharacters + 1)))
    }

    func testMoreThanTenItemsAreNamedNotDropped() async throws {
        let providers = (0..<12).map { NSItemProvider(item: "item \($0)" as NSString, typeIdentifier: UTType.plainText.identifier) }
        let items = await ShareItemLoader(filesFolder: try stagedFolder()).load(providers)
        XCTAssertEqual(items.count, 11)
        XCTAssertEqual(items.last?.kind, .failed(name: "2 more items", reason: "Ciaobot takes at most 10 items at once."))
        XCTAssertEqual(ShareDraft.requestItems(items).count, 10)
    }
}

@MainActor
private final class FakeShareTargets: ShareTargetProviding {
    var servers: [ShareServer] = [.init(id: "s1", label: "This Mac"), .init(id: "s2", label: "Studio")]
    var currentServerID: String? = "s1"
    var unavailable: [String: String] = [:]

    func target(for id: String) throws -> ShareTarget {
        if let message = unavailable[id] { throw ShareTargetError.unavailable(message) }
        return ShareTarget(origin: Origin("http://127.0.0.1:8443")!, tlsIdentity: nil) { [] }
    }
}

@MainActor
final class ShareInboxTests: XCTestCase {
    private var root: URL!

    override func setUpWithError() throws {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("share-inbox-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: root)
    }

    private func inbox(_ server: FakeShareServer, targets: FakeShareTargets? = nil) throws -> ShareInbox {
        try XCTUnwrap(ShareInbox(root: root, targets: targets ?? FakeShareTargets(), transport: { _ in server.transport }, targetWait: 0))
    }

    private func run(_ inbox: ShareInbox) async {
        for task in inbox.drain() { await task.value }
    }

    func testACatalogListsServersAndTheCurrentServersProjects() async throws {
        let server = FakeShareServer()
        server.answer("GET", "/api/projects", #"[{"project_id":"g","name":"General","workspace":"Home","is_auto":true}]"#)
        let mailbox = ShareMailbox(root: root)
        let request = ShareRequest.catalog(serverID: nil)
        try mailbox.write(request)

        await run(try inbox(server))

        let response = try XCTUnwrap(mailbox.response(for: request.id))
        XCTAssertEqual(response.state, .catalog)
        XCTAssertEqual(response.servers?.map(\.id), ["s1", "s2"])
        XCTAssertEqual(response.serverID, "s1")
        XCTAssertEqual(response.projects, [.init(id: "g", name: "General", workspace: "Home")])
        XCTAssertEqual(response.defaultProjectID, "g")
        XCTAssertNil(response.problem)
    }

    func testACatalogForAServerWithoutASignInExplainsWhy() async throws {
        let targets = FakeShareTargets()
        targets.unavailable["s2"] = "Ciaobot has no saved sign-in for Studio."
        let mailbox = ShareMailbox(root: root)
        let request = ShareRequest.catalog(serverID: "s2")
        try mailbox.write(request)

        await run(try inbox(FakeShareServer(), targets: targets))

        let response = try XCTUnwrap(mailbox.response(for: request.id))
        XCTAssertEqual(response.serverID, "s2")
        XCTAssertEqual(response.problem, "Ciaobot has no saved sign-in for Studio.")
        XCTAssertNil(response.projects)
    }

    func testASendDeliversTheStagedFilesAndClearsThem() async throws {
        let server = FakeShareServer()
        server.answer("POST", "/api/projects/g/chats", #"{"chat_id":"c1"}"#)
        server.answer("POST", "/api/chats/c1/images", #"[{"ref":"img"}]"#)
        server.answer("POST", "/api/chats/c1/prompt", "{}")
        let mailbox = ShareMailbox(root: root)
        let id = UUID()
        _ = try mailbox.makeFolder(id)
        try Data([1]).write(to: mailbox.filesFolder(id).appendingPathComponent("0"))
        try mailbox.write(.send(id: id, serverID: "s1", projectID: "g", note: "",
                                items: [.file(filename: "a.png", mimeType: "image/png", staged: "0")]))

        await run(try inbox(server))

        let response = try XCTUnwrap(mailbox.response(for: id))
        XCTAssertEqual(response.state, .sent)
        XCTAssertEqual(response.chatID, "c1")
        XCTAssertEqual(try server.json("POST", "/api/projects/g/chats")["title"] as? String, "a.png")
        XCTAssertEqual(try server.json("POST", "/api/chats/c1/prompt")["images"] as? [String], ["img"])
        XCTAssertFalse(FileManager.default.fileExists(atPath: mailbox.filesFolder(id).path))
    }

    func testASendWithARefusedImageReportsEachFileAndSendsNothing() async throws {
        let server = FakeShareServer()
        server.answer("POST", "/api/projects/g/chats", #"{"chat_id":"c1"}"#)
        server.answer("POST", "/api/chats/c1/images", #"[{"error":"not an image","filename":"a.png"}]"#)
        let mailbox = ShareMailbox(root: root)
        let id = UUID()
        _ = try mailbox.makeFolder(id)
        try Data([1]).write(to: mailbox.filesFolder(id).appendingPathComponent("0"))
        try mailbox.write(.send(id: id, serverID: "s1", projectID: "g", note: "see",
                                items: [.file(filename: "a.png", mimeType: "image/png", staged: "0")]))

        await run(try inbox(server))

        let response = try XCTUnwrap(mailbox.response(for: id))
        XCTAssertEqual(response.state, .failed)
        XCTAssertEqual(response.failures, [.init(name: "a.png", reason: "not an image")])
        XCTAssertFalse(server.paths().contains("POST /api/chats/c1/prompt"))

        // The sheet stays open; a retry resends the same staged file.
        XCTAssertTrue(FileManager.default.fileExists(atPath: mailbox.filesFolder(id).appendingPathComponent("0").path))
        mailbox.resetForRetry(id)
        try mailbox.write(.send(id: id, serverID: "s1", projectID: "g", note: "see",
                                items: [.file(filename: "a.png", mimeType: "image/png", staged: "0")]))
        server.answer("POST", "/api/chats/c1/images", #"[{"ref":"img"}]"#)
        server.answer("POST", "/api/chats/c1/prompt", "{}")
        let inbox = try inbox(server)
        for task in inbox.drain() { await task.value }
        XCTAssertEqual(mailbox.response(for: id)?.state, .sent)
    }

    func testDraftsStaleRequestsAndAnsweredRequestsAreLeftAlone() async throws {
        let mailbox = ShareMailbox(root: root)
        let draft = UUID()
        _ = try mailbox.makeFolder(draft)
        let stale = ShareRequest.catalog(serverID: nil, now: Date().addingTimeInterval(-ShareHandoff.requestLifetime - 1))
        try mailbox.write(stale)
        let answered = ShareRequest.catalog(serverID: nil)
        try mailbox.write(answered)
        try mailbox.write(.failed("earlier"), for: answered.id)
        let server = FakeShareServer()

        await run(try inbox(server))

        XCTAssertTrue(server.requests.isEmpty)
        XCTAssertTrue(FileManager.default.fileExists(atPath: mailbox.folder(draft).path), "a draft is still being filled in")
        XCTAssertFalse(FileManager.default.fileExists(atPath: mailbox.folder(stale.id).path), "a stale request is removed unanswered")
        XCTAssertEqual(mailbox.response(for: answered.id)?.message, "earlier")
    }

    func testTwoAppCopiesNeverSendTheSameRequest() async throws {
        let server = FakeShareServer()
        server.answer("GET", "/api/projects", "[]")
        let mailbox = ShareMailbox(root: root)
        try mailbox.write(.catalog(serverID: nil))
        let first = try inbox(server)
        let second = try inbox(server)
        let tasks = first.drain() + second.drain()
        for task in tasks { await task.value }
        XCTAssertEqual(tasks.count, 1)
        XCTAssertEqual(server.paths(), ["GET /api/projects"])
    }

    func testAFailedPromptReportsTheChatInsteadOfInvitingARetry() async throws {
        let server = FakeShareServer()
        server.answer("POST", "/api/projects/g/chats", #"{"chat_id":"c1"}"#)
        server.answer("POST", "/api/chats/c1/prompt", 500, #"{"error":"boom"}"#)
        let mailbox = ShareMailbox(root: root)
        let id = UUID()
        try mailbox.write(.send(id: id, serverID: "s1", projectID: "g", note: "hi", items: []))
        await run(try inbox(server))
        let response = try XCTUnwrap(mailbox.response(for: id))
        XCTAssertEqual(response.state, .failed)
        XCTAssertEqual(response.chatID, "c1")
    }

    func testASendInterruptedByAQuitIsReportedNotResent() throws {
        let mailbox = ShareMailbox(root: root)
        let request = ShareRequest.catalog(serverID: nil)
        try mailbox.write(request)
        XCTAssertTrue(mailbox.claim(request.id))
        try mailbox.write(.accepted, for: request.id)
        try inbox(FakeShareServer()).recoverInterruptedSends()
        XCTAssertEqual(mailbox.response(for: request.id)?.state, .failed)
    }

    func testNoAppGroupMeansNoInbox() {
        let inbox = ShareInbox(root: nil, targets: FakeShareTargets())
        XCTAssertNil(inbox)
    }

    func testTheHTTPClientNeverAsksARemoteServerWithoutItsSession() async throws {
        let target = ShareTarget(origin: try XCTUnwrap(Origin("https://studio.example")), tlsIdentity: nil) { [] }
        let transport = ShareHTTPClient.transport(for: target)
        do {
            _ = try await transport(.init(method: "GET", path: "/api/projects", contentType: nil, body: nil, isUpload: false))
            XCTFail("a remote request without a session cookie must not be sent")
        } catch let error as ShareDeliveryError { XCTAssertEqual(error, .signedOut) }
        do {
            _ = try await transport(.init(method: "GET", path: "https://elsewhere.example/api/x", contentType: nil, body: nil, isUpload: false))
            XCTFail("only same-origin API paths are requested")
        } catch let error as ShareDeliveryError { XCTAssertEqual(error, .invalidResponse) }
    }
}

private final class ShareTestHosts: HostListStoring {
    var hosts: [HostRecord]
    init(_ hosts: [HostRecord]) { self.hosts = hosts }
    func add(_ origin: Origin) {}
    func remove(_ origin: Origin) {}
    func rename(_ origin: Origin, label: String) {}
}

@MainActor
private final class ShareTestEraser: WebsiteDataStoreErasing {
    func remove(identifier: UUID, completion: @escaping (Error?) -> Void) { completion(nil) }
}

@MainActor
final class AppShareTargetsTests: XCTestCase {
    private func signIn() -> SessionSignIn {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("share-stores-\(UUID().uuidString).json")
        return SessionSignIn(registry: SessionStoreRegistry(fileURL: file), eraser: ShareTestEraser(), persistentAvailable: false)
    }

    func testServersUseHashedIDsAndTheConnectedServerUsesItsOwnSession() throws {
        let session = AppSessionStatus()
        let local = try XCTUnwrap(Origin("https://127.0.0.1:8443"))
        let hosts = ShareTestHosts([HostRecord(origin: "https://studio.example:443", label: "Studio")])
        let targets = AppShareTargets(session: session, hosts: hosts, localAvailable: true, ownPorts: { [8443] }, signIn: signIn())

        XCTAssertEqual(targets.servers.map(\.label), ["This Mac", "Studio"])
        XCTAssertTrue(targets.servers.allSatisfy { $0.id.count == 64 && !$0.id.contains("studio") })
        XCTAssertNil(targets.currentServerID)
        XCTAssertThrowsError(try targets.target(for: WidgetServerChoice.thisMac.id)) { error in
            XCTAssertEqual(error as? ShareTargetError, .unavailable("Switch Ciaobot to This Mac, then share again."))
        }

        session.reportConnected(local)
        XCTAssertEqual(targets.currentServerID, WidgetServerChoice.thisMac.id)
        XCTAssertEqual(try targets.target(for: WidgetServerChoice.thisMac.id).origin, local)
    }

    func testASavedServerWithoutAPersistentSignInIsExplained() throws {
        let hosts = ShareTestHosts([HostRecord(origin: "https://studio.example:443", label: "Studio")])
        let targets = AppShareTargets(session: AppSessionStatus(), hosts: hosts, localAvailable: false, ownPorts: { [] }, signIn: signIn())
        let id = try XCTUnwrap(targets.servers.first?.id)
        XCTAssertThrowsError(try targets.target(for: id)) { error in
            XCTAssertTrue((error as? ShareTargetError)?.message.contains("no saved sign-in for Studio") == true, "\(error)")
        }
        XCTAssertThrowsError(try targets.target(for: String(repeating: "0", count: 64)))
    }
}
