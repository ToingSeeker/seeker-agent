// swift-tools-version:5.9
import PackageDescription

let package = Package(
    name: "SeekerDive",
    platforms: [.macOS(.v13)],
    products: [
        .executable(name: "SeekerDive", targets: ["SeekerDive"]),
        .library(name: "SeekerDiveCore", targets: ["SeekerDiveCore"]),
    ],
    targets: [
        .target(name: "SeekerDiveCore", path: "Sources/SeekerDiveCore"),
        .executableTarget(
            name: "SeekerDive",
            dependencies: ["SeekerDiveCore"],
            path: "Sources/SeekerDive",
            linkerSettings: [
                .linkedFramework("ScreenCaptureKit"),
                .linkedFramework("Speech"),
                .linkedFramework("AVFoundation"),
                .linkedFramework("Carbon"),
            ]
        ),
        .testTarget(name: "SeekerDiveCoreTests", dependencies: ["SeekerDiveCore"], path: "Tests/SeekerDiveCoreTests"),
    ]
)
