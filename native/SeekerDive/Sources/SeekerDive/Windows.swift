import AppKit
import Charts
import SwiftUI
import SeekerDiveCore

/// Opens the app's ordinary windows (inspector, settings, onboarding) once each.
final class WindowManager {
    static let shared = WindowManager()
    private var windows: [String: NSWindow] = [:]

    func show<V: View>(_ key: String, title: String, size: NSSize, @ViewBuilder content: () -> V) {
        if let w = windows[key] {
            NSApp.activate(ignoringOtherApps: true)
            w.makeKeyAndOrderFront(nil)
            return
        }
        let w = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.titled, .closable, .miniaturizable, .resizable],
                         backing: .buffered, defer: false)
        w.title = title
        w.isReleasedWhenClosed = false
        w.appearance = NSAppearance(named: .darkAqua)
        w.backgroundColor = NSColor(hex: 0x181A1E)
        w.contentView = NSHostingView(rootView: content().environmentObject(AppModel.shared).preferredColorScheme(.dark))
        w.center()
        windows[key] = w
        NSApp.activate(ignoringOtherApps: true)
        w.makeKeyAndOrderFront(nil)
    }

    func showInspector() {
        show("inspector", title: "Dive Inspector", size: NSSize(width: 640, height: 600)) { InspectorView(companion: Companion.shared) }
    }

    func showSettings() {
        show("settings", title: "Seeker Dive Settings", size: NSSize(width: 480, height: 420)) { SettingsView(companion: Companion.shared) }
    }

    func showOnboarding() {
        show("onboarding", title: "Welcome to Seeker Dive", size: NSSize(width: 520, height: 500)) { OnboardingView() }
    }
}

// MARK: - Inspector (UX-09)

