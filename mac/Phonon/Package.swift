// swift-tools-version: 6.3
import PackageDescription

let package = Package(
    name: "CiaoPhonon",
    platforms: [.macOS(.v14), .iOS(.v18)],
    products: [
        .library(name: "CiaoPhonon", type: .dynamic, targets: ["CiaoPhonon"]),
    ],
    dependencies: [
        .package(url: "https://github.com/Neywa-Labs/mlx-audio-swift.git",
                 revision: "ea001a1087a813abd1d73d7267fb9f807bddb319"),
        .package(url: "https://github.com/ml-explore/mlx-swift.git", exact: "0.33.1"),
    ],
    targets: [
        .target(name: "CiaoPhonon", dependencies: [
            .product(name: "MLXAudioTTS", package: "mlx-audio-swift"),
            .product(name: "MLX", package: "mlx-swift"),
        ]),
    ],
    swiftLanguageModes: [.v5]
)
