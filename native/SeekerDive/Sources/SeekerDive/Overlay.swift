import AppKit
import SwiftUI
import SeekerDiveCore

/// What the overlay draws, in global top-left points.
final class OverlayState: ObservableObject {
    struct Mark: Equatable {
        var rect: CGRect
        var label: String
        var kind: String
        var id = UUID()
    }
    @Published var mark: Mark?
    @Published var cursor: CGPoint?
    @Published var cursorId = UUID()
}

/// Full-screen, click-through, capture-excluded panels (one per display) for the target ring, the guide arrow and the
/// agent cursor (UX-05/08).
final class OverlayController {
    private var windows: [CGDirectDisplayID: NSPanel] = [:]
    let state = OverlayState()
    private var clearWork: DispatchWorkItem?
    private var cursorWork: DispatchWorkItem?

    init() {
        NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
            self?.rebuild()
        }
    }

    private func rebuild() {
        for w in windows.values { w.orderOut(nil) }
        windows.removeAll()
        if state.mark != nil || state.cursor != nil { ensureWindows() }
    }

    private func ensureWindows() {
        for screen in NSScreen.screens where windows[screen.displayID] == nil {
            let id = screen.displayID
            let w = NSPanel(contentRect: screen.frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
            w.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.overlayWindow)))
            w.ignoresMouseEvents = true
            w.sharingType = privateSharing
            w.backgroundColor = .clear
            w.isOpaque = false
            w.hasShadow = false
            w.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
            w.setAccessibilityElement(false)
            let bounds = CGDisplayBounds(id)
            w.contentView = NSHostingView(rootView: OverlayView(origin: bounds.origin).environmentObject(state).environmentObject(AppModel.shared))
            w.setFrame(screen.frame, display: false)
            w.orderFrontRegardless()
            windows[id] = w
        }
    }

    func highlight(_ rect: CGRect, label: String, kind: String, ttlMs: Int?) {
        ensureWindows()
        state.mark = OverlayState.Mark(rect: rect, label: label, kind: kind)
        clearWork?.cancel()
        let ttl = ttlMs ?? (kind == "guide" ? 15_000 : 3_000)
        if ttl > 0 {
            let work = DispatchWorkItem { [weak self] in self?.state.mark = nil; self?.hideIfIdle() }
            clearWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(ttl), execute: work)
        }
        if !label.isEmpty {
            NSAccessibility.post(element: NSApp as Any, notification: .announcementRequested,
                                 userInfo: [.announcement: label, .priority: NSAccessibilityPriorityLevel.medium.rawValue])
        }
    }

    /// A short amber ring where an action was posted.
    func agentCursor(at p: CGPoint) {
        ensureWindows()
        state.cursor = p
        state.cursorId = UUID()
        cursorWork?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.state.cursor = nil; self?.hideIfIdle() }
        cursorWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(700), execute: work)
    }

    func clear() {
        clearWork?.cancel()
        state.mark = nil
        state.cursor = nil
        hideIfIdle()
    }

    private func hideIfIdle() {
        guard state.mark == nil, state.cursor == nil else { return }
        for w in windows.values { w.orderOut(nil) }
        windows.removeAll()
    }
}

struct OverlayView: View {
    /// The display's top-left in global points.
    let origin: CGPoint
    @EnvironmentObject var state: OverlayState
    @EnvironmentObject var model: AppModel
    @State private var pulse = false

    var body: some View {
        GeometryReader { _ in
            ZStack(alignment: .topLeading) {
                if let m = state.mark {
                    let r = m.rect.offsetBy(dx: -origin.x, dy: -origin.y)
                    ring(r, guide: m.kind == "guide")
                    if m.kind == "guide" { arrow(to: r) }
                    if !m.label.isEmpty { pill(m.label, near: r, guide: m.kind == "guide") }
                }
                if let c = state.cursor {
                    let p = CGPoint(x: c.x - origin.x, y: c.y - origin.y)
                    Circle().stroke(Theme.amber, lineWidth: 2.5)
                        .background(Circle().fill(Theme.amber.opacity(0.18)))
                        .frame(width: 26, height: 26)
                        .position(p)
                        .id(state.cursorId)
                        .transition(.opacity)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
        .ignoresSafeArea()
        .onAppear { startPulse() }
        .onChange(of: state.mark) { _ in startPulse() }
    }

    private func startPulse() {
        pulse = false
        guard !model.effectiveReduceMotion else { return }
        withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) { pulse = true }
    }

    private func ring(_ r: CGRect, guide: Bool) -> some View {
        let pad: CGFloat = 6
        return RoundedRectangle(cornerRadius: 10)
            .stroke(Theme.amber, style: StrokeStyle(lineWidth: guide ? 3 : 3, dash: guide ? [8, 5] : []))
            .shadow(color: Theme.amber.opacity(0.7), radius: pulse ? 10 : 4)
            .frame(width: max(12, r.width + pad * 2), height: max(12, r.height + pad * 2))
            .scaleEffect(pulse ? 1.04 : 1)
            .position(x: r.midX, y: r.midY)
    }

    private func pillPosition(_ r: CGRect) -> CGPoint {
        // Below the target, or above it near the bottom of the screen.
        let below = r.maxY + 28
        return CGPoint(x: max(120, r.midX), y: below)
    }

    private func pill(_ text: String, near r: CGRect, guide: Bool) -> some View {
        HStack(spacing: 6) {
            if guide { Image(systemName: "hand.point.up.left.fill").foregroundColor(Theme.amber) }
            Text(text).font(.system(size: 13, weight: .medium)).foregroundColor(Theme.text)
        }
        .padding(.horizontal, 10).padding(.vertical, 6)
        .background(RoundedRectangle(cornerRadius: 8).fill(Theme.base.opacity(0.95)))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.amber.opacity(0.8)))
        .fixedSize()
        .position(guide ? CGPoint(x: r.midX, y: r.maxY + 70) : pillPosition(r))
    }

    /// Guide mode: an arrow from the instruction up to the target.
    private func arrow(to r: CGRect) -> some View {
        Path { p in
            let start = CGPoint(x: r.midX, y: r.maxY + 52)
            let end = CGPoint(x: r.midX, y: r.maxY + 12)
            p.move(to: start)
            p.addLine(to: end)
            p.move(to: CGPoint(x: end.x - 7, y: end.y + 9))
            p.addLine(to: end)
            p.addLine(to: CGPoint(x: end.x + 7, y: end.y + 9))
        }
        .stroke(Theme.amber, style: StrokeStyle(lineWidth: 3, lineCap: .round, lineJoin: .round))
    }
}
