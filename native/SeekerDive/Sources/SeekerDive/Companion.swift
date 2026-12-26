import AppKit
import AVFoundation
import Speech
import SeekerDiveCore

/// The companion: answers Node's requests, owns the session and the native engines, and turns UI actions into events.
final class Companion: IPCServerDelegate {
    static let shared = Companion()

    let server = IPCServer()
    let session = SessionController()
    let capture = CaptureEngine()
    let ax = AXReader()
    let input = InputEngine()
    let audio = AudioListener()
    let takeover = TakeoverMonitor()
    let hotkey = StopHotKey()
    let model = AppModel.shared
    private let work = DispatchQueue(label: "dev.seeker.dive.work", qos: .userInitiated, attributes: .concurrent)
    private var permissionTimer: Timer?
    private var lastPermissions = PermissionState.current()
    /// The display chosen in the menu (read off the main thread).
    let selectedDisplay = Atomic<CGDirectDisplayID>(CGMainDisplayID())
    private let locked = Atomic(false)

    // UI controllers (main thread).
    var panel: CommandPanelController!
    var overlay: OverlayController!
    var approvals: ApprovalController!

    func start() throws {
        panel = CommandPanelController(companion: self)
        overlay = OverlayController()
        approvals = ApprovalController(companion: self)
        server.delegate = self
        try server.start()

        capture.onStopped = { [weak self] reason in
            self?.server.send(.captureStatus, payload: ["running": false, "reason": .string(reason)])
            DispatchQueue.main.async { self?.model.captureRunning = false }
        }
        capture.includedWindowNumbers = {
            var n: [Int] = []
            DispatchQueue.main.sync { if let w = FixtureWindow.shared?.window { n = [w.windowNumber] } }
            return n
        }
        audio.emit = { [weak self] name, payload in self?.speechEvent(name, payload) }
        takeover.onPhysicalInput = { [weak self] source in self?.physicalInput(source) }
        takeover.start()
        hotkey.onPress = { [weak self] in self?.userStop(source: "hotkey") }
        hotkey.register()
        ax.startObserving()

        let dnc = DistributedNotificationCenter.default()
        dnc.addObserver(forName: Notification.Name("com.apple.screenIsLocked"), object: nil, queue: .main) { [weak self] _ in self?.screenLocked(true) }
        dnc.addObserver(forName: Notification.Name("com.apple.screenIsUnlocked"), object: nil, queue: .main) { [weak self] _ in self?.screenLocked(false) }
        NotificationCenter.default.addObserver(forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main) { [weak self] _ in
            self?.model.displays = DisplayInfo.all()
        }
        permissionTimer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in self?.checkPermissions() }
    }

    func shutdown() {
        endSession(reason: "quit", notify: true)
        server.stop()
        takeover.stop()
        hotkey.unregister()
    }

    // MARK: IPCServerDelegate

    func clientConnected(_ hello: Request) {
        let name = hello["client"]?.string ?? "SEEKER"
        DispatchQueue.main.async {
            self.model.connected = true
            self.model.clientName = name
            self.model.notice = nil
            if !self.model.sessionActive { self.model.status = StatusInfo(text: "Connected to \(name)", tone: "info", state: "idle") }
        }
    }

    func clientDisconnected() {
        endSession(reason: "disconnected", notify: false)
        DispatchQueue.main.async {
            self.model.connected = false
            self.model.resetSessionUI()
        }
    }

    func handle(_ r: Request, receivedAt: Double, reply: @escaping (Result<JSON, DiveError>) -> Void) {
        let p = r.payload
        switch r.type {
        case .hello:
            reply(.success(helloResult()))

        case .stateGet:
            work.async { reply(.success(self.stateResult())) }

        case .sessionStart:
            startSession(p, reply: reply)

        case .sessionStop:
            endSession(reason: "stopped", notify: false)
            reply(.success(["stopped": true]))

        case .sessionIntent:
            guard let rev = session.setIntent(p["intentRevision"]?.int ?? 0) else { return reply(.failure(DiveError(.noSession))) }
            reply(.success(["intentRevision": .num(rev)]))

        case .sessionResume:
            guard session.resume(intentRevision: p["intentRevision"]?.int ?? 0) else { return reply(.failure(DiveError(.noSession))) }
            DispatchQueue.main.async { self.model.paused = false; self.model.pauseReason = nil }
            reply(.success(["paused": false]))

        case .sessionMode:
            let mode = Mode(rawValue: p["mode"]?.string ?? "") ?? .dryRun
            guard session.setMode(mode) else { return reply(.failure(DiveError(.noSession))) }
            DispatchQueue.main.async { self.model.mode = mode }
            reply(.success(["mode": .string(mode.rawValue)]))

        case .captureFrame:
            var fr = CaptureEngine.FrameRequest()
            if let m = p["maxSide"]?.int { fr.maxSide = m }
            if let q = p["quality"]?.double { fr.quality = q }
            if let z = p["zoom"], let x = z["x"]?.double, let y = z["y"]?.double, let w = z["w"]?.double, let h = z["h"]?.double {
                fr.zoom = Region(x: x, y: y, w: w, h: h)
            }
            fr.ifChangedSince = p["ifChangedSince"]?.int
            if !capture.isRunning && session.current != nil && !CGPreflightScreenCaptureAccess() {
                return reply(.failure(DiveError(.noCapture, "Screen Recording is not granted to Seeker Dive")))
            }
            capture.frame(fr, completion: reply)

        case .axSnapshot:
            var o = AXReader.Options()
            if let m = p["max"]?.int { o.max = m }
            if let b = p["budgetMs"]?.int { o.budgetMs = b }
            if let e = p["elements"]?.bool { o.elements = e }
            ax.snapshot(o, completion: reply)

        case .inputAct:
            act(p, receivedAt: receivedAt, reply: reply)

        case .waitUntil:
            wait(p, reply: reply)

        case .uiStatus:
            DispatchQueue.main.async {
                var s = self.model.status
                if let v = p["text"]?.string { s.text = v }
                if let v = p["tone"]?.string { s.tone = v }
                if let v = p["state"]?.string { s.state = v }
                if let v = p["mode"]?.string { s.mode = v; if let m = Mode(rawValue: v) { self.model.mode = m } }
                if let v = p["actions"]?.int { s.actions = v }
                if let v = p["maxSteps"]?.int { s.maxSteps = v }
                if let v = p["model"]?.string { s.model = v }
                if let v = p["provider"]?.string { s.provider = v }
                self.model.status = s
            }
            reply(.success([:]))

        case .uiHighlight:
            let rect = CGRect(x: p["x"]?.double ?? 0, y: p["y"]?.double ?? 0, width: p["w"]?.double ?? 0, height: p["h"]?.double ?? 0)
            let label = p["label"]?.string ?? ""
            let kind = p["kind"]?.string ?? "highlight"
            let ttl = p["ttlMs"]?.int
            DispatchQueue.main.async { self.overlay.highlight(rect, label: label, kind: kind, ttlMs: ttl) }
            reply(.success([:]))

        case .uiClear:
            DispatchQueue.main.async { self.overlay.clear() }
            reply(.success([:]))

        case .uiApproval:
            let rows = (p["rows"]?.array ?? []).map { (label: $0["label"]?.string ?? "", value: $0["value"]?.string ?? "") }
            let info = ApprovalInfo(id: p["approvalId"]?.string ?? "", title: p["title"]?.string ?? "", app: p["app"]?.string ?? "",
                                    rows: rows, warning: p["warning"]?.string ?? "")
            let ttl = p["ttlMs"]?.int
            DispatchQueue.main.async { self.approvals.show(info, ttlMs: ttl) }
            reply(.success([:]))

        case .uiApprovalCancel:
            let id = p["approvalId"]?.string ?? ""
            DispatchQueue.main.async { self.approvals.cancel(id) }
            reply(.success([:]))

        case .uiTimeline:
            let item = p["item"] ?? [:]
            DispatchQueue.main.async { self.model.addTimeline(item) }
            reply(.success([:]))

        case .uiMetrics:
            let spans = p["spans"] ?? [:]
            DispatchQueue.main.async { self.model.addMetrics(spans) }
            reply(.success([:]))

        case .uiTranscript:
            let partial = p["partial"]?.string, final = p["final"]?.string
            DispatchQueue.main.async {
                if let f = final { self.model.transcript = f; self.model.transcriptFinal = true } else if let t = partial { self.model.transcript = t; self.model.transcriptFinal = false }
            }
            reply(.success([:]))

        case .uiConfig:
            let cfg = ConfigInfo(models: (p["models"]?.array ?? []).compactMap { $0.string ?? $0["id"]?.string ?? $0["name"]?.string },
                                 model: p["model"]?.string ?? "", provider: p["provider"]?.string ?? "", local: p["local"]?.bool ?? false)
            DispatchQueue.main.async { self.model.config = cfg }
            reply(.success([:]))

        case .audioListen:
            if p["on"]?.bool == true {
                audio.start(locale: p["locale"]?.string) { result in
                    DispatchQueue.main.async { if case .success = result { self.model.listening = true } }
                    reply(result.map { ["listening": .bool($0)] })
                }
            } else {
                audio.stop()
                DispatchQueue.main.async { self.model.listening = false }
                reply(.success(["listening": false]))
            }

        case .permissionsRequest:
            Permissions.request(p["kind"]?.string ?? "") { granted in
                DispatchQueue.main.async { self.checkPermissions() }
                reply(.success(["granted": .bool(granted)]))
            }
        }
    }

    // MARK: Requests

    func helloResult() -> JSON {
        [
            "companionVersion": .string(companionVersion), "protocolVersion": .num(protocolVersion), "pid": .num(Int(getpid())),
            "capabilities": Self.capabilities(), "permissions": PermissionState.current().json,
        ]
    }

    static func capabilities() -> JSON {
        [
            "capture": true, "ax": true, "input": true,
            "audio": .bool(AVCaptureDevice.default(for: .audio) != nil),
            "speech": .bool(SFSpeechRecognizer() != nil),
        ]
    }

    private func stateResult() -> JSON {
        let m = InputEngine.mouseLocation()
        let front = AXReader.front()
        let main = DisplayInfo.info(CGMainDisplayID())
        var cap: [String: JSON] = ["running": .bool(capture.isRunning), "fps": .num(capture.isRunning ? capture.fps : 0)]
        if let li = capture.latestInfo() { cap["lastFrameAgeMs"] = .num((nowMs() - li.at).rounded()) } else { cap["lastFrameAgeMs"] = .null }
        return [
            "mouse": ["x": .num(m.x), "y": .num(m.y)],
            "app": .string(front?.name ?? ""), "bundleId": .opt(front?.bundleId), "pid": .num(Int(front?.pid ?? 0)),
            "screen": ["w": .num(main.bounds.width), "h": .num(main.bounds.height)],
            "displays": .array(DisplayInfo.all().map { $0.json }),
            "locked": .bool(Self.screenIsLocked()), "paused": .bool(session.current?.paused ?? false),
            "capture": .object(cap),
        ]
    }

    static func screenIsLocked() -> Bool {
        guard let d = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        return (d["CGSSessionScreenIsLocked"] as? Bool) ?? false
    }

    private func startSession(_ p: [String: JSON], reply: @escaping (Result<JSON, DiveError>) -> Void) {
        let mode = Mode(rawValue: p["mode"]?.string ?? "") ?? .dryRun
        let requested = p["scope"]?["displayId"]?.int.map { CGDirectDisplayID($0) }
        let displayId = requested ?? selectedDisplay.get()
        guard DisplayInfo.all().contains(where: { $0.id == displayId }) else {
            return reply(.failure(DiveError(.badRequest, "display \(displayId) is not connected")))
        }
        let fps = max(1, min(60, p["fps"]?.int ?? 30))
        capture.stop()
        audio.stop()
        session.start(sessionId: p["sessionId"]?.string ?? "", mode: mode, displayId: displayId)
        DispatchQueue.main.async {
            self.model.sessionActive = true
            self.model.mode = mode
            self.model.paused = false
            self.model.pauseReason = nil
            self.model.timeline = []
            self.model.metrics = []
            self.overlay.clear()
            self.panel.show()
        }
        let display = DisplayInfo.info(displayId)
        var displayJSON: JSON = ["id": .num(Int(display.id)), "x": .num(display.bounds.minX), "y": .num(display.bounds.minY),
                                 "w": .num(display.bounds.width), "h": .num(display.bounds.height), "scale": .num(display.scale)]
        guard CGPreflightScreenCaptureAccess() else {
            server.send(.captureStatus, payload: ["running": false, "reason": "Screen Recording is not granted to Seeker Dive"])
            displayJSON = ["display": displayJSON, "capture": false]
            return reply(.success(displayJSON))
        }
        capture.start(displayId: displayId, fps: fps) { [weak self] result in
            guard let self else { return }
            switch result {
            case .success:
                self.server.send(.captureStatus, payload: ["running": true])
                DispatchQueue.main.async { self.model.captureRunning = true }
                reply(.success(["display": displayJSON, "capture": true]))
            case .failure(let e):
                self.server.send(.captureStatus, payload: ["running": false, "reason": .string(e.message)])
                reply(.success(["display": displayJSON, "capture": false]))
            }
        }
    }

    /// Ends the session: input first (the session is gone, so nothing more is posted), then capture and audio.
    func endSession(reason: String, notify: Bool) {
        let had = session.current != nil
        session.stop()
        capture.stop()
        audio.stop()
        if had && notify { server.send(.sessionEnded, payload: ["reason": .string(reason)]) }
        if had { server.send(.captureStatus, payload: ["running": false, "reason": .string(reason)]) }
        DispatchQueue.main.async {
            self.overlay?.clear()
            self.approvals?.dismiss()
            if had { self.model.resetSessionUI() }
        }
    }

    private func act(_ p: [String: JSON], receivedAt: Double, reply: @escaping (Result<JSON, DiveError>) -> Void) {
        guard let act = ActRequest(p), let step = p["step"]?.object else { return reply(.failure(DiveError(.badRequest, "bad input.act"))) }
        if let e = session.mutate({ ActGate.admit(&$0, act) }) { return reply(.failure(e)) }
        input.queue.async { [self] in
            let front = AXReader.front()
            let ctx = DispatchContext(now: nowMs(), receivedAt: receivedAt, frontBundleId: front?.bundleId, frontApp: front?.name,
                                      secureFocused: act.typesText ? AXReader.secureFieldFocused() : false, trusted: AXIsProcessTrusted())
            if let e = ActGate.dispatch(session.current, act, ctx) { return reply(.failure(e)) }
            let t0 = nowMs()
            session.beginStep(now: t0)
            defer { session.endStep(now: nowMs()); ax.invalidate() }
            do {
                try input.perform(step, shouldAbort: { [session] in session.current?.paused ?? true })
            } catch is InputEngine.Aborted {
                return reply(.failure(DiveError(.takeover, "the step was cut short: the session paused while it ran")))
            } catch let e as DiveError {
                return reply(.failure(e))
            } catch {
                return reply(.failure(DiveError(.internal, error.localizedDescription)))
            }
            let postMs = nowMs() - t0
            let m = InputEngine.mouseLocation()
            if let x = step["x"]?.double, let y = step["y"]?.double {
                let target = step["kind"]?.string == "drag" ? CGPoint(x: step["tx"]?.double ?? x, y: step["ty"]?.double ?? y) : CGPoint(x: x, y: y)
                DispatchQueue.main.async { self.overlay.agentCursor(at: target) }
            }
            reply(.success(["mouse": ["x": .num(m.x), "y": .num(m.y)], "postMs": .num((postMs * 10).rounded() / 10)]))
        }
    }

    private func wait(_ p: [String: JSON], reply: @escaping (Result<JSON, DiveError>) -> Void) {
        guard let pj = p["predicate"], case .success(let pred) = WaitPredicate.parse(pj) else {
            return reply(.failure(DiveError(.badRequest, "bad predicate")))
        }
        let timeout = Double(min(Limits.maxWaitMs, max(0, p["timeoutMs"]?.int ?? 0)))
        work.async { [self] in
            let t0 = nowMs()
            if WaitEval.needsCapture(pred) && !capture.isRunning {
                return reply(.success(["met": false, "waitedMs": 0, "reason": "no_capture"]))
            }
            let startInfo = capture.latestInfo()
            let startGrid = startInfo.flatMap { capture.grid(for: $0.frameId) }
            let needsFocus = pred == .focusChange
            let needsFront: Bool = { if case .frontApp = pred { return true }; return false }()
            func observe() -> WaitObservation {
                let now = nowMs()
                let front = needsFront ? AXReader.front() : nil
                let li = capture.latestInfo()
                var changed = false
                if case .frameChange(let region) = pred, let li, let d = capture.currentDisplay {
                    if let sg = startGrid, let cg = capture.grid(for: li.frameId) {
                        changed = ChangeDetector().changed(sg, cg, bounds: d.region, within: region)
                    } else {
                        changed = li.frameId != startInfo?.frameId
                    }
                }
                return WaitObservation(now: now, frontBundleId: front?.bundleId, frontApp: front?.name, frameId: li?.frameId,
                                       lastFrameAt: li?.at, changedSinceStart: changed,
                                       focusToken: needsFocus ? AXReader.focusToken() : nil)
            }
            var start = observe()
            start.now = t0
            // frameChange compares with the frame at the start; with no frame yet, any first frame counts.
            if startInfo == nil { start.frameId = 0 }
            while true {
                let now = observe()
                if WaitEval.met(pred, start: start, now: now) {
                    return reply(.success(["met": true, "waitedMs": .num((nowMs() - t0).rounded())]))
                }
                if nowMs() - t0 >= timeout {
                    return reply(.success(["met": false, "waitedMs": .num((nowMs() - t0).rounded()), "reason": "timeout"]))
                }
                if session.current?.paused == true {
                    return reply(.success(["met": false, "waitedMs": .num((nowMs() - t0).rounded()), "reason": "paused"]))
                }
                usleep(needsFocus ? 40_000 : 16_000)
            }
        }
    }

    // MARK: Events from the user and the system

    /// Stop from the panel, menu, inspector or hotkey: pause first, then tell Node.
    func userStop(source: String) {
        let hadSession = session.current != nil
        session.pause(.stop)
        server.send(.userStop, payload: ["source": .string(source)])
        DispatchQueue.main.async {
            if hadSession {
                self.model.paused = true
                self.model.pauseReason = "Stopped"
            }
            self.overlay.clear()
            self.approvals.stopPressed()
        }
    }

    func userPause() {
        guard session.current != nil else { return }
        session.pause(.user)
        server.send(.userPause)
        model.paused = true
        model.pauseReason = "Paused by you"
    }

    func userResume() {
        // Node answers with session.resume, which is what lets input run again.
        server.send(.userResume)
        if !server.hasClient { model.paused = false; model.pauseReason = nil }
    }

    func userMode(_ mode: Mode) {
        model.mode = mode
        // A step down (to guide or dry run) applies at once; going up to drive waits for Node's session.mode.
        if mode != .drive { _ = session.setMode(mode) }
        server.send(.userMode, payload: ["mode": .string(mode.rawValue)])
    }

    /// Fills the Model menu from `seeker dive-models`; at most once a minute unless `force`.
    private var modelsFetched: Date?
    func refreshModels(force: Bool = false) {
        if model.modelsLoading { return }
        if !force, let at = modelsFetched, Date().timeIntervalSince(at) < 60, !model.modelGroups.isEmpty { return }
        model.modelsLoading = true
        Launcher.listModels { result in
            DispatchQueue.main.async {
                self.model.modelsLoading = false
                guard let (current, groups) = result else { return }
                self.modelsFetched = Date()
                self.model.modelDefault = current
                self.model.modelGroups = groups
            }
        }
    }

    /// The composer's Return.
    func submit(_ raw: String) {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        model.composerText = ""
        if !server.hasClient {
            switch Launcher.start(task: text, mode: model.mode, model: model.pickedModel) {
            case .started:
                model.notice = nil
                model.status = StatusInfo(text: "Starting SEEKER…", tone: "working", state: "preparing")
            case .noConfig:
                model.notice = "Run `seeker dive` once in a terminal so Seeker Dive knows how to start SEEKER."
            case .failed(let why):
                model.notice = "Could not start SEEKER: \(why)"
            }
            return
        }
        if model.status.isIdle && !model.paused {
            server.send(.userIntent, payload: ["text": .string(text), "mode": .string(model.mode.rawValue)])
            model.status.text = text
        } else {
            server.send(.userSteer, payload: ["text": .string(text)])
        }
    }

    func approvalDecision(_ id: String, approved: Bool) {
        server.send(.approvalDecision, payload: ["approvalId": .string(id), "approved": .bool(approved)])
    }

    /// The panel's microphone: local listening through the same audio path; speech events go to Node.
    func toggleListening() {
        if model.listening {
            audio.stop()
            model.listening = false
        } else {
            audio.start(locale: nil) { result in
                DispatchQueue.main.async {
                    switch result {
                    case .success: self.model.listening = true
                    case .failure(let e): self.model.notice = e.message
                    }
                }
            }
        }
    }

    private func speechEvent(_ name: EventName, _ payload: JSON) {
        server.send(name, payload: payload)
        DispatchQueue.main.async {
            switch name {
            case .speechLevel: self.model.pushLevel(payload["db"]?.double ?? -80)
            case .speechPartial: self.model.transcript = payload["text"]?.string ?? ""; self.model.transcriptFinal = false
            case .speechFinal:
                let t = payload["text"]?.string ?? ""
                self.model.transcript = t
                self.model.transcriptFinal = true
                // Without SEEKER connected, a spoken sentence lands in the composer to send by hand.
                if !self.model.connected { self.model.composerText = t }
            case .speechError: self.model.notice = payload["message"]?.string
            default: break
            }
        }
    }

    private func physicalInput(_ source: String) {
        guard session.takeoverApplies(now: nowMs()) else { return }
        guard session.pause(.takeover) else { return }
        server.send(.takeover, payload: ["source": .string(source)])
        model.paused = true
        model.pauseReason = source == "keyboard" ? "You pressed a key" : "You moved the mouse"
        overlay.clear()
    }

    private func screenLocked(_ isLocked: Bool) {
        locked.set(isLocked)
        server.send(.screenLocked, payload: ["locked": .bool(isLocked)])
        if isLocked { endSession(reason: "locked", notify: true) }
    }

    private func checkPermissions() {
        let now = PermissionState.current()
        model.permissions = now
        guard now != lastPermissions else { return }
        let lost = (lastPermissions.screen && !now.screen) || (lastPermissions.accessibility && !now.accessibility)
        lastPermissions = now
        server.send(.permissionChanged, payload: now.json)
        if lost { endSession(reason: "permission", notify: true) }
    }
}