struct InspectorView: View {
    let companion: Companion
    @EnvironmentObject var model: AppModel
    @State private var tab = ProcessInfo.processInfo.environment["SEEKER_DIVE_OPEN"]?.contains("performance") == true ? 1 : 0

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            Segmented(items: [(0, "Activity"), (1, "Performance")], selection: $tab, label: "Inspector tab")
                .frame(width: 320)
                .frame(maxWidth: .infinity)
            if tab == 0 { activity } else { performance }
            Spacer(minLength: 0)
            HStack {
                Label(model.status.provider.isEmpty ? (model.config.provider.isEmpty ? "No provider yet" : model.config.provider) : model.status.provider, systemImage: "cpu")
                    .font(.system(size: 12)).foregroundColor(Theme.secondary)
                Spacer()
                Button("End session") { companion.userStop(source: "panel") }
                    .buttonStyle(StopButtonStyle(filled: false))
                    .disabled(!model.sessionActive)
                    .accessibilityHint("Stops SEEKER and ends the Dive session")
            }
        }
        .padding(20)
        .frame(minWidth: 560, minHeight: 520)
        .background(Theme.base)
    }

    private var activity: some View {
        Group {
            if model.timeline.isEmpty {
                Text(model.connected ? "No activity yet in this session." : "SEEKER is not connected. Activity appears here during a Dive.")
                    .font(.system(size: 13)).foregroundColor(Theme.secondary)
                    .frame(maxWidth: .infinity, minHeight: 120)
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 6) {
                            ForEach(model.timeline) { item in
                                HStack(spacing: 12) {
                                    Image(systemName: item.symbol).foregroundColor(item.kind == "error" ? Theme.destructive : Theme.amber).frame(width: 18)
                                        .accessibilityHidden(true)
                                    Text(item.text).font(.system(size: 13)).foregroundColor(Theme.text).lineLimit(3)
                                    Spacer()
                                    Text(item.timeText).font(Theme.mono(11)).foregroundColor(Theme.secondary)
                                }
                                .padding(.horizontal, 12).padding(.vertical, 8)
                                .background(RoundedRectangle(cornerRadius: Theme.controlRadius).fill(Theme.elevated))
                                .accessibilityElement(children: .combine)
                                .accessibilityLabel("\(item.kind): \(item.text), \(item.timeText)")
                                .id(item.id)
                            }
                        }
                    }
                    .onChange(of: model.timeline.count) { _ in
                        if let last = model.timeline.last { proxy.scrollTo(last.id, anchor: .bottom) }
                    }
                }
            }
        }
    }

    private var performance: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("Performance").font(.system(size: 16, weight: .semibold)).foregroundColor(Theme.text)
                Spacer()
                Text("P50 of this session, from SEEKER").font(.system(size: 11)).foregroundColor(Theme.secondary)
            }
            let m = model.latestMetrics
            HStack(spacing: 10) {
                tile("Capture", m?.capture)
                tile("Input", m?.input)
                tile("Model", m?.model)
                tile("Verify", m?.verify)
                tile("AX", m?.ax)
            }
            if model.metrics.isEmpty {
                Text("No timings yet. They arrive from SEEKER during a session.")
                    .font(.system(size: 12)).foregroundColor(Theme.secondary)
            } else {
                Text("Latency (ms)").font(.system(size: 12)).foregroundColor(Theme.secondary)
                Chart {
                    ForEach(model.metrics) { s in
                        ForEach(series(s), id: \.0) { name, v in
                            LineMark(x: .value("Sample", s.index), y: .value("ms", v))
                                .foregroundStyle(by: .value("Span", name))
                                .symbol(by: .value("Span", name))
                        }
                    }
                }
                .chartForegroundStyleScale(["Capture": Theme.cyan, "Input": Theme.success, "Model": Theme.amber, "Verify": Theme.warning, "AX": Theme.secondary])
                .frame(height: 200)
                .accessibilityLabel("Latency chart of capture, input, model, verify and accessibility timings")
            }
            HStack(spacing: 8) {
                Text("Capture").font(.system(size: 12)).foregroundColor(Theme.secondary)
                StateDot(color: model.captureRunning ? Theme.success : Theme.secondary)
                Text(model.captureRunning ? "Live" : "Off").font(.system(size: 12, weight: .medium)).foregroundColor(model.captureRunning ? Theme.success : Theme.secondary)
            }
            .accessibilityElement(children: .combine)
        }
    }

    private func series(_ s: MetricsSample) -> [(String, Double)] {
        [("Capture", s.capture), ("Input", s.input), ("Model", s.model), ("Verify", s.verify), ("AX", s.ax)].compactMap { n, v in v.map { (n, $0) } }
    }

    private func tile(_ name: String, _ v: Double?) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(name).font(.system(size: 12)).foregroundColor(Theme.secondary)
            HStack(alignment: .firstTextBaseline, spacing: 2) {
                Text(v.map { String(Int($0.rounded())) } ?? "—").font(Theme.mono(20, .semibold)).foregroundColor(Theme.text)
                Text("ms").font(Theme.mono(11)).foregroundColor(Theme.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(10)
        .background(RoundedRectangle(cornerRadius: Theme.controlRadius).fill(Theme.elevated))
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(name): \(v.map { "\(Int($0.rounded())) milliseconds" } ?? "no data")")
    }
}

// MARK: - Settings (UX-10)

struct SettingsView: View {
    let companion: Companion
    @EnvironmentObject var model: AppModel

    var body: some View {
        Form {
            Section {
                Toggle("Reduce motion in the overlay", isOn: Binding(get: { model.reduceMotion }, set: {
                    model.reduceMotion = $0
                    UserDefaults.standard.set($0, forKey: "reduceMotion")
                }))
                HStack {
                    Text("Command center position")
                    Spacer()
                    Button("Reset") { companion.panel.resetPosition() }
                }
                HStack {
                    Text("Stop hotkey")
                    Spacer()
                    Text(StopHotKey.display).font(Theme.mono(13)).foregroundColor(Theme.secondary)
                }
            } header: { Text("Display") }
            Section {
                row("Provider", model.config.provider.isEmpty ? "—" : model.config.provider)
                row("Model", model.config.model.isEmpty ? "—" : model.config.model)
                row("Local only", model.config.local ? "Yes" : "No")
                if !model.config.models.isEmpty { row("Available", model.config.models.joined(separator: ", ")) }
                Text("Engine, provider and model are set in SEEKER (`/model` and `/config` in SEEKER). They are shown here read-only.")
                    .font(.system(size: 11)).foregroundColor(Theme.secondary)
            } header: { Text("SEEKER") }
            Section {
                Button("Permissions…") { WindowManager.shared.showOnboarding() }
            }
        }
        .formStyle(.grouped)
        .frame(minWidth: 440, minHeight: 380)
    }

