import Foundation

public let protocolVersion = 1
public let companionVersion = "0.1.0"
/// eventSourceUserData on every event the companion posts.
public let syntheticEventMagic: Int64 = 0x5EEC_D1FE

public enum Limits {
    /// Longest line accepted from Node (excluding the newline).
    public static let maxInboundLine = 256 * 1024
    /// Longest line the companion sends (a frame).
    public static let maxOutboundLine = 16 * 1024 * 1024
    public static let maxWaitMs = 10_000
}

public enum ErrorCode: String, CaseIterable {
    case badRequest = "bad_request"
    case unauthorized
    case busy
    case duplicateMessage = "duplicate_message"
    case duplicateAction = "duplicate_action"
    case noSession = "no_session"
    case paused
    case takeover
    case staleRevision = "stale_revision"
    case expired
    case wrongApp = "wrong_app"
    case secureField = "secure_field"
    case noCapture = "no_capture"
    case notTrusted = "not_trusted"
    case timeout
    case `internal`
}

public struct DiveError: Error, Equatable {
    public let code: ErrorCode
    public let message: String
    public init(_ code: ErrorCode, _ message: String = "") {
        self.code = code
        self.message = message
    }
}

public enum Mode: String, CaseIterable {
    case dryRun = "dry-run"
    case guide
    case drive
}

public enum RequestType: String, CaseIterable {
    case hello
    case sessionStart = "session.start"
    case sessionStop = "session.stop"
    case sessionIntent = "session.intent"
    case sessionResume = "session.resume"
    case sessionMode = "session.mode"
    case stateGet = "state.get"
    case captureFrame = "capture.frame"
    case axSnapshot = "ax.snapshot"
    case inputAct = "input.act"
    case waitUntil = "wait.until"
    case uiStatus = "ui.status"
    case uiHighlight = "ui.highlight"
    case uiClear = "ui.clear"
    case uiApproval = "ui.approval"
    case uiApprovalCancel = "ui.approval.cancel"
    case uiTimeline = "ui.timeline"
    case uiMetrics = "ui.metrics"
    case uiTranscript = "ui.transcript"
    case uiConfig = "ui.config"
    case audioListen = "audio.listen"
    case permissionsRequest = "permissions.request"
}

public enum EventName: String, CaseIterable {
    case userStop = "user.stop"
    case userPause = "user.pause"
    case userResume = "user.resume"
    case userIntent = "user.intent"
    case userSteer = "user.steer"
    case userMode = "user.mode"
    case takeover
    case approvalDecision = "approval.decision"
    case speechPartial = "speech.partial"
    case speechFinal = "speech.final"
    case speechLevel = "speech.level"
    case speechError = "speech.error"
    case captureStatus = "capture.status"
    case permissionChanged = "permission.changed"
    case screenLocked = "screen.locked"
    case sessionEnded = "session.ended"
}

public struct Request: Equatable {
    public let id: String
    public let type: RequestType
    public let payload: [String: JSON]
    public init(id: String, type: RequestType, payload: [String: JSON] = [:]) {
        self.id = id
        self.type = type
        self.payload = payload
    }
    public subscript(key: String) -> JSON? { payload[key] }
}

public enum Envelope {
    /// Decodes and validates one request line. On failure the error carries the request id when one could be read,
    /// so the caller can still answer it.
    public static func decodeRequest(_ line: Data) -> Result<Request, RequestDecodeError> {
        if line.count > Limits.maxInboundLine {
            return .failure(RequestDecodeError(id: nil, error: DiveError(.badRequest, "line too long")))
        }
        guard let json = try? JSON.parse(line), case .object(let o) = json else {
            return .failure(RequestDecodeError(id: nil, error: DiveError(.badRequest, "not a JSON object")))
        }
        let id: String? = {
            guard let s = o["id"]?.string, !s.isEmpty, s.count <= 64 else { return nil }
            return s
        }()
        func fail(_ m: String) -> Result<Request, RequestDecodeError> {
            .failure(RequestDecodeError(id: id, error: DiveError(.badRequest, m)))
        }
        guard o["v"]?.int == protocolVersion else { return fail("v must be 1") }
        guard id != nil else { return fail("id must be a string of 1-64 characters") }
        guard let typeName = o["type"]?.string else { return fail("type is missing") }
        guard let type = RequestType(rawValue: typeName) else { return fail("unknown type \(typeName)") }
        var payload: [String: JSON] = [:]
        if let p = o["payload"] {
            switch p {
            case .object(let po): payload = po
            case .null: break
            default: return fail("payload must be an object")
            }
        }
        let request = Request(id: id!, type: type, payload: payload)
        if let e = validate(request) {
            return .failure(RequestDecodeError(id: id, error: e))
        }
        return .success(request)
    }

