import ImageIO
import UIKit
import UniformTypeIdentifiers
import XCTest
@testable import Ciaobot

final class ShareItemLoaderTests: XCTestCase {
    private var directory: URL!

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
    }

    func testImageDataIsNamedForItsBytesNotAlwaysJPEG() async throws {
        // An app sharing PNG bytes used to go up as "image.jpg" / image/jpeg.
        let provider = NSItemProvider(item: Self.png(width: 40, height: 20) as NSData, typeIdentifier: UTType.png.identifier)
        let upload = try Self.upload(await ShareItemLoader.load(provider))
        XCTAssertEqual(upload.mimeType, "image/png")
        XCTAssertEqual(upload.filename, "Image.png")
        XCTAssertEqual(Self.size(of: upload.data), CGSize(width: 40, height: 20))
    }

    func testAnImageOverTheEngineLimitIsFittedInsteadOfRefused() async throws {
        // A full-size photo or PNG over MAX_IMAGE_SIZE_BYTES (10 MB) was sent as
        // is; the engine answered {"error": "file too large"} for it and the
        // extension sent the chat without the image.
        let file = directory.appendingPathComponent("Screenshot 2026-12-08 at 15.11.00.png")
        try Self.noisePNG(width: 2600, height: 2400).write(to: file)
        XCTAssertGreaterThan(try Data(contentsOf: file).count, ShareImage.maxBytes)

        let upload = try Self.upload(await ShareItemLoader.load(try XCTUnwrap(NSItemProvider(contentsOf: file))))
        XCTAssertEqual(upload.mimeType, "image/jpeg")
        XCTAssertEqual(upload.filename, "Screenshot 2026-12-08 at 15.11.00.jpg")
        XCTAssertLessThanOrEqual(upload.data.count, ShareImage.maxBytes)
        XCTAssertEqual(Self.size(of: upload.data), CGSize(width: 2048, height: 1890))
    }

    func testASmallSupportedImageGoesUpUntouched() async throws {
        let data = Self.png(width: 30, height: 30)
        let file = directory.appendingPathComponent("IMG_0001.PNG")
        try data.write(to: file)
        let upload = try Self.upload(await ShareItemLoader.load(try XCTUnwrap(NSItemProvider(contentsOf: file))))
        XCTAssertEqual(upload.data, data)
        XCTAssertEqual(upload.filename, "IMG_0001.png")
    }

    func testHEICIsRedrawnAsJPEG() async throws {
        let heic = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(heic, UTType.heic.identifier as CFString, 1, nil) else {
            throw XCTSkip("No HEIC encoder on this simulator")
        }
        CGImageDestinationAddImage(destination, Self.image(width: 64, height: 48), nil)
        guard CGImageDestinationFinalize(destination) else { throw XCTSkip("No HEIC encoder on this simulator") }
        let provider = NSItemProvider(item: heic, typeIdentifier: UTType.heic.identifier)
        provider.suggestedName = "IMG_4242.HEIC"
        let upload = try Self.upload(await ShareItemLoader.load(provider))
        XCTAssertEqual(upload.mimeType, "image/jpeg")
        XCTAssertEqual(upload.filename, "IMG_4242.jpg")
        XCTAssertEqual(Self.size(of: upload.data), CGSize(width: 64, height: 48))
    }

    func testAUIImageIsLoaded() async throws {
        let image = UIImage(cgImage: Self.image(width: 20, height: 10))
        let upload = try Self.upload(await ShareItemLoader.load(NSItemProvider(object: image)))
        XCTAssertTrue(upload.isImage)
        XCTAssertEqual(Self.size(of: upload.data), CGSize(width: 20, height: 10))
    }

    func testAnImageThatAlsoCarriesAWebLinkIsSentAsTheImage() async throws {
        let file = directory.appendingPathComponent("photo.png")
        try Self.png(width: 10, height: 10).write(to: file)
        let provider = try XCTUnwrap(NSItemProvider(contentsOf: file))
        provider.registerObject(URL(string: "https://example.com/p/1")! as NSURL, visibility: .all)
        _ = try Self.upload(await ShareItemLoader.load(provider))
    }

    func testABareFileURLIsRead() async throws {
        let file = directory.appendingPathComponent("photo.jpg")
        try UIImage(cgImage: Self.image(width: 12, height: 8)).jpegData(compressionQuality: 0.9)!.write(to: file)
        let provider = NSItemProvider(item: file as NSURL, typeIdentifier: UTType.fileURL.identifier)
        let upload = try Self.upload(await ShareItemLoader.load(provider))
        XCTAssertEqual(upload.filename, "photo.jpg")
        XCTAssertEqual(upload.mimeType, "image/jpeg")
    }

    func testAnUnreadableImageIsShownAsFailedNotDropped() async throws {
        let provider = NSItemProvider()
        provider.suggestedName = "IMG_0002"
        provider.registerDataRepresentation(forTypeIdentifier: UTType.jpeg.identifier, visibility: .all) { completion in
            completion(nil, CocoaError(.fileReadNoPermission))
            return nil
        }
        let item = await ShareItemLoader.load(provider)
        XCTAssertEqual(item?.title, "IMG_0002")
        XCTAssertNotNil(item?.failure)
    }

    func testBytesThatAreNotAnImageFail() async throws {
        let provider = NSItemProvider(item: Data("not a png".utf8) as NSData, typeIdentifier: UTType.png.identifier)
        let item = await ShareItemLoader.load(provider)
        XCTAssertEqual(item?.failure, ShareItemError.notAnImage.errorDescription)
    }

    func testAPDFIsAFile() async throws {
        let file = directory.appendingPathComponent("report.pdf")
        try Data("%PDF-1.4\n%%EOF\n".utf8).write(to: file)
        let upload = try Self.upload(await ShareItemLoader.load(try XCTUnwrap(NSItemProvider(contentsOf: file))))
        XCTAssertEqual(upload.filename, "report.pdf")
        XCTAssertEqual(upload.mimeType, "application/pdf")
    }

    func testLinksAndText() async throws {
        let link = await ShareItemLoader.load(NSItemProvider(object: URL(string: "https://example.com/a")! as NSURL))
        guard case .link(let url)? = link?.kind else { return XCTFail("expected a link, got \(String(describing: link?.kind))") }
        XCTAssertEqual(url.absoluteString, "https://example.com/a")

        let text = await ShareItemLoader.load(NSItemProvider(object: "  Look at these photos \n" as NSString))
        guard case .text(let body)? = text?.kind else { return XCTFail("expected text") }
        XCTAssertEqual(body, "Look at these photos")
    }

    func testPlainTextAsMostAppsShareIt() async throws {
        let provider = NSItemProvider(item: "A message with images" as NSString, typeIdentifier: UTType.plainText.identifier)
        let item = await ShareItemLoader.load(provider)
        guard case .text(let body)? = item?.kind else { return XCTFail("expected text, got \(String(describing: item?.kind))") }
        XCTAssertEqual(body, "A message with images")
    }

    func testAnImageObjectRegisteredAsPublicImage() async throws {
        let image = UIImage(cgImage: Self.image(width: 16, height: 9))
        let provider = NSItemProvider(item: image, typeIdentifier: UTType.image.identifier)
        let upload = try Self.upload(await ShareItemLoader.load(provider))
        XCTAssertTrue(upload.isImage)
        XCTAssertEqual(Self.size(of: upload.data), CGSize(width: 16, height: 9))
    }

    func testThePreviewIsAThumbnail() throws {
        let preview = try XCTUnwrap(ShareImage.thumbnail(Self.png(width: 1200, height: 600)))
        XCTAssertEqual(preview.size, CGSize(width: 132, height: 66))
    }

    // MARK: - Helpers

    private static func upload(_ item: SharedItem?, file: StaticString = #filePath, line: UInt = #line) throws -> CiaoClient.Upload {
        guard case .file(let upload, _)? = item?.kind else {
            XCTFail("expected a file, got \(String(describing: item?.kind))", file: file, line: line)
            throw ShareItemError.unreadable
        }
        return upload
    }

    private static func image(width: Int, height: Int) -> CGImage {
        let context = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        context.setFillColor(UIColor.systemTeal.cgColor)
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        return context.makeImage()!
    }

    private static func png(width: Int, height: Int) -> Data {
        UIImage(cgImage: image(width: width, height: height)).pngData()!
    }

    /// Random pixels so PNG cannot compress them: a realistic oversize image.
    private static func noisePNG(width: Int, height: Int) -> Data {
        var bytes = [UInt8](repeating: 255, count: width * height * 4)
        var state: UInt64 = 0x9E3779B97F4A7C15
        for index in stride(from: 0, to: bytes.count, by: 4) {
            state = state &* 6364136223846793005 &+ 1442695040888963407
            bytes[index] = UInt8(truncatingIfNeeded: state >> 24)
            bytes[index + 1] = UInt8(truncatingIfNeeded: state >> 32)
            bytes[index + 2] = UInt8(truncatingIfNeeded: state >> 40)
        }
        let provider = CGDataProvider(data: Data(bytes) as CFData)!
        let cgImage = CGImage(width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: width * 4,
                              space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
                              provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent)!
        let output = NSMutableData()
        let destination = CGImageDestinationCreateWithData(output, UTType.png.identifier as CFString, 1, nil)!
        CGImageDestinationAddImage(destination, cgImage, nil)
        CGImageDestinationFinalize(destination)
        return output as Data
    }

    private static func size(of data: Data) -> CGSize? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int else { return nil }
        return CGSize(width: width, height: height)
    }
}

