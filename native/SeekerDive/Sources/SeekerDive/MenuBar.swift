import AppKit
import SwiftUI
import SeekerDiveCore

/// The menu bar item and its popover (UX-01/03).
final class MenuBarController: NSObject, NSPopoverDelegate {
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    private let popover = NSPopover()
    private unowned let companion: Companion

    init(companion: Companion) {
        self.companion = companion
        super.init()
        if let b = item.button {
            b.image = Robot.templateImage()
            b.target = self
            b.action = #selector(toggle)
            b.setAccessibilityLabel("Seeker Dive")
        }
        popover.behavior = .transient
        popover.animates = true
        popover.delegate = self
        popover.contentViewController = NSHostingController(rootView: PopoverView(companion: companion, close: { [weak self] in self?.popover.performClose(nil) })
            .environmentObject(companion.model))
    }

    func showPopover() {
        if !popover.isShown { toggle() }
    }

    @objc private func toggle() {
        if popover.isShown {
            popover.performClose(nil)
        } else if let b = item.button {
            companion.model.displays = DisplayInfo.all()
            companion.refreshModels()
            popover.show(relativeTo: b.bounds, of: b, preferredEdge: .minY)
            popover.contentViewController?.view.window?.makeKey()
        }
    }
}

struct PopoverView: View {
    let companion: Companion
    let close: () -> Void
    @EnvironmentObject var model: AppModel
    @State private var task = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 12) {
                RobotView(size: 40, lit: model.sessionActive && !model.status.isIdle)
                VStack(alignment: .leading, spacing: 3) {
                    Text("Seeker Dive").font(.system(size: 17, weight: .semibold)).foregroundColor(Theme.text)
                    HStack(spacing: 6) {
                        StateDot(color: model.paused ? Theme.warning : (model.connected ? model.status.toneColor : Theme.secondary))
                        Text(statusLine).font(.system(size: 12)).foregroundColor(Theme.secondary).lineLimit(1)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
            Divider().background(Theme.stroke)
            Button {
                close()
                if !task.isEmpty { companion.submit(task); task = "" }
                companion.panel.show(focusComposer: true)
            } label: {
                Label(model.sessionActive ? "Show Dive" : "Start Dive", systemImage: "play.fill").frame(maxWidth: .infinity)
            }
            .buttonStyle(AmberButtonStyle())
            .accessibilityHint("Opens the command center")
            if let n = model.notice {
                Text(n).font(.system(size: 11)).foregroundColor(Theme.warning).fixedSize(horizontal: false, vertical: true)
            }
            if model.sessionActive {
                Button { companion.userStop(source: "menu") } label: { Label("Stop", systemImage: "stop.fill").frame(maxWidth: .infinity) }
                    .buttonStyle(StopButtonStyle(filled: false))
            }

            section("Mode") {
                Segmented(items: Mode.allCases.map { ($0, $0.title) }, selection: Binding(get: { model.mode }, set: { companion.userMode($0) }), label: "Mode")
            }
            section("Screen") {
                Picker("Screen", selection: Binding(get: { model.selectedDisplay }, set: {
                    model.selectedDisplay = $0
                    companion.selectedDisplay.set($0)
                })) {
                    ForEach(model.displays, id: \.id) { d in
                        Text(d.main ? "\(d.name) (main)" : d.name).tag(d.id)
                    }
                }
                .labelsHidden()
                .accessibilityLabel("Screen to capture")
            }
            section("Input") {
                HStack(spacing: 8) {
                    Image(systemName: "mic").foregroundColor(Theme.secondary).accessibilityHidden(true)
                    TextField("Text or voice", text: $task)
                        .textFieldStyle(.plain)
                        .onSubmit {
                            let t = task
                            task = ""
                            close()
                            companion.panel.show()
                            companion.submit(t)
                        }
                        .accessibilityLabel("Task for Seeker Dive")
                }
                .padding(8)
                .background(RoundedRectangle(cornerRadius: Theme.controlRadius).fill(Theme.elevated))
            }
            section("Model") {
                if model.sessionActive {
                    // A running dive keeps its model; the pick applies to the next one started here.
                    modelRow(runningModel, model.config.provider, chevron: false)
                        .accessibilityElement(children: .combine)
                        .accessibilityLabel("Model: \(runningModel)")
                } else {
                    Menu {
                        Button { model.pickedModel = "" } label: {
                            checked(model.modelDefault.isEmpty ? "SEEKER's model" : "SEEKER's model (\(model.modelDefault))", model.pickedModel.isEmpty)
                        }
                        ForEach(model.modelGroups) { g in
                            Menu(g.local ? "\(g.label) · local" : g.label) {
                                ForEach(g.models, id: \.self) { name in
                                    let ref = "\(g.id):\(name)"
                                    Button { model.pickedModel = ref } label: {
                                        checked(name, model.pickedModel == ref)
                                    }
                                }
                            }
                        }
                        Divider()
                        Button(model.modelsLoading ? "Loading models…" : "Refresh list") { companion.refreshModels(force: true) }
                            .disabled(model.modelsLoading)
                    } label: {
                        modelRow(pickedTitle.0, pickedTitle.1, chevron: true)
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .accessibilityLabel("Model for the next dive: \(pickedTitle.0)")
                }
            }
            Divider().background(Theme.stroke)
            VStack(alignment: .leading, spacing: 2) {
                menuRow("Settings…", "gearshape") { close(); WindowManager.shared.showSettings() }
                menuRow("Inspector…", "list.bullet.rectangle") { close(); WindowManager.shared.showInspector() }
                menuRow("Permissions…", "lock.shield") { close(); WindowManager.shared.showOnboarding() }
                menuRow("Quit Seeker Dive", "power") { NSApp.terminate(nil) }
            }
        }
        .padding(16)
        .frame(width: 300)
        .background(Theme.base)
        .preferredColorScheme(.dark)
    }

    @ViewBuilder private func checked(_ title: String, _ on: Bool) -> some View {
        if on { Label(title, systemImage: "checkmark") } else { Text(title) }
    }

    private var runningModel: String {
        model.config.model.isEmpty ? (model.status.model.isEmpty ? "Set in SEEKER" : model.status.model) : model.config.model
    }

    /// (model, provider) shown for the pick; SEEKER's own default when nothing is picked.
    private var pickedTitle: (String, String) {
        let ref = model.pickedModel.isEmpty ? model.modelDefault : model.pickedModel
        guard let i = ref.firstIndex(of: ":") else { return ("SEEKER's model", "") }
        let provider = String(ref[..<i])
        let label = model.modelGroups.first { $0.id == provider }?.label ?? provider
        return (String(ref[ref.index(after: i)...]), model.pickedModel.isEmpty ? "\(label) · default" : label)
    }

    private func modelRow(_ name: String, _ provider: String, chevron: Bool) -> some View {
        HStack {
            Text(name).foregroundColor(Theme.text).lineLimit(1)
            Spacer()
            if !provider.isEmpty { Text(provider).foregroundColor(Theme.secondary).lineLimit(1) }
            if chevron { Image(systemName: "chevron.up.chevron.down").foregroundColor(Theme.secondary).font(.system(size: 10)) }
        }
        .font(.system(size: 13))
        .padding(8)
        .frame(maxWidth: .infinity)
        .background(RoundedRectangle(cornerRadius: Theme.controlRadius).fill(Theme.elevated))
        .contentShape(Rectangle())
    }

    private var statusLine: String {
        if model.paused { return "Paused" }
        if !model.connected { return "Not connected to SEEKER" }
        return model.sessionActive ? model.status.text : "Ready"
    }

    private func section<C: View>(_ title: String, @ViewBuilder _ content: () -> C) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title).font(.system(size: 12, weight: .medium)).foregroundColor(Theme.secondary)
            content()
        }
    }

    private func menuRow(_ title: String, _ icon: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: icon).font(.system(size: 13)).foregroundColor(Theme.text)
                .frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 4).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}
