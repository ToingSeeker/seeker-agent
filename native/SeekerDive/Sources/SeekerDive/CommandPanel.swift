import AppKit
import SwiftUI
import SeekerDiveCore

/// A panel that can take keyboard focus without activating the app (the composer), and only when asked to.
final class FloatingPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

/// The floating command center (UX-03/04/07).
final class CommandPanelController {
    let panel: FloatingPanel
    private unowned let companion: Companion
    static let width: CGFloat = 400
    private static let frameKey = "commandPanelOrigin"

    init(companion: Companion) {
        self.companion = companion
        panel = FloatingPanel(contentRect: NSRect(x: 0, y: 0, width: Self.width, height: 180),
                              styleMask: [.nonactivatingPanel, .borderless, .fullSizeContentView], backing: .buffered, defer: true)
        panel.isFloatingPanel = true
        panel.level = .floating
        panel.becomesKeyOnlyIfNeeded = true
        panel.hidesOnDeactivate = false
        panel.isMovableByWindowBackground = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.sharingType = privateSharing
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = true
        panel.title = "Seeker Dive"
        panel.setAccessibilityLabel("Seeker Dive command center")
        // A hosting *controller*, so the window follows the SwiftUI content's size as rows appear (transcript,
        // notice, paused banner). `.preferredContentSize` on a bare NSHostingView has no controller to update,
        // which left the window at its first height and clipped the header and footer.
        let host = NSHostingController(rootView: CommandCenterView(companion: companion).environmentObject(companion.model))
        host.sizingOptions = [.preferredContentSize]
        panel.contentViewController = host
        if let view = panel.contentView {
            view.wantsLayer = true
            view.layer?.backgroundColor = .clear
        }
        NotificationCenter.default.addObserver(forName: NSWindow.didMoveNotification, object: panel, queue: .main) { [weak self] _ in
            guard let self else { return }
            UserDefaults.standard.set(NSStringFromPoint(self.panel.frame.origin), forKey: Self.frameKey)
        }
    }

    func show(focusComposer: Bool = false) {
        if !panel.isVisible { position() }
        panel.orderFrontRegardless()
        if focusComposer {
            panel.makeKey()
            NotificationCenter.default.post(name: .focusComposer, object: nil)
        }
    }

    func hide() { panel.orderOut(nil) }

    func resetPosition() {
        UserDefaults.standard.removeObject(forKey: Self.frameKey)
        position()
    }

    private func position() {
        if let s = UserDefaults.standard.string(forKey: Self.frameKey) {
            let p = NSPointFromString(s)
            if NSScreen.screens.contains(where: { $0.visibleFrame.contains(NSPoint(x: p.x + 20, y: p.y + 20)) }) {
                panel.setFrameOrigin(p)
                return
            }
        }
        guard let screen = NSScreen.main else { return }
        let f = screen.visibleFrame
        panel.setFrameOrigin(NSPoint(x: f.midX - Self.width / 2, y: f.minY + 24))
    }
}

extension Notification.Name {
    static let focusComposer = Notification.Name("dev.seeker.dive.focusComposer")
}

