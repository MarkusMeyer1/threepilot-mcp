// Photos of an object -> 3D model with Apple's Object Capture (RealityKit PhotogrammetrySession).
// macOS only. threepilot-mcp compiles this once with swiftc when it is available; it is never required.
// usage: objectcapture <photos folder> <output.usdz> <preview|reduced|medium|full|raw>
import Foundation
import RealityKit

let args = CommandLine.arguments
func say(_ s: String) { print(s); fflush(stdout) }
guard args.count >= 4 else { say("THREEPILOT_ERROR usage: objectcapture <photos folder> <output.usdz> <detail>"); exit(2) }
guard PhotogrammetrySession.isSupported else {
  say("THREEPILOT_ERROR This Mac cannot run Object Capture (it needs Apple silicon, or a GPU with 4 GB of memory and ray tracing).")
  exit(3)
}
let details: [String: PhotogrammetrySession.Request.Detail] = ["preview": .preview, "reduced": .reduced, "medium": .medium, "full": .full, "raw": .raw]
var config = PhotogrammetrySession.Configuration()
config.sampleOrdering = .unordered
config.featureSensitivity = .normal
let session: PhotogrammetrySession
do {
  session = try PhotogrammetrySession(input: URL(fileURLWithPath: args[1], isDirectory: true), configuration: config)
} catch {
  say("THREEPILOT_ERROR \(error)")
  exit(4)
}
Task {
  do {
    for try await out in session.outputs {
      switch out {
      case .requestProgress(_, let fraction): say("THREEPILOT_PROGRESS \(Int(fraction * 100))")
      case .requestComplete(_, let result): if case .modelFile(let url) = result { say("THREEPILOT_OK \(url.path)") }
      case .requestError(_, let error): say("THREEPILOT_ERROR \(error)"); exit(5)
      case .invalidSample(let id, let reason): say("THREEPILOT_SKIP \(id) \(reason)")
      case .skippedSample(let id): say("THREEPILOT_SKIP \(id)")
      case .processingCancelled: say("THREEPILOT_ERROR cancelled"); exit(6)
      case .processingComplete: exit(0)
      default: break
      }
    }
  } catch {
    say("THREEPILOT_ERROR \(error)")
    exit(7)
  }
}
do {
  try session.process(requests: [.modelFile(url: URL(fileURLWithPath: args[2]), detail: details[args[3]] ?? .reduced)])
} catch {
  say("THREEPILOT_ERROR \(error)")
  exit(8)
}
RunLoop.main.run()
