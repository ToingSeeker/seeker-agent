import Foundation

/// Remembers ids already seen so a replayed one is refused instead of run.
public struct ReplayGuard {
    private var seen = Set<String>()
    private var order: [String] = []
    public let capacity: Int
    public init(capacity: Int = 200_000) { self.capacity = capacity }

    /// Records `id`; false when it was seen before.
    public mutating func admit(_ id: String) -> Bool {
        if seen.contains(id) { return false }
        seen.insert(id)
        order.append(id)
        if order.count > capacity {
            // Only after a very long connection: forget the oldest half.
            let drop = order.count / 2
            for old in order[0..<drop] { seen.remove(old) }
            order.removeFirst(drop)
        }
        return true
    }

    public func contains(_ id: String) -> Bool { seen.contains(id) }
    public var count: Int { seen.count }
}

public enum PauseReason: String {
    case stop, takeover, user, approval
}

/// One Dive session's state inside the companion.
public struct SessionState: Equatable {
    public var sessionId: String
    public var mode: Mode
    public var intentRevision: Int = 0
    public var paused: Bool = false
    public var pauseReason: PauseReason?
    public var displayId: UInt32?
    /// Monotonic ms of the last dispatched action.
    public var lastActionAt: Double?
    /// Steps being dispatched right now.
    public var stepsInFlight: Int = 0
    public var actions = ReplayGuard()

    public init(sessionId: String, mode: Mode, displayId: UInt32? = nil) {
        self.sessionId = sessionId
        self.mode = mode
        self.displayId = displayId
    }

    public static func == (a: SessionState, b: SessionState) -> Bool {
        a.sessionId == b.sessionId && a.mode == b.mode && a.intentRevision == b.intentRevision && a.paused == b.paused
            && a.pauseReason == b.pauseReason
    }
}

/// What the companion knows at the moment of dispatch.
public struct DispatchContext {
    public var now: Double              // monotonic ms
    public var receivedAt: Double       // when the request arrived, monotonic ms
    public var frontBundleId: String?
    public var frontApp: String?
    public var secureFocused: Bool
    public var trusted: Bool
    public init(now: Double, receivedAt: Double, frontBundleId: String?, frontApp: String?, secureFocused: Bool, trusted: Bool) {
        self.now = now
        self.receivedAt = receivedAt
        self.frontBundleId = frontBundleId
        self.frontApp = frontApp
        self.secureFocused = secureFocused
        self.trusted = trusted
    }
}

/// The parts of an input.act request the gate looks at.
public struct ActRequest {
    public var actionId: String
    public var intentRevision: Int
    public var ttlMs: Int?
    public var expectBundleId: String?
    public var expectApp: String?
    /// The step would type text (type, or press of a character without cmd/ctrl).
    public var typesText: Bool
    public init(actionId: String, intentRevision: Int, ttlMs: Int?, expectBundleId: String?, expectApp: String?, typesText: Bool) {
        self.actionId = actionId
        self.intentRevision = intentRevision
        self.ttlMs = ttlMs
        self.expectBundleId = expectBundleId
        self.expectApp = expectApp
        self.typesText = typesText
    }

    public init?(_ payload: [String: JSON]) {
        guard let id = payload["actionId"]?.string, let rev = payload["intentRevision"]?.int, let step = payload["step"] else { return nil }
        self.actionId = id
        self.intentRevision = rev
        self.ttlMs = payload["ttlMs"]?.int
        self.expectBundleId = payload["expect"]?["bundleId"]?.string
        self.expectApp = payload["expect"]?["app"]?.string
        let kind = step["kind"]?.string
        if kind == "type" {
            typesText = true
        } else if kind == "press" {
            let mods = (step["modifiers"]?.array ?? []).compactMap { $0.string.flatMap(Modifier.init(rawValue:)) }
            typesText = KeyMap.pressTypesText(key: step["key"]?.string, code: step["code"]?.int, modifiers: mods)
        } else {
            typesText = false
        }
    }
}

/// The checks every input.act passes at the moment of dispatch, in order.
public enum ActGate {
    /// Checks that need only the session (done when the request arrives). Records the action id.
    public static func admit(_ session: inout SessionState?, _ act: ActRequest) -> DiveError? {
        guard var s = session else { return DiveError(.noSession, "no session; send session.start") }
        defer { session = s }
        if s.paused {
            let why = s.pauseReason.map { " (\($0.rawValue))" } ?? ""
            return DiveError(.paused, "the session is paused\(why); send session.resume")
        }
        if act.intentRevision != s.intentRevision {
            return DiveError(.staleRevision, "intentRevision \(act.intentRevision) is not the current \(s.intentRevision)")
        }
        if !s.actions.admit(act.actionId) {
            return DiveError(.duplicateAction, "actionId \(act.actionId) was already used in this session")
        }
        if s.mode != .drive {
            return DiveError(.badRequest, "mode \(s.mode.rawValue) does not post input; only drive does")
        }
        return nil
    }

