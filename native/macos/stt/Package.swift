// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "StewardSTT",
    platforms: [
        .macOS(.v14),
    ],
    products: [
        .executable(name: "steward-stt", targets: ["StewardSTT"]),
    ],
    dependencies: [
        .package(url: "https://github.com/FluidInference/FluidAudio.git", from: "0.18.5", traits: []),
        .package(url: "https://github.com/argmaxinc/WhisperKit.git", from: "1.1.1"),
    ],
    targets: [
        .executableTarget(
            name: "StewardSTT",
            dependencies: [
                .product(name: "FluidAudio", package: "FluidAudio"),
                .product(name: "WhisperKit", package: "WhisperKit"),
            ],
            swiftSettings: [
                .swiftLanguageMode(.v5),
            ]
        ),
    ]
)
