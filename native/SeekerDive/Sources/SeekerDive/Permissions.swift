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

    /// How to run SEEKER (node + bin/seeker.mjs), as `seeker dive` last wrote it; nil before the first time.
    private static func command() -> [String]? {
        guard let data = try? Data(contentsOf: Paths.companion), let json = try? JSON.parse(data),
              let cmd = json["command"]?.array?.compactMap({ $0.string }), let exe = cmd.first, !exe.isEmpty else { return nil }
        return cmd
    }

    /// `model` is the Model menu's pick ("provider:model"), or "" for SEEKER's own model.
    static func start(task: String, mode: Mode, model: String = "") -> Outcome {
        guard let cmd = command() else { return .noConfig }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: cmd[0])
        p.arguments = Array(cmd.dropFirst()) + ["dive-host", "--task", task, "--mode", mode.rawValue] + (model.isEmpty ? [] : ["--model", model])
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

    /// The Model menu's choices from `seeker dive-models`: (SEEKER's default, groups), or nil when it cannot be run.
    /// Runs off the main thread; a SEEKER that does not answer in 20 s is stopped.
    static func listModels(_ done: @escaping ((String, [ModelGroup])?) -> Void) {
        guard let cmd = command() else { return done(nil) }
        DispatchQueue.global(qos: .userInitiated).async {
            let p = Process()
            p.executableURL = URL(fileURLWithPath: cmd[0])
            p.arguments = Array(cmd.dropFirst()) + ["dive-models"]
            let out = Pipe()
            p.standardInput = FileHandle.nullDevice
            p.standardOutput = out
            p.standardError = FileHandle.nullDevice
            do { try p.run() } catch { return done(nil) }
            let timer = DispatchWorkItem { if p.isRunning { p.terminate() } }
            DispatchQueue.global().asyncAfter(deadline: .now() + 20, execute: timer)
            let data = out.fileHandleForReading.readDataToEndOfFile()
            p.waitUntilExit()
            timer.cancel()
            guard p.terminationStatus == 0, let json = try? JSON.parse(data) else { return done(nil) }
            let groups = (json["providers"]?.array ?? []).compactMap { g -> ModelGroup? in
                guard let id = g["id"]?.string else { return nil }
                let models = (g["models"]?.array ?? []).compactMap { $0.string }
                return models.isEmpty ? nil : ModelGroup(id: id, label: g["label"]?.string ?? id, local: g["local"]?.bool ?? false, models: models)
            }
            done((json["current"]?.string ?? "", groups))
        }
    }
}