    /// Checks repeated right before the events are posted (the session may have changed while queued).
    public static func dispatch(_ session: SessionState?, _ act: ActRequest, _ ctx: DispatchContext) -> DiveError? {
        guard let s = session else { return DiveError(.noSession, "the session ended") }
        if s.paused {
            let why = s.pauseReason.map { " (\($0.rawValue))" } ?? ""
            return DiveError(.paused, "the session is paused\(why); send session.resume")
        }
        if act.intentRevision != s.intentRevision {
            return DiveError(.staleRevision, "intentRevision \(act.intentRevision) is not the current \(s.intentRevision)")
        }
        if s.mode != .drive {
            return DiveError(.badRequest, "mode \(s.mode.rawValue) does not post input; only drive does")
        }
        if let ttl = act.ttlMs, ctx.now - ctx.receivedAt > Double(ttl) {
            return DiveError(.expired, "the action expired \(Int(ctx.now - ctx.receivedAt - Double(ttl))) ms ago")
        }
        if let want = act.expectBundleId, want != ctx.frontBundleId {
            return DiveError(.wrongApp, "front app is \(ctx.frontBundleId ?? "unknown"), expected \(want)")
        }
        if let want = act.expectApp, want.caseInsensitiveCompare(ctx.frontApp ?? "") != .orderedSame {
            return DiveError(.wrongApp, "front app is \(ctx.frontApp ?? "unknown"), expected \(want)")
        }
        if act.typesText && ctx.secureFocused {
            return DiveError(.secureField, "the focused field is a password field")
        }
        if !ctx.trusted {
            return DiveError(.notTrusted, "Seeker Dive needs Accessibility to post input")
        }
        return nil
    }
}

/// Thread-safe holder of the current session.
public final class SessionController {
    private let lock = NSLock()
    private var state: SessionState?

    public init() {}

    public var current: SessionState? {
        lock.lock(); defer { lock.unlock() }
        return state
    }

    @discardableResult
    public func mutate<T>(_ body: (inout SessionState?) -> T) -> T {
        lock.lock(); defer { lock.unlock() }
        return body(&state)
    }

    public func start(sessionId: String, mode: Mode, displayId: UInt32?) {
        mutate { $0 = SessionState(sessionId: sessionId, mode: mode, displayId: displayId) }
    }

    public func stop() { mutate { $0 = nil } }

    /// Pauses the session. Returns true when it was running and is now paused (so the caller sends the event once).
    @discardableResult
    public func pause(_ reason: PauseReason) -> Bool {
        mutate { s in
            guard s != nil else { return false }
            let was = s!.paused
            s!.paused = true
            if !was || reason == .stop { s!.pauseReason = reason }
            return !was
        }
    }

    public func resume(intentRevision: Int) -> Bool {
        mutate { s in
            guard s != nil else { return false }
            s!.paused = false
            s!.pauseReason = nil
            if intentRevision > s!.intentRevision { s!.intentRevision = intentRevision }
            return true
        }
    }

    /// Moves the intent revision forward (never back). Returns the current revision, or nil without a session.
    public func setIntent(_ revision: Int) -> Int? {
        mutate { s in
            guard s != nil else { return nil }
            if revision > s!.intentRevision { s!.intentRevision = revision }
            return s!.intentRevision
        }
    }

    public func setMode(_ mode: Mode) -> Bool {
        mutate { s in
            guard s != nil else { return false }
            s!.mode = mode
            return true
        }
    }

    /// Whether physical input now counts as a takeover: a drive session, not paused, with a step in flight or an
    /// action dispatched within `windowMs`.
    public func takeoverApplies(now: Double, windowMs: Double = 2000) -> Bool {
        guard let s = current, s.mode == .drive, !s.paused else { return false }
        if s.stepsInFlight > 0 { return true }
        if let t = s.lastActionAt, now - t <= windowMs { return true }
        return false
    }

    public func beginStep(now: Double) {
        mutate { s in
            s?.stepsInFlight += 1
            s?.lastActionAt = now
        }
    }

    public func endStep(now: Double) {
        mutate { s in
            if let n = s?.stepsInFlight, n > 0 { s?.stepsInFlight = n - 1 }
            s?.lastActionAt = now
        }
    }
}