    private func row(_ k: String, _ v: String) -> some View {
        HStack { Text(k); Spacer(); Text(v).foregroundColor(Theme.secondary).multilineTextAlignment(.trailing) }
            .accessibilityElement(children: .combine)
    }
}

// MARK: - Onboarding (UX-02)

struct OnboardingView: View {
    @EnvironmentObject var model: AppModel

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 12) {
                RobotView(size: 44)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Seeker Dive needs a few permissions").font(.system(size: 17, weight: .semibold)).foregroundColor(Theme.text)
                    Text("Each one is used only during a Dive session you start.").font(.system(size: 12)).foregroundColor(Theme.secondary)
                }
            }
            perm("Screen Recording", "See the selected display while a session runs. Frames stay in memory.", granted: model.permissions.screen, kind: "screen")
            perm("Accessibility", "Read the front window's controls and post the clicks and keys you allow.", granted: model.permissions.accessibility, kind: "accessibility")
            perm("Microphone (optional)", "Hear spoken instructions when you turn the mic on. Audio is never saved.", granted: model.permissions.microphone, kind: "microphone")
            perm("Speech Recognition (optional)", "Turn speech into text, on this Mac when supported.", granted: model.permissions.speech, kind: "speech")
            Label("When SEEKER uses a cloud model, screenshots and your words are sent to that provider. Local models keep them on this Mac.",
                  systemImage: "icloud.and.arrow.up")
                .font(.system(size: 12)).foregroundColor(Theme.cyan)
                .fixedSize(horizontal: false, vertical: true)
            HStack(alignment: .center, spacing: 12) {
                Text("After granting Screen Recording, macOS only applies it once Seeker Dive is reopened.")
                    .font(.system(size: 11)).foregroundColor(Theme.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                Spacer()
                if !model.permissions.screen {
                    Button("Reopen Seeker Dive") { Permissions.relaunch() }
                        .buttonStyle(AmberButtonStyle(prominent: false))
                        .accessibilityHint("Quits and opens Seeker Dive again so a new permission takes effect")
                }
            }
        }
        .padding(22)
        .frame(width: 520)
        .background(Theme.base)
        // Re-read while the window is open: the grants are switched in System Settings, outside this app.
        .onReceive(Timer.publish(every: 1, on: .main, in: .common).autoconnect()) { _ in refresh() }
        .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in refresh() }
    }

    private func refresh() {
        let now = PermissionState.current()
        if now != model.permissions { model.permissions = now }
    }

    private func perm(_ name: String, _ why: String, granted: Bool, kind: String) -> some View {
        HStack(alignment: .center, spacing: 12) {
            Image(systemName: granted ? "checkmark.circle.fill" : "circle.dashed")
                .foregroundColor(granted ? Theme.success : Theme.warning).font(.system(size: 18))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(name).font(.system(size: 13, weight: .semibold)).foregroundColor(Theme.text)
                Text(why).font(.system(size: 11)).foregroundColor(Theme.secondary).fixedSize(horizontal: false, vertical: true)
            }
            Spacer()
            if granted {
                Text("Granted").font(.system(size: 12, weight: .medium)).foregroundColor(Theme.success)
            } else {
                Button("Allow…") { Permissions.request(kind) { _ in DispatchQueue.main.async { model.permissions = PermissionState.current() } } }
                    .buttonStyle(AmberButtonStyle())
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: Theme.controlRadius).fill(Theme.elevated))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("\(name): \(granted ? "granted" : "not granted")")
    }
}
