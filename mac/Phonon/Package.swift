// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "CiaoPhonon",
    platforms: [.macOS(.v14)],
    products: [.library(name: "CiaoPhonon", type: .static, targets: ["CiaoPhonon"])],
    targets: [
        .systemLibrary(name: "CToby", path: "Imports"),
        .target(name: "CiaoPhonon", dependencies: ["CToby"]),
        .testTarget(name: "CiaoPhononTests", dependencies: ["CiaoPhonon"]),
    ]
)
