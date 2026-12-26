import AppKit
import SwiftUI
import SeekerDiveCore

struct StatusInfo: Equatable {
    var text = "Ready"
    var tone = "info"
    var state = "idle"
    var mode = ""
    var actions = 0
    var maxSteps = 0
    var model = ""
    var provider = ""

    /// States in which the composer starts a new task rather than steering the running one.
    static let idleStates: Set<String> = ["", "idle", "ready", "listening", "done", "complete", "completed", "error", "stopped", "failed"]
    var isIdle: Bool { Self.idleStates.contains(state.lowercased()) }

    var toneColor: Color {
        switch tone.lowercased() {
        case "success", "ok", "done": return Theme.success
        case "warning", "warn": return Theme.warning
        case "error", "danger", "destructive": return Theme.destructive
        case "working", "busy", "active": return Theme.amber
        default: return state.lowercased() == "idle" ? Theme.success : Theme.cyan
        }
    }

    /// The state as words (shown next to the dot, so colour is never the only cue).
    var stateLabel: String {
        let s = state.replacingOccurrences(of: "_", with: " ").replacingOccurrences(of: "-", with: " ")
        return s.isEmpty ? "Ready" : s.prefix(1).uppercased() + s.dropFirst()
    }
}

struct TimelineItem: Identifiable, Equatable {
    let id: String
    let at: Double
    let kind: String
    let text: String

    var timeText: String {
        if at > 1_000_000_000_000 {
            let f = DateFormatter()
            f.dateFormat = "HH:mm:ss"
            return f.string(from: Date(timeIntervalSince1970: at / 1000))
        }
        return String(format: "+%.1fs", at / 1000)
    }

    var symbol: String {
        switch kind.lowercased() {
        case "intent", "user": return "text.bubble"
        case "action", "act", "input": return "cursorarrow.click"
        case "verify", "verified", "result": return "checkmark.circle"
        case "approval": return "hand.raised"
        case "error", "fail": return "exclamationmark.triangle"
        case "look", "capture", "observe": return "eye"
        case "model", "plan", "think": return "sparkles"
        case "stop", "takeover", "pause": return "pause.circle"
        default: return "circle"
        }
    }
}

struct MetricsSample: Identifiable, Equatable {
    let id = UUID()
    let index: Int
    let capture: Double?
    let ax: Double?
    let model: Double?
    let input: Double?
    let verify: Double?
}

struct ConfigInfo: Equatable {
    var models: [String] = []
    var model = ""
    var provider = ""
    var local = false
}

/// One provider's models in the Model menu, from `seeker dive-models` (src/dive/models.mjs).
struct ModelGroup: Equatable, Identifiable {
    var id: String
    var label: String
    var local: Bool
    var models: [String]
}

struct ApprovalInfo: Equatable, Identifiable {
    var id: String
    var title: String
    var app: String
    var rows: [(label: String, value: String)]
    var warning: String

    static func == (a: ApprovalInfo, b: ApprovalInfo) -> Bool { a.id == b.id }
}

/// The UI's state. Main thread only.
final class AppModel: ObservableObject {
    static let shared = AppModel()

    @Published var connected = false
    @Published var clientName = ""
    @Published var sessionActive = false
    @Published var mode: Mode = .guide
    @Published var paused = false
    @Published var pauseReason: String?
    @Published var status = StatusInfo()
    @Published var captureRunning = false
    @Published var listening = false
    @Published var levels: [Double] = Array(repeating: 0, count: 28)
    @Published var transcript = ""
    @Published var transcriptFinal = false
    @Published var timeline: [TimelineItem] = []
    @Published var metrics: [MetricsSample] = []
    @Published var config = ConfigInfo()
    @Published var displays: [DisplayInfo] = DisplayInfo.all()
    @Published var selectedDisplay: CGDirectDisplayID = CGMainDisplayID()
    @Published var permissions = PermissionState.current()
    @Published var notice: String?
    @Published var composerText = ""
    @Published var reduceMotion = UserDefaults.standard.bool(forKey: "reduceMotion")
    /// The Model menu: what SEEKER offers, its own default, and the pick ("provider:model", "" for the default).
    /// The pick is passed to `seeker dive-host --model` for dives started here; SEEKER's settings are not changed.
    @Published var modelGroups: [ModelGroup] = []
    @Published var modelDefault = ""
    @Published var modelsLoading = false
    @Published var pickedModel = UserDefaults.standard.string(forKey: "pickedModel") ?? "" {
        didSet { UserDefaults.standard.set(pickedModel, forKey: "pickedModel") }
    }

    private var metricIndex = 0

    var effectiveReduceMotion: Bool { reduceMotion || NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }

    var latestMetrics: MetricsSample? { metrics.last }

    func pushLevel(_ db: Double) {
        // -60 dB → 0, 0 dB → 1.
        let v = max(0, min(1, (db + 60) / 60))
        levels.removeFirst()
        levels.append(v)
    }

    func addMetrics(_ spans: JSON) {
        metricIndex += 1
        metrics.append(MetricsSample(index: metricIndex, capture: spans["capture"]?.double, ax: spans["ax"]?.double,
                                     model: spans["model"]?.double, input: spans["input"]?.double, verify: spans["verify"]?.double))
        if metrics.count > 60 { metrics.removeFirst(metrics.count - 60) }
    }

    func addTimeline(_ item: JSON) {
        let t = TimelineItem(id: item["id"]?.string ?? UUID().uuidString, at: item["at"]?.double ?? nowMs(),
                             kind: item["kind"]?.string ?? "", text: item["text"]?.string ?? "")
        if let i = timeline.firstIndex(where: { $0.id == t.id }) { timeline[i] = t } else { timeline.append(t) }
        if timeline.count > 300 { timeline.removeFirst(timeline.count - 300) }
    }

    func resetSessionUI() {
        sessionActive = false
        paused = false
        pauseReason = nil
        captureRunning = false
        listening = false
        transcript = ""
        status = StatusInfo(text: connected ? "Ready" : "Not connected", tone: "info", state: "idle", model: status.model, provider: status.provider)
    }
}
