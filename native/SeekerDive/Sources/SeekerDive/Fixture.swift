import AppKit
import SwiftUI

/// "Dive Fixture": a safe window to benchmark against (PRD V1-09). Nothing here leaves the window.
final class FixtureWindow {
    static var shared: FixtureWindow?
    let window: NSWindow

    init() {
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 620, height: 720), styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "Dive Fixture"
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: FixtureView())
        window.center()
        window.setAccessibilityLabel("Dive Fixture")
    }

    static func open() {
        let f = shared ?? FixtureWindow()
        shared = f
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
        f.window.makeKeyAndOrderFront(nil)
        // Keep the fixture in captured frames even though the rest of this app is excluded.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { Companion.shared.capture.refreshFilter() }
    }
}

struct FixtureView: View {
    @State private var field = ""
    @State private var notes = "Notes go here."
    @State private var bold = false
    @State private var panelOpen = false
    @State private var sent = false
    @State private var rows = ["Draft: Quarterly plan", "Draft: Team update", "Draft: Travel notes"]
    @State private var delayedResult: String?
    @State private var waiting = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Dive Fixture").font(.system(size: 22, weight: bold ? .heavy : .semibold))
                .accessibilityAddTraits(.isHeader)
                .accessibilityLabel("Dive Fixture heading")
            TextField("Type here", text: $field)
                .textFieldStyle(.roundedBorder)
                .accessibilityLabel("Fixture text field")
            TextEditor(text: $notes)
                .font(.system(size: 13, weight: bold ? .bold : .regular))
                .frame(height: 80)
                .overlay(RoundedRectangle(cornerRadius: 4).stroke(Color.secondary.opacity(0.4)))
                .accessibilityLabel("Fixture notes")
            HStack {
                Button("Bold") { bold.toggle() }.accessibilityLabel("Bold")
                Button("Open Panel") { panelOpen.toggle() }.accessibilityLabel("Open Panel")
                Button("Send") { sent = true }.accessibilityLabel("Send")
                Button("Delete") { if !rows.isEmpty { rows.removeLast() } }.accessibilityLabel("Delete")
                Button(waiting ? "Working…" : "Delayed Result") {
                    waiting = true
                    delayedResult = nil
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) {
                        waiting = false
                        delayedResult = "Result ready"
                    }
                }
                .accessibilityLabel("Delayed Result")
            }
            HStack(spacing: 16) {
                if sent { Text("Sent").foregroundColor(.green).accessibilityLabel("Sent (nothing was sent)") }
                if let r = delayedResult { Text(r).accessibilityLabel("Delayed result: \(r)") }
                if bold { Text("Bold on").accessibilityLabel("Bold is on") }
            }
            .frame(height: 18)
            if panelOpen {
                GroupBox("Panel") {
                    Text("This panel opened.").frame(maxWidth: .infinity, alignment: .leading)
                }
                .accessibilityLabel("Fixture panel")
            }
            ForEach(rows, id: \.self) { r in
                Text(r).font(.system(size: 12)).accessibilityLabel("Fake row: \(r)")
            }
            List(1...50, id: \.self) { i in
                Text(i == 37 ? "Target 37" : "Row \(i)")
                    .fontWeight(i == 37 ? .bold : .regular)
                    .accessibilityLabel(i == 37 ? "Target 37" : "Row \(i)")
            }
            .frame(minHeight: 200)
            .accessibilityLabel("Fixture list")
        }
        .padding(18)
    }
}
