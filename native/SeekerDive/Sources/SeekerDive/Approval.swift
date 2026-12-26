import AppKit
import SwiftUI
import SeekerDiveCore

final class ApprovalPanel: NSPanel {
    var onEscape: (() -> Void)?
    override var canBecomeKey: Bool { true }
    override func cancelOperation(_ sender: Any?) { onEscape?() }
}

/// The approval card (UX-06): Approve is never the default; Escape denies.
final class ApprovalController {
    private unowned let companion: Companion
    private var panel: ApprovalPanel?
    private var current: ApprovalInfo?
    private var ttlWork: DispatchWorkItem?

    init(companion: Companion) { self.companion = companion }

    func show(_ info: ApprovalInfo, ttlMs: Int?) {
        dismiss()
        current = info
        let p = ApprovalPanel(contentRect: NSRect(x: 0, y: 0, width: 440, height: 300), styleMask: [.titled, .fullSizeContentView, .nonactivatingPanel],
                              backing: .buffered, defer: false)
        p.titleVisibility = .hidden
        p.titlebarAppearsTransparent = true
        p.isMovableByWindowBackground = true
        p.level = .modalPanel
        p.sharingType = privateSharing
        p.hidesOnDeactivate = false
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        p.backgroundColor = NSColor(hex: 0x181A1E)
        p.appearance = NSAppearance(named: .darkAqua)
        p.title = "Approval required"
        p.onEscape = { [weak self] in self?.decide(false) }
        let view = ApprovalView(info: info,
                                onApprove: { [weak self] in self?.decide(true) },
                                onDeny: { [weak self] in self?.decide(false) },
                                onStop: { [weak self] in self?.companion.userStop(source: "panel") })
        let host = NSHostingView(rootView: view)
        p.contentView = host
        p.setContentSize(host.fittingSize)
        if let screen = NSScreen.main {
            let f = screen.visibleFrame
            p.setFrameOrigin(NSPoint(x: f.midX - p.frame.width / 2, y: f.midY - p.frame.height / 2 + 80))
        }
        p.makeKeyAndOrderFront(nil)
        panel = p
        NSAccessibility.post(element: p, notification: .announcementRequested,
                             userInfo: [.announcement: "Approval required: \(info.title)", .priority: NSAccessibilityPriorityLevel.high.rawValue])
        if let ttl = ttlMs, ttl > 0 {
            let id = info.id
            let work = DispatchWorkItem { [weak self] in if self?.current?.id == id { self?.dismiss() } }
            ttlWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(ttl), execute: work)
        }
    }

    private func decide(_ approved: Bool) {
        guard let info = current else { return }
        companion.approvalDecision(info.id, approved: approved)
        dismiss()
    }

    func cancel(_ id: String) {
        if current?.id == id { dismiss() }
    }

    /// Stop while a card is up: the card is answered with a denial and closed.
    func stopPressed() {
        if current != nil { decide(false) }
    }

    func dismiss() {
        ttlWork?.cancel()
        ttlWork = nil
        current = nil
        panel?.orderOut(nil)
        panel = nil
    }
}

struct ApprovalView: View {
    let info: ApprovalInfo
    let onApprove: () -> Void
    let onDeny: () -> Void
    let onStop: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("Approval required").font(.system(size: 20, weight: .semibold)).foregroundColor(Theme.text)
                Spacer()
                Label("Paused", systemImage: "pause.fill")
                    .font(.system(size: 11, weight: .medium)).foregroundColor(Theme.cyan)
                    .padding(.horizontal, 8).padding(.vertical, 4)
                    .background(Capsule().fill(Theme.cyan.opacity(0.12)))
                    .accessibilityLabel("SEEKER is paused until you decide")
            }
            VStack(alignment: .leading, spacing: 2) {
                if !info.app.isEmpty { Text(info.app).font(.system(size: 14, weight: .semibold)).foregroundColor(Theme.text) }
                Text(info.title).font(.system(size: 13)).foregroundColor(Theme.secondary)
            }
            .accessibilityElement(children: .combine)
            if !info.rows.isEmpty {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(info.rows.enumerated()), id: \.offset) { i, row in
                        HStack(alignment: .top) {
                            Text(row.label + ":").foregroundColor(Theme.secondary).frame(width: 90, alignment: .leading)
                            Text(row.value).foregroundColor(Theme.text).textSelection(.enabled)
                            Spacer(minLength: 0)
                        }
                        .font(.system(size: 13))
                        .padding(.vertical, 7).padding(.horizontal, 12)
                        .accessibilityElement(children: .combine)
                        if i < info.rows.count - 1 { Divider().background(Theme.stroke) }
                    }
                }
                .background(RoundedRectangle(cornerRadius: Theme.controlRadius).fill(Theme.elevated))
                .overlay(RoundedRectangle(cornerRadius: Theme.controlRadius).stroke(Theme.stroke))
            }
            if !info.warning.isEmpty {
                Label(info.warning, systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: 12)).foregroundColor(Theme.warning)
                    .fixedSize(horizontal: false, vertical: true)
            }
            HStack(spacing: 10) {
                Button(action: onStop) { Label("Stop", systemImage: "stop.fill") }
                    .buttonStyle(StopButtonStyle(filled: false))
                    .accessibilityHint("Stops SEEKER")
                Spacer()
                Button("Deny", action: onDeny)
                    .buttonStyle(AmberButtonStyle(prominent: false))
                    .keyboardShortcut(.cancelAction)
                    .accessibilityHint("Escape also denies")
                Button("Approve", action: onApprove)
                    .buttonStyle(AmberButtonStyle())
                    .accessibilityHint("Lets SEEKER do exactly this once")
            }
        }
        .padding(20)
        .frame(width: 440)
        .background(Theme.base)
        .preferredColorScheme(.dark)
    }
}