struct CommandCenterView: View {
    let companion: Companion
    @EnvironmentObject var model: AppModel
    @FocusState private var composerFocused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            header
            activity
            if model.paused { pausedBanner }
            if let n = model.notice {
                Text(n).font(.system(size: 12)).foregroundColor(Theme.warning)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityLabel("Notice: \(n)")
            }
            composer
            footer
        }
        .padding(14)
        .frame(width: CommandPanelController.width)
        .background(RoundedRectangle(cornerRadius: Theme.panelRadius).fill(Theme.base))
        .overlay(RoundedRectangle(cornerRadius: Theme.panelRadius).stroke(Theme.stroke))
        .preferredColorScheme(.dark)
        .onReceive(NotificationCenter.default.publisher(for: .focusComposer)) { _ in composerFocused = true }
    }

    private var header: some View {
        HStack(spacing: 10) {
            RobotView(size: 30, lit: !model.status.isIdle && model.sessionActive)
            Text("Seeker Dive").font(.system(size: 15, weight: .semibold)).foregroundColor(Theme.text)
            HStack(spacing: 6) {
                StateDot(color: model.paused ? Theme.warning : model.status.toneColor)
                Text(model.paused ? "Paused" : (model.connected ? model.status.stateLabel : "Not connected"))
                    .font(.system(size: 12)).foregroundColor(Theme.secondary)
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel("State: \(model.paused ? "Paused" : model.status.stateLabel)")
            Spacer()
            if model.captureRunning {
                Label("Live", systemImage: "record.circle")
                    .font(.system(size: 11, weight: .medium)).foregroundColor(Theme.cyan)
                    .accessibilityLabel("Screen capture is live")
            }
            Button { companion.panel.hide() } label: {
                Image(systemName: "minus").font(.system(size: 12, weight: .semibold)).foregroundColor(Theme.secondary)
                    .frame(width: 22, height: 22)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Hide command center")
        }
    }

    private var activity: some View {
        HStack(spacing: 10) {
            Image(systemName: model.listening ? "waveform" : "sparkle")
                .foregroundColor(Theme.amber).font(.system(size: 13))
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(model.status.text).font(.system(size: 13)).foregroundColor(Theme.text).lineLimit(2)
                if !model.transcript.isEmpty {
                    Text(model.transcript)
                        .font(.system(size: 12, weight: model.transcriptFinal ? .regular : .light))
                        .italic(!model.transcriptFinal)
                        .foregroundColor(Theme.secondary).lineLimit(2)
                        .accessibilityLabel(model.transcriptFinal ? "You said: \(model.transcript)" : "Hearing: \(model.transcript)")
                }
            }
            .accessibilityElement(children: .combine)
            Spacer(minLength: 4)
            if model.listening { Waveform(levels: model.levels, animate: !model.effectiveReduceMotion) }
        }
        .padding(.horizontal, 10).padding(.vertical, 8)
        .background(RoundedRectangle(cornerRadius: Theme.controlRadius).fill(Theme.elevated))
    }

    private var pausedBanner: some View {
        VStack(spacing: 8) {
            Label(model.pauseReason.map { "Paused — \($0)" } ?? "Paused", systemImage: "pause.circle.fill")
                .font(.system(size: 13, weight: .semibold)).foregroundColor(Theme.warning)
            Text("Nothing more runs until you resume. Pending actions were dropped.")
                .font(.system(size: 11)).foregroundColor(Theme.secondary).multilineTextAlignment(.center)
            HStack(spacing: 10) {
                Button("Resume") { companion.userResume() }.buttonStyle(AmberButtonStyle())
                    .accessibilityHint("Lets SEEKER continue")
                Button { companion.userStop(source: "panel") } label: { Label("Stop", systemImage: "stop.fill") }
                    .buttonStyle(StopButtonStyle(filled: false))
            }
        }
        .frame(maxWidth: .infinity)
        .padding(10)
        .background(RoundedRectangle(cornerRadius: Theme.controlRadius).fill(Theme.warning.opacity(0.08)))
        .overlay(RoundedRectangle(cornerRadius: Theme.controlRadius).stroke(Theme.warning.opacity(0.35)))
        .accessibilityElement(children: .contain)
    }

    private var composer: some View {
        HStack(spacing: 8) {
            TextField("Steer or ask anything…", text: $model.composerText)
                .textFieldStyle(.plain)
                .font(.system(size: 13))
                .foregroundColor(Theme.text)
                .focused($composerFocused)
                .onSubmit { companion.submit(model.composerText) }
                .accessibilityLabel(model.status.isIdle ? "Ask Seeker Dive" : "Steer Seeker Dive")
                .accessibilityHint("Press Return to send")
            Button { companion.toggleListening() } label: {
                Image(systemName: model.listening ? "mic.fill" : "mic")
                    .foregroundColor(model.listening ? Theme.amber : Theme.secondary)
                    .frame(width: 24, height: 24)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(model.listening ? "Stop listening" : "Start listening")
            Button { companion.submit(model.composerText) } label: {
                Image(systemName: "arrow.up.circle.fill").font(.system(size: 18))
                    .foregroundColor(model.composerText.isEmpty ? Theme.secondary : Theme.amber)
            }
            .buttonStyle(.plain)
            .disabled(model.composerText.isEmpty)
            .accessibilityLabel(model.status.isIdle ? "Send task" : "Send steer")
        }
        .padding(.horizontal, 10).padding(.vertical, 7)
        .background(RoundedRectangle(cornerRadius: Theme.controlRadius).fill(Theme.elevated))
        .overlay(RoundedRectangle(cornerRadius: Theme.controlRadius).stroke(composerFocused ? Theme.amber.opacity(0.6) : Theme.stroke))
    }

    private var footer: some View {
        HStack(spacing: 10) {
            Segmented(items: Mode.allCases.map { ($0, $0.title) }, selection: Binding(get: { model.mode }, set: { companion.userMode($0) }), label: "Mode")
                .frame(width: 200)
            Spacer()
            Button {
                if model.paused { companion.userResume() } else { companion.userPause() }
            } label: {
                Image(systemName: model.paused ? "play.fill" : "pause.fill").frame(width: 16)
            }
            .buttonStyle(AmberButtonStyle(prominent: false))
            .disabled(!model.sessionActive)
            .accessibilityLabel(model.paused ? "Resume" : "Pause")
            Button { companion.userStop(source: "panel") } label: { Label("Stop", systemImage: "stop.fill") }
                .buttonStyle(StopButtonStyle())
                .accessibilityLabel("Stop")
                .accessibilityHint("Stops SEEKER at once")
        }
    }
}

struct Waveform: View {
    let levels: [Double]
    let animate: Bool
    var body: some View {
        HStack(alignment: .center, spacing: 2) {
            ForEach(Array(levels.suffix(18).enumerated()), id: \.offset) { _, v in
                Capsule().fill(Theme.amber).frame(width: 2, height: 3 + 16 * v)
            }
        }
        .frame(height: 20)
        .animation(animate ? .linear(duration: 0.1) : nil, value: levels)
        .accessibilityLabel("Listening")
    }
}
