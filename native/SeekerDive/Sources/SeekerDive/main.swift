import AppKit
import SeekerDiveCore

let arguments = CommandLine.arguments

if arguments.contains("--selftest") {
    let out: JSON = [
        "companionVersion": .string(companionVersion),
        "protocolVersion": .num(protocolVersion),
        "capabilities": Companion.capabilities(),
        "permissions": PermissionState.current().json,
        "displays": .array(DisplayInfo.all().map { $0.json }),
    ]
    FileHandle.standardOutput.write(Envelope.line(out))
    exit(0)
}

if let i = arguments.firstIndex(of: "--write-iconset"), i + 1 < arguments.count {
    do {
        try Robot.writeIconset(to: URL(fileURLWithPath: arguments[i + 1]))
        exit(0)
    } catch {
        FileHandle.standardError.write(Data("Could not write the iconset: \(error)\n".utf8))
        exit(1)
    }
}

if arguments.contains("--help") || arguments.contains("-h") {
    print("""
    Seeker Dive \(companionVersion) — the macOS companion for SEEKER's Dive.
      --selftest   print capabilities, permissions and displays as one JSON line, then exit
      --fixture    also open the "Dive Fixture" test window
      --write-iconset <dir>   write the app icon PNGs into <dir> (used by build.sh), then exit
    """)
    exit(0)
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    var menuBar: MenuBarController?
    private var signalSources: [DispatchSourceSignal] = []

    func applicationDidFinishLaunching(_ notification: Notification) {
        let companion = Companion.shared
        do {
            try companion.start()
        } catch {
            FileHandle.standardError.write(Data("Seeker Dive could not start: \(error)\n".utf8))
            let alert = NSAlert()
            alert.messageText = "Seeker Dive could not start"
            alert.informativeText = "\(error)"
            alert.runModal()
            exit(1)
        }
        menuBar = MenuBarController(companion: companion)
        for sig in [SIGTERM, SIGINT] {
            signal(sig, SIG_IGN)
            let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            src.setEventHandler { NSApp.terminate(nil) }
            src.resume()
            signalSources.append(src)
        }
        if arguments.contains("--fixture") {
            FixtureWindow.open()
        } else {
            let p = PermissionState.current()
            if !p.screen || !p.accessibility { WindowManager.shared.showOnboarding() }
        }
        // Development aid: SEEKER_DIVE_OPEN=inspector,settings,onboarding,popover,panel opens those at launch.
        for name in (ProcessInfo.processInfo.environment["SEEKER_DIVE_OPEN"] ?? "").split(separator: ",") {
            switch name {
            case "inspector", "performance": WindowManager.shared.showInspector()
            case "settings": WindowManager.shared.showSettings()
            case "onboarding": WindowManager.shared.showOnboarding()
            case "popover": DispatchQueue.main.asyncAfter(deadline: .now() + 1) { NSApp.activate(ignoringOtherApps: true); self.menuBar?.showPopover() }
            case "panel": companion.panel.show()
            default: break
            }
        }
        FileHandle.standardError.write(Data("Seeker Dive \(companionVersion) listening on \(Paths.socket.path) (pid \(getpid()))\n".utf8))
    }

    func applicationWillTerminate(_ notification: Notification) {
        Companion.shared.shutdown()
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
