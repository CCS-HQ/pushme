// swift-tools-version: 5.9
import PackageDescription

let package = Package(
  name: "pushme-macos-ax",
  platforms: [
    .macOS(.v13)
  ],
  products: [
    .executable(name: "pushme-macos-ax", targets: ["pushme-macos-ax"])
  ],
  targets: [
    .executableTarget(
      name: "pushme-macos-ax",
      path: "Sources/pushme-macos-ax"
    )
  ]
)
