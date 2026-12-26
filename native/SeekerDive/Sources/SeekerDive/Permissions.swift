import AppKit
import ApplicationServices
import AVFoundation
import Speech
import SeekerDiveCore

struct PermissionState: Equatable {
    var screen: Bool
    var accessibility: Bool
    var microphone: Bool
    var speech: Bool

    static func current() -> PermissionState {
        PermissionState(
            screen: CGPreflightScreenCaptureAccess(),
            accessibility: AXIsProcessTrusted(),
            microphone: AVCaptureDevice.authorizationStatus(for: .audio) == .authorized,
            speech: SFSpeechRecognizer.authorizationStatus() == .authorized
        )
    }

    var json: JSON {
        ["screen": .bool(screen), "accessibility": .bool(accessibility), "microphone": .bool(microphone), "speech": .bool(speech)]
    }
}

enum Permissions {
    /// permissions.request: shows the system prompt where macOS has one, otherwise opens the right Settings pane.
    static func request(_ kind: String, completion: @escaping (Bool) -> Void) {
        switch kind {
        case "screen":
            DispatchQueue.main.async {
                if CGPreflightScreenCaptureAccess() { completion(true); return }
                let granted = CGRequestScreenCaptureAccess()
                if !granted { openSettings("Privacy_ScreenCapture") }
                completion(granted)
            }
        case "accessibility":
            DispatchQueue.main.async {
                let opts = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
                completion(AXIsProcessTrustedWithOptions(opts))
            }
        case "microphone":
            switch AVCaptureDevice.authorizationStatus(for: .audio) {
            case .authorized: completion(true)
            case .notDetermined: AVCaptureDevice.requestAccess(for: .audio) { completion($0) }
            default:
                DispatchQueue.main.async { openSettings("Privacy_Microphone") }
                completion(false)
            }
        case "speech":
            switch SFSpeechRecognizer.authorizationStatus() {
            case .authorized: completion(true)
            case .notDetermined: SFSpeechRecognizer.requestAuthorization { completion($0 == .authorized) }
            default:
                DispatchQueue.main.async { openSettings("Privacy_SpeechRecognition") }
                completion(false)
            }
        default:
            completion(false)
        }
    }

    /// Quits and opens the app again (a Screen Recording grant only takes effect in a new process).
    static func relaunch() {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/sh")
        p.arguments = ["-c", "sleep 1; /usr/bin/open \"$0\"", Bundle.main.bundlePath]
        try? p.run()
        NSApp.terminate(nil)
    }

    static func openSettings(_ anchor: String) {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?\(anchor)") {
            NSWorkspace.shared.open(url)
        }
    }
}

/// Standalone start: runs SEEKER's headless Dive host from ~/.seeker/dive/companion.json.
enum Launcher {
    enum Outcome { case started, noConfig, failed(String) }

    private static var running: Process?

    static func start(task: String, mode: Mode) -> Outcome {
        guard let data = try? Data(contentsOf: Paths.companion), let json = try? JSON.parse(data),
              let cmd = json["command"]?.array?.compactMap({ $0.string }), let exe = cmd.first, !exe.isEmpty else {
            return .noConfig
        }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: exe)
        p.arguments = Array(cmd.dropFirst()) + ["dive-host", "--task", task, "--mode", mode.rawValue]
        p.standardInput = FileHandle.nullDevice
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        do {
            try p.run()
            running = p
            return .started
        } catch {
            return .failed(error.localizedDescription)
        }
    }
}