    /// The per-type rules of dive-ipc-v1.schema.json plus the field types the companion relies on.
    public static func validate(_ r: Request) -> DiveError? {
        let p = r.payload
        func bad(_ m: String) -> DiveError { DiveError(.badRequest, m) }
        func needString(_ k: String, max: Int = 4096) -> DiveError? {
            guard let s = p[k]?.string else { return bad("\(k) must be a string") }
            return s.count > max ? bad("\(k) is too long") : nil
        }
        func optString(_ k: String, max: Int = 4096) -> DiveError? {
            guard let v = p[k], !v.isNull else { return nil }
            guard let s = v.string else { return bad("\(k) must be a string") }
            return s.count > max ? bad("\(k) is too long") : nil
        }
        func needInt(_ k: String, min: Int? = nil, max: Int? = nil) -> DiveError? {
            guard let n = p[k]?.int else { return bad("\(k) must be an integer") }
            if let lo = min, n < lo { return bad("\(k) must be at least \(lo)") }
            if let hi = max, n > hi { return bad("\(k) must be at most \(hi)") }
            return nil
        }
        func optInt(_ k: String, min: Int? = nil, max: Int? = nil) -> DiveError? {
            guard let v = p[k], !v.isNull else { return nil }
            return needInt(k, min: min, max: max)
        }
        func optNumber(_ k: String, min: Double? = nil, max: Double? = nil) -> DiveError? {
            guard let v = p[k], !v.isNull else { return nil }
            guard let n = v.double else { return bad("\(k) must be a number") }
            if let lo = min, n < lo { return bad("\(k) must be at least \(lo)") }
            if let hi = max, n > hi { return bad("\(k) must be at most \(hi)") }
            return nil
        }
        func needMode(_ k: String) -> DiveError? {
            guard let s = p[k]?.string, Mode(rawValue: s) != nil else { return bad("\(k) must be dry-run, guide or drive") }
            return nil
        }

        switch r.type {
        case .hello:
            if let e = needString("token", max: 256) { return e }
            guard p["protocolVersion"]?.int != nil else { return bad("protocolVersion must be an integer") }
            return optString("client", max: 128) ?? optString("clientVersion", max: 64)
        case .sessionStart:
            if let e = needString("sessionId", max: 128) { return e }
            if let e = needMode("mode") { return e }
            if let e = optInt("fps", min: 1, max: 60) { return e }
            if let s = p["scope"], !s.isNull {
                guard let so = s.object else { return bad("scope must be an object") }
                if let d = so["displayId"], !d.isNull, d.int == nil { return bad("scope.displayId must be an integer") }
            }
            return nil
        case .sessionIntent, .sessionResume:
            return needInt("intentRevision", min: 0)
        case .sessionMode:
            return needMode("mode")
        case .captureFrame:
            if let e = optInt("maxSide", min: 64, max: 4096) { return e }
            if let e = optNumber("quality", min: 0.1, max: 1) { return e }
            if let e = optInt("ifChangedSince") { return e }
            if let z = p["zoom"], !z.isNull, let e = validateRect(z, name: "zoom") { return e }
            return nil
        case .axSnapshot:
            if let e = optInt("max", min: 1, max: 5000) { return e }
            if let e = optInt("budgetMs", min: 1, max: 30_000) { return e }
            if let v = p["elements"], !v.isNull, v.bool == nil { return bad("elements must be a boolean") }
            return nil
        case .inputAct:
            if let e = needString("actionId", max: 128) { return e }
            if let e = needInt("intentRevision", min: 0) { return e }
            if let e = optInt("ttlMs", min: 1, max: 60_000) { return e }
            guard let step = p["step"] else { return bad("step is missing") }
            if let e = validateStep(step) { return e }
            if let ex = p["expect"], !ex.isNull {
                guard let eo = ex.object else { return bad("expect must be an object") }
                for k in ["bundleId", "app"] {
                    if let v = eo[k], !v.isNull, v.string == nil { return bad("expect.\(k) must be a string") }
                }
            }
            return nil
        case .waitUntil:
            if let e = needInt("timeoutMs", min: 0, max: Limits.maxWaitMs) { return e }
            guard let pred = p["predicate"] else { return bad("predicate is missing") }
            if case .failure(let e) = WaitPredicate.parse(pred) { return e }
            return nil
        case .uiHighlight:
            for k in ["x", "y", "w", "h"] {
                guard p[k]?.double != nil else { return bad("\(k) must be a number") }
            }
            if let w = p["w"]?.double, w < 0 { return bad("w must be at least 0") }
            if let h = p["h"]?.double, h < 0 { return bad("h must be at least 0") }
            if let e = optString("label", max: 200) { return e }
            if let e = optString("kind", max: 32) { return e }
            return optInt("ttlMs", min: 0, max: 600_000)
        case .uiApproval:
            if let e = needString("approvalId", max: 128) { return e }
            if let e = needString("title", max: 500) { return e }
            if let rows = p["rows"], !rows.isNull {
                guard let a = rows.array, a.count <= 50 else { return bad("rows must be an array of at most 50") }
                for row in a {
                    guard row["label"]?.string != nil else { return bad("rows[].label must be a string") }
                }
            }
            return optInt("ttlMs", min: 0, max: 3_600_000)
        case .uiApprovalCancel:
            return needString("approvalId", max: 128)
        case .uiTimeline:
            guard let item = p["item"]?.object else { return bad("item must be an object") }
            guard item["text"]?.string != nil || item["kind"]?.string != nil else { return bad("item needs text or kind") }
            return nil
        case .audioListen:
            guard p["on"]?.bool != nil else { return bad("on must be a boolean") }
            return optString("locale", max: 32)
        case .permissionsRequest:
            guard let k = p["kind"]?.string, ["screen", "accessibility", "microphone", "speech"].contains(k) else {
                return bad("kind must be screen, accessibility, microphone or speech")
            }
            return nil
        case .sessionStop, .stateGet, .uiStatus, .uiClear, .uiMetrics, .uiTranscript, .uiConfig:
            return nil
        }
    }

