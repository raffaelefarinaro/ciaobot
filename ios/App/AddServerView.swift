import SwiftUI
import VisionKit

struct AddServerView: View {
    var start: AppModel.AddServerStart = .scan
    @EnvironmentObject private var model: AppModel
    @EnvironmentObject private var lock: AppLock
    @Environment(\.dismiss) private var dismiss
    @State private var address = ""
    @State private var checking = false
    @State private var problem: String?
    @State private var scannedOnce = false
    @State private var connection: Task<Void, Never>?
    @FocusState private var addressFocused: Bool

    private var scannerAvailable: Bool {
        DataScannerViewController.isSupported && DataScannerViewController.isAvailable
    }

    private var showScanner: Bool { start == .scan && scannerAvailable }

    var body: some View {
        NavigationStack {
            Form {
                if start == .scan && lock.allowsActions { Section {
                    if scannerAvailable {
                        QRScannerView { payload in
                            guard lock.allowsActions, !scannedOnce, !checking else { return }
                            guard let origin = PairingCode.origin(from: payload) else {
                                problem = tr("That QR code isn't a Ciaobot address. Use the QR code in Settings → Devices.")
                                Haptic.error.play()
                                return
                            }
                            scannedOnce = true
                            address = origin.description
                            connect(origin)
                        }
                        .frame(height: 300)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .listRowInsets(EdgeInsets())
                        .accessibilityLabel(tr("Camera viewfinder. Point it at the QR code in Ciaobot Settings."))
                    } else {
                        Label(tr("The camera isn't available here. Type or paste the address instead."), systemImage: "camera.metering.unknown")
                            .foregroundStyle(.secondary)
                    }
                } footer: {
                    if scannerAvailable {
                        Text(tr("Point the camera at the QR code in Settings → Devices."))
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
                        Button(tr("Paste Address"), systemImage: "doc.on.clipboard") {
                            address = UIPasteboard.general.url?.absoluteString ?? UIPasteboard.general.string ?? ""
                        }
                    }
                } header: {
                    Text(showScanner ? tr("Or enter the address") : tr("Address"))
                } footer: {
                    if let origin = ServerOrigin(address), !origin.isSecure {
                        Text(tr("This address only works on the same network as your computer, and it is not encrypted. The HTTPS (Tailscale) address works anywhere."))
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
            .navigationTitle(tr("Add Server"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(tr("Cancel")) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if checking {
                        ProgressView()
                    } else {
                        Button(tr("Connect"), action: connectTyped)
                            .disabled(ServerOrigin(address) == nil)
                    }
                }
            }
            .onAppear { if !showScanner { addressFocused = true } }
            .onChange(of: lock.allowsActions) { _, allowed in
                if !allowed { cancelConnection() }
            }
            .onDisappear { cancelConnection() }
        }
    }

    private func connectTyped() {
        guard let origin = ServerOrigin(address) else {
            problem = tr("Enter an address like {https} or {http}.",
                         ["https": "https://my-mac.tailnet.ts.net", "http": "http://192.168.1.20:8443"])
            return
        }
        connect(origin)
    }

    private func cancelConnection() {
        connection?.cancel()
        connection = nil
        checking = false
        scannedOnce = false
    }

    private func connect(_ origin: ServerOrigin) {
        guard lock.allowsActions, !checking else { return }
        checking = true
        problem = nil
        connection = Task {
            guard !Task.isCancelled else { return }
            guard lock.allowsActions else { cancelConnection(); return }
            let result = await ServerProbe.check(origin)
            guard !Task.isCancelled else { return }
            guard lock.allowsActions else { cancelConnection(); return }
            checking = false
            connection = nil
            switch result {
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
        controller.delegate = nil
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
