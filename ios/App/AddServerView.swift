import SwiftUI
import VisionKit

struct AddServerView: View {
    var start: AppModel.AddServerStart = .scan
    @EnvironmentObject private var model: AppModel
    @Environment(\.dismiss) private var dismiss
    @State private var address = ""
    @State private var checking = false
    @State private var problem: String?
    @State private var scannedOnce = false
    @FocusState private var addressFocused: Bool

    private var scannerAvailable: Bool {
        DataScannerViewController.isSupported && DataScannerViewController.isAvailable
    }

    private var showScanner: Bool { start == .scan && scannerAvailable }

    var body: some View {
        NavigationStack {
            Form {
                if start == .scan { Section {
                    if scannerAvailable {
                        QRScannerView { payload in
                            guard !scannedOnce, !checking else { return }
                            guard let origin = PairingCode.origin(from: payload) else {
                                problem = "That QR code isn't a Ciaobot address. Use the QR next to an address in Settings → Access & devices."
                                Haptic.error.play()
                                return
                            }
                            scannedOnce = true
                            address = origin.description
                            Task { await connect(origin) }
                        }
                        .frame(height: 300)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .listRowInsets(EdgeInsets())
                        .accessibilityLabel("Camera viewfinder. Point it at the QR code in Ciaobot Settings.")
                    } else {
                        Label("The camera isn't available here. Type or paste the address instead.", systemImage: "camera.metering.unknown")
                            .foregroundStyle(.secondary)
                    }
                } footer: {
                    if scannerAvailable {
                        Text("Point the camera at the QR next to an address in Settings → Access & devices.")
                    }
                } }

                Section {
                    TextField("https://my-mac.tailnet.ts.net", text: $address)
                        .keyboardType(.URL)
                        .textContentType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .focused($addressFocused)
                        .submitLabel(.go)
                        .onSubmit(connectTyped)
                    if UIPasteboard.general.hasURLs || UIPasteboard.general.hasStrings {
                        Button("Paste Address", systemImage: "doc.on.clipboard") {
                            address = UIPasteboard.general.url?.absoluteString ?? UIPasteboard.general.string ?? ""
                        }
                    }
                } header: {
                    Text(showScanner ? "Or enter the address" : "Address")
                } footer: {
                    if let origin = ServerOrigin(address), !origin.isSecure {
                        Text("This address only works on the same network as your computer, and it is not encrypted. The HTTPS (Tailscale) address works anywhere.")
                            .foregroundStyle(Color("WarnColor"))
                    }
                }

                if let problem {
                    Section {
                        Label(problem, systemImage: "exclamationmark.triangle.fill")
                            .foregroundStyle(Color("WarnColor"))
                    }
                }
            }
            .navigationTitle("Add Server")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if checking {
                        ProgressView()
                    } else {
                        Button("Connect", action: connectTyped)
                            .disabled(ServerOrigin(address) == nil)
                    }
                }
            }
            .onAppear { if !showScanner { addressFocused = true } }
        }
    }

    private func connectTyped() {
        guard let origin = ServerOrigin(address) else {
            problem = "Enter an address like https://my-mac.tailnet.ts.net or http://192.168.1.20:8443."
            return
        }
        Task { await connect(origin) }
    }

    private func connect(_ origin: ServerOrigin) async {
        checking = true
        problem = nil
        defer { checking = false }
        switch await ServerProbe.check(origin) {
        case .ok:
            model.add(origin)
            dismiss()
        case .failure(let message):
            problem = message
            scannedOnce = false
            Haptic.error.play()
        }
    }
}

/// Confirms an address answers as a Ciaobot engine before it is saved, using
/// the one status route every engine serves without a session.
enum ServerProbe {
    enum Result { case ok, failure(String) }

    static func check(_ origin: ServerOrigin) async -> Result {
        var request = URLRequest(url: origin.url(path: "/api/startup-status"), timeoutInterval: 10)
        request.httpShouldHandleCookies = false
        do {
            let (data, response) = try await URLSession(configuration: .ephemeral).data(for: request)
            guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  json["phases"] != nil || json["overall_ready"] != nil else {
                return .failure("\(origin.host) answered, but it isn't a Ciaobot server.")
            }
            return .ok
        } catch let error as URLError {
            switch error.code {
            case .serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateHasUnknownRoot:
                return .failure("\(origin.host) has a certificate this phone doesn't trust.")
            case .appTransportSecurityRequiresSecureConnection:
                return .failure("iOS only allows plain HTTP to local network addresses. Use the HTTPS address.")
            case .notConnectedToInternet, .cannotFindHost, .cannotConnectToHost, .timedOut:
                return .failure("Can't reach \(origin.host). Check that this phone is on the same network or Tailscale is connected.")
            default:
                return .failure(error.localizedDescription)
            }
        } catch {
            return .failure(error.localizedDescription)
        }
    }
}

struct QRScannerView: UIViewControllerRepresentable {
    let onCode: (String) -> Void

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])],
            qualityLevel: .balanced,
            recognizesMultipleItems: false,
            isHighFrameRateTrackingEnabled: false,
            isHighlightingEnabled: true
        )
        scanner.delegate = context.coordinator
        try? scanner.startScanning()
        return scanner
    }

    func updateUIViewController(_ controller: DataScannerViewController, context: Context) {}

    static func dismantleUIViewController(_ controller: DataScannerViewController, coordinator: Coordinator) {
        controller.stopScanning()
    }

    func makeCoordinator() -> Coordinator { Coordinator(onCode: onCode) }

    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        let onCode: (String) -> Void
        init(onCode: @escaping (String) -> Void) { self.onCode = onCode }

        func dataScanner(_ scanner: DataScannerViewController, didAdd items: [RecognizedItem], allItems: [RecognizedItem]) {
            for case .barcode(let code) in items {
                if let payload = code.payloadStringValue {
                    onCode(payload)
                    return
                }
            }
        }
    }
}