    static func validateRect(_ v: JSON, name: String) -> DiveError? {
        guard let o = v.object else { return DiveError(.badRequest, "\(name) must be an object") }
        for k in ["x", "y", "w", "h"] {
            guard let n = o[k]?.double, n.isFinite else { return DiveError(.badRequest, "\(name).\(k) must be a number") }
            if (k == "w" || k == "h") && n < 0 { return DiveError(.badRequest, "\(name).\(k) must be at least 0") }
        }
        return nil
    }

    public static func validateStep(_ v: JSON) -> DiveError? {
        func bad(_ m: String) -> DiveError { DiveError(.badRequest, m) }
        guard let s = v.object else { return bad("step must be an object") }
        guard let kindName = s["kind"]?.string, let kind = StepKind(rawValue: kindName) else {
            return bad("step.kind must be move, click, drag, scroll, type or press")
        }
        func num(_ k: String, required: Bool) -> DiveError? {
            guard let x = s[k], !x.isNull else { return required ? bad("step.\(k) is required") : nil }
            guard let n = x.double, n.isFinite else { return bad("step.\(k) must be a number") }
            return nil
        }
        func int(_ k: String, min: Int, max: Int, required: Bool = false) -> DiveError? {
            guard let x = s[k], !x.isNull else { return required ? bad("step.\(k) is required") : nil }
            guard let n = x.int, n >= min, n <= max else { return bad("step.\(k) must be an integer from \(min) to \(max)") }
            return nil
        }
        switch kind {
        case .move:
            return num("x", required: true) ?? num("y", required: true)
        case .click:
            if let e = num("x", required: true) ?? num("y", required: true) ?? int("clicks", min: 1, max: 3) { return e }
            if let b = s["button"], !b.isNull, b.string != "left", b.string != "right" { return bad("step.button must be left or right") }
            return nil
        case .drag:
            return num("x", required: true) ?? num("y", required: true) ?? num("tx", required: true) ?? num("ty", required: true)
        case .scroll:
            if let e = num("x", required: true) ?? num("y", required: true) { return e }
            if let e = int("dx", min: -50, max: 50) ?? int("dy", min: -50, max: 50) { return e }
            return nil
        case .type:
            guard let t = s["text"]?.string else { return bad("step.text must be a string") }
            return t.count > 2000 ? bad("step.text must be at most 2000 characters") : nil
        case .press:
            let hasKey = s["key"]?.string != nil
            if let k = s["key"]?.string, k.count > 16 || k.isEmpty { return bad("step.key must be 1-16 characters") }
            if let e = int("code", min: 0, max: 127) { return e }
            if !hasKey && s["code"]?.int == nil { return bad("step.press needs key or code") }
            if let m = s["modifiers"], !m.isNull {
                guard let a = m.array, a.count <= 4 else { return bad("step.modifiers must be an array of at most 4") }
                for x in a {
                    guard let name = x.string, Modifier(rawValue: name) != nil else { return bad("step.modifiers items must be cmd, shift, option or ctrl") }
                }
            }
            if let k = s["key"]?.string, s["code"]?.int == nil, KeyMap.lookup(k) == nil {
                return bad("unknown key \(k)")
            }
            return nil
        }
    }

