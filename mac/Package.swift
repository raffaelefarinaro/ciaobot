// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "CiaobotMac",
    platforms: [.macOS(.v14)],
    products: [
        .executable(name: "CiaobotMac", targets: ["CiaobotMac"]),
        .executable(name: "CiaobotChatWidget", targets: ["CiaobotChatWidget"]),
        .executable(name: "CiaobotShareExtension", targets: ["CiaobotShareExtension"]),
    ],
    dependencies: [
        // Exactly pinned: Sparkle's prebuilt framework and its nested helpers
        // are packaged by scripts/build-app.sh and signed by
        // scripts/sign-sparkle.sh. Resolving the dependency needs network
        // access; Package.resolved records the resolved revision.
        .package(url: "https://github.com/sparkle-project/Sparkle", exact: "2.10.1"),
        // Keep swift-collections at 1.2.1 in Package.resolved. Later OutputSpan
        // builds link Xcode's unbundled libswiftCompatibilitySpan on macOS 14.
        .package(url: "https://github.com/altic-dev/FluidAudio.git",
                 revision: "74810d00fe2c92ad675a339d2a9ee61b5a2b03a7"),
    ],
    targets: [
        // The face and app-icon artwork ship with the client. It is
        // deliberately a package resource so a debug build and the
        // hand-assembled release .app do not depend on the Ciaobot engine
        // checkout at runtime.
        .executableTarget(
            name: "CiaobotMac",
            dependencies: [
                "CiaobotWidgetData", .product(name: "Sparkle", package: "Sparkle"),
                .product(name: "FluidAudio", package: "FluidAudio"),
            ],
            exclude: ["Artwork"],
            resources: [.process("Resources")],
            linkerSettings: [
                // The hand-assembled bundle copies Sparkle.framework into
                // Contents/Frameworks; resolve it relative to the executable
                // rather than the SwiftPM build directory.
                .unsafeFlags(["-Xlinker", "-rpath", "-Xlinker", "@executable_path/../Frameworks"]),
                // `swift build` places Sparkle.framework beside the debug and
                // release executables, and the GUI launch test runs that
                // executable directly. This path is inert inside the .app.
                .unsafeFlags(["-Xlinker", "-rpath", "-Xlinker", "@executable_path"]),
            ]
        ),
        .target(name: "CiaobotWidgetData"),
        .executableTarget(
            name: "CiaobotChatWidget",
            dependencies: ["CiaobotWidgetData"],
            swiftSettings: [.unsafeFlags(["-application-extension"])],
            // SwiftPM links an executable with Swift's generated main by
            // default. Like Xcode's app-extension target, enter the system's
            // extension host loop so WidgetKit can request descriptors.
            linkerSettings: [.unsafeFlags([
                "-Xlinker", "-application_extension", "-Xlinker", "-e", "-Xlinker", "_NSExtensionMain",
            ])]
        ),
        // The Share menu extension. Like the widget, it enters the system's
        // extension host loop rather than a Swift main; the host then loads
        // the principal class its Info.plist names.
        .executableTarget(
            name: "CiaobotShareExtension",
            dependencies: ["CiaobotWidgetData"],
            swiftSettings: [.unsafeFlags(["-application-extension"])],
            linkerSettings: [.unsafeFlags([
                "-Xlinker", "-application_extension", "-Xlinker", "-e", "-Xlinker", "_NSExtensionMain",
            ])]
        ),
        .testTarget(
            name: "CiaobotMacTests",
            dependencies: ["CiaobotMac", "CiaobotWidgetData"],
            linkerSettings: [
                // The test bundle links the executable's Sparkle dependency.
                // SwiftPM keeps Sparkle.framework beside the test bundle in the
                // build products directory but does not add a runpath to it,
                // so point at that directory relative to the runner.
                .unsafeFlags(["-Xlinker", "-rpath", "-Xlinker", "@loader_path/../../.."]),
            ]
        ),
    ]
)
