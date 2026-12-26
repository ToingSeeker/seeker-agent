import Foundation

public enum WaitPredicate: Equatable {
    case frontApp(bundleId: String?, app: String?)
    case frameChange(region: Region?)
    case stable(quietMs: Int)
    case focusChange

    public static func parse(_ v: JSON) -> Result<WaitPredicate, DiveError> {
        func bad(_ m: String) -> Result<WaitPredicate, DiveError> { .failure(DiveError(.badRequest, m)) }
        guard let o = v.object else { return bad("predicate must be an object") }
        guard let kind = o["kind"]?.string else { return bad("predicate.kind is missing") }
        switch kind {
        case "frontApp":
            let b = o["bundleId"]?.string, a = o["app"]?.string
            if b == nil && a == nil { return bad("frontApp needs bundleId or app") }
            return .success(.frontApp(bundleId: b, app: a))
        case "frameChange":
            if let r = o["region"], !r.isNull {
                if let e = Envelope.validateRect(r, name: "predicate.region") { return .failure(e) }
                return .success(.frameChange(region: Region(x: r["x"]!.double!, y: r["y"]!.double!, w: r["w"]!.double!, h: r["h"]!.double!)))
            }
            return .success(.frameChange(region: nil))
        case "stable":
            let q = o["quietMs"]?.int ?? 300
            if q < 0 || q > Limits.maxWaitMs { return bad("quietMs must be from 0 to 10000") }
            return .success(.stable(quietMs: q))
        case "focusChange":
            return .success(.focusChange)
        default:
            return bad("predicate.kind must be frontApp, frameChange, stable or focusChange")
        }
    }
}

/// What the companion sees while waiting. Times are monotonic ms.
public struct WaitObservation {
    public var now: Double
    public var frontBundleId: String?
    public var frontApp: String?
    /// The newest complete frame's id and time (nil without capture).
    public var frameId: Int?
    public var lastFrameAt: Double?
    /// Whether the newest frame differs from the frame at the start (inside the region, when one was given).
    public var changedSinceStart: Bool
    /// An opaque token for the focused element; a different value means focus moved.
    public var focusToken: String?
    public init(now: Double, frontBundleId: String? = nil, frontApp: String? = nil, frameId: Int? = nil, lastFrameAt: Double? = nil, changedSinceStart: Bool = false, focusToken: String? = nil) {
        self.now = now
        self.frontBundleId = frontBundleId
        self.frontApp = frontApp
        self.frameId = frameId
        self.lastFrameAt = lastFrameAt
        self.changedSinceStart = changedSinceStart
        self.focusToken = focusToken
    }
}

public enum WaitEval {
    /// Whether the predicate holds, given the observation at the start and now. `nil` reason when met.
    public static func met(_ p: WaitPredicate, start: WaitObservation, now: WaitObservation) -> Bool {
        switch p {
        case .frontApp(let bundleId, let app):
            if let b = bundleId, b != now.frontBundleId { return false }
            if let a = app, a.caseInsensitiveCompare(now.frontApp ?? "") != .orderedSame { return false }
            return true
        case .frameChange:
            guard let f = now.frameId, let f0 = start.frameId else { return false }
            return f != f0 && now.changedSinceStart
        case .stable(let quietMs):
            // The screen is still when no frame has arrived for quietMs (and the wait itself lasted that long
            // when no frame time is known).
            let last = now.lastFrameAt ?? start.now
            return now.now - last >= Double(quietMs)
        case .focusChange:
            return now.focusToken != start.focusToken
        }
    }

    /// Whether the predicate needs capture to be judged.
    public static func needsCapture(_ p: WaitPredicate) -> Bool {
        switch p {
        case .frameChange, .stable: return true
        default: return false
        }
    }
}