final class CiaoClientUploadTests: XCTestCase {
    private var server: Server!

    override func setUp() {
        server = Server(origin: ServerOrigin("https://ciao.example")!)
        SessionVault.save(.init(value: "test-session", expires: nil), serverID: server.id)
    }

    override func tearDown() {
        SessionVault.remove(serverID: server.id)
        StubProtocol.responses = [:]
    }

    private var client: CiaoClient {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubProtocol.self]
        return CiaoClient(server: server, session: URLSession(configuration: configuration))
    }

    private let pictures = [
        CiaoClient.Upload(filename: "a.jpg", mimeType: "image/jpeg", data: Data([1])),
        CiaoClient.Upload(filename: "b.png", mimeType: "image/png", data: Data([2])),
    ]

    func testAnImageTheEngineRefusesFailsTheUpload() async {
        // The per-file error was decoded and dropped, so the prompt went out
        // with only the images that made it.
        StubProtocol.responses["/api/chats/chat-1/images"] = #"[{"ref":"web_1.jpg"},{"error":"Image too large","filename":"b.png"}]"#
        do {
            _ = try await client.upload(pictures, chatID: "chat-1")
            XCTFail("expected the upload to fail")
        } catch {
            XCTAssertEqual(error as? CiaoClientError, .notAttached(["b.png (Image too large)"]))
            XCTAssertTrue(error.localizedDescription.contains("b.png (Image too large)"))
        }
    }

    func testAMissingResultFailsTheUpload() async {
        StubProtocol.responses["/api/chats/chat-1/images"] = #"[{"ref":"web_1.jpg"}]"#
        do {
            _ = try await client.upload(pictures, chatID: "chat-1")
            XCTFail("expected the upload to fail")
        } catch {
            XCTAssertEqual(error as? CiaoClientError, .notAttached(["b.png"]))
        }
    }

    func testARefusedAttachmentFailsTheUpload() async {
        StubProtocol.responses["/api/chats/chat-1/attachments"] = #"{"file_refs":[],"errors":[{"filename":"big.zip","error":"file too large"}]}"#
        do {
            _ = try await client.upload([.init(filename: "big.zip", mimeType: "application/zip", data: Data([3]))], chatID: "chat-1")
            XCTFail("expected the upload to fail")
        } catch {
            XCTAssertEqual(error as? CiaoClientError, .notAttached(["big.zip (file too large)"]))
        }
    }

    func testEveryImageAttached() async throws {
        StubProtocol.responses["/api/chats/chat-1/images"] = #"[{"ref":"web_1.jpg"},{"filename":"b.heic","file_ref":{"ref":"r2","name":"b.heic"},"notice":"kept as a file"}]"#
        let result = try await client.upload(pictures, chatID: "chat-1")
        XCTAssertEqual(result.images, ["web_1.jpg"])
        XCTAssertEqual(result.fileRefs.map(\.ref), ["r2"])
    }
}

private final class StubProtocol: URLProtocol {
    nonisolated(unsafe) static var responses: [String: String] = [:]

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let path = request.url?.path ?? ""
        let body = Self.responses[path]
        let response = HTTPURLResponse(url: request.url!, statusCode: body == nil ? 404 : 200, httpVersion: nil,
                                       headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data((body ?? #"{"error":"not stubbed"}"#).utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