    // MARK: Encoding

    public static func response(re: String, result: JSON = .object([:])) -> Data {
        line(["v": .num(protocolVersion), "re": .string(re), "ok": true, "result": result])
    }

    public static func error(re: String?, _ e: DiveError) -> Data {
        var err: [String: JSON] = ["code": .string(e.code.rawValue)]
        if !e.message.isEmpty { err["message"] = .string(e.message) }
        var o: [String: JSON] = ["v": .num(protocolVersion), "ok": false, "error": .object(err)]
        o["re"] = .string(re ?? "")
        return line(.object(o))
    }

    public static func event(_ name: EventName, at: Double, payload: JSON = .object([:])) -> Data {
        line(["v": .num(protocolVersion), "event": .string(name.rawValue), "at": .num((at * 10).rounded() / 10), "payload": payload])
    }

    /// One encoded line with its newline.
    public static func line(_ value: JSON) -> Data {
        var d = value.encoded()
        d.append(0x0A)
        return d
    }

    /// A response line that fits the outbound cap: the response itself, or an `internal` error in its place.
    public static func capped(_ data: Data, re: String) -> Data {
        if data.count <= Limits.maxOutboundLine { return data }
        return error(re: re, DiveError(.internal, "response of \(data.count) bytes is over the 16 MiB line limit; ask for a smaller maxSide"))
    }
}

public struct RequestDecodeError: Error, Equatable {
    public let id: String?
    public let error: DiveError
}

public enum StepKind: String, CaseIterable {
    case move, click, drag, scroll, type, press
}

/// Splits an incoming byte stream into lines and enforces the inbound line cap.
public struct LineBuffer {
    public private(set) var pending = Data()
    public let maxLine: Int
    public init(maxLine: Int = Limits.maxInboundLine) { self.maxLine = maxLine }

    public struct TooLong: Error {}

    /// Adds bytes and returns the complete lines (without newline; a trailing \r is dropped; empty lines skipped).
    /// Throws when a line, complete or not, is longer than `maxLine`.
    public mutating func append(_ data: Data) throws -> [Data] {
        pending.append(data)
        var lines: [Data] = []
        var start = pending.startIndex
        while let nl = pending[start...].firstIndex(of: 0x0A) {
            var line = pending[start..<nl]
            if line.last == 0x0D { line = line.dropLast() }
            if line.count > maxLine { throw TooLong() }
            if !line.isEmpty { lines.append(Data(line)) }
            start = pending.index(after: nl)
        }
        pending = Data(pending[start...])
        if pending.count > maxLine { throw TooLong() }
        return lines
    }
}
