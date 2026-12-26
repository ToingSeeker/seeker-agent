import XCTest
@testable import SeekerDiveCore

private func line(_ s: String) -> Data { Data(s.utf8) }

private func decode(_ s: String) -> Result<Request, RequestDecodeError> { Envelope.decodeRequest(line(s)) }

private func code(_ r: Result<Request, RequestDecodeError>) -> ErrorCode? {
    if case .failure(let e) = r { return e.error.code }
    return nil
}

final class EnvelopeTests: XCTestCase {
    func testDecodesValidRequest() throws {
        let r = try decode(#"{"v":1,"id":"n-1","type":"capture.frame","payload":{"maxSide":1280,"quality":0.7}}"#).get()
        XCTAssertEqual(r.id, "n-1")
        XCTAssertEqual(r.type, .captureFrame)
        XCTAssertEqual(r["maxSide"]?.int, 1280)
    }

    func testPayloadMayBeOmitted() throws {
        let r = try decode(#"{"v":1,"id":"a","type":"state.get"}"#).get()
        XCTAssertEqual(r.payload, [:])
    }

    func testRejectsBadEnvelope() {
        XCTAssertEqual(code(decode("not json")), .badRequest)
        XCTAssertEqual(code(decode(#"[1,2]"#)), .badRequest)
        XCTAssertEqual(code(decode(#"{"v":2,"id":"a","type":"state.get"}"#)), .badRequest)
        XCTAssertEqual(code(decode(#"{"v":1,"id":"","type":"state.get"}"#)), .badRequest)
        XCTAssertEqual(code(decode(#"{"v":1,"id":7,"type":"state.get"}"#)), .badRequest)
        XCTAssertEqual(code(decode(#"{"v":1,"id":"a","type":"rm.rf"}"#)), .badRequest)
        XCTAssertEqual(code(decode(#"{"v":1,"id":"a","type":"state.get","payload":[]}"#)), .badRequest)
        let longId = String(repeating: "x", count: 65)
        XCTAssertEqual(code(decode(#"{"v":1,"id":"\#(longId)","type":"state.get"}"#)), .badRequest)
    }

    func testErrorKeepsIdWhenReadable() {
        if case .failure(let e) = decode(#"{"v":1,"id":"n-9","type":"capture.frame","payload":{"maxSide":10}}"#) {
            XCTAssertEqual(e.id, "n-9")
            XCTAssertEqual(e.error.code, .badRequest)
        } else { XCTFail("expected failure") }
    }

    func testHelloRequiresTokenAndVersion() {
        XCTAssertEqual(code(decode(#"{"v":1,"id":"h","type":"hello","payload":{"protocolVersion":1}}"#)), .badRequest)
        XCTAssertEqual(code(decode(#"{"v":1,"id":"h","type":"hello","payload":{"token":"abc"}}"#)), .badRequest)
        XCTAssertNil(code(decode(#"{"v":1,"id":"h","type":"hello","payload":{"token":"abc","protocolVersion":1,"client":"seeker"}}"#)))
    }

    func testSessionStartRules() {
        XCTAssertNil(code(decode(#"{"v":1,"id":"s","type":"session.start","payload":{"sessionId":"x","mode":"dry-run","scope":{"displayId":1},"fps":30}}"#)))
        XCTAssertEqual(code(decode(#"{"v":1,"id":"s","type":"session.start","payload":{"sessionId":"x","mode":"yolo"}}"#)), .badRequest)
        XCTAssertEqual(code(decode(#"{"v":1,"id":"s","type":"session.start","payload":{"mode":"drive"}}"#)), .badRequest)
        XCTAssertEqual(code(decode(#"{"v":1,"id":"s","type":"session.start","payload":{"sessionId":"x","mode":"drive","fps":240}}"#)), .badRequest)
    }

    func testCaptureFrameRanges() {
        XCTAssertEqual(code(decode(#"{"v":1,"id":"c","type":"capture.frame","payload":{"maxSide":5000}}"#)), .badRequest)
        XCTAssertEqual(code(decode(#"{"v":1,"id":"c","type":"capture.frame","payload":{"quality":0.01}}"#)), .badRequest)
        XCTAssertEqual(code(decode(#"{"v":1,"id":"c","type":"capture.frame","payload":{"ifChangedSince":1.5}}"#)), .badRequest)
        XCTAssertEqual(code(decode(#"{"v":1,"id":"c","type":"capture.frame","payload":{"zoom":{"x":0,"y":0,"w":-1,"h":5}}}"#)), .badRequest)
        XCTAssertNil(code(decode(#"{"v":1,"id":"c","type":"capture.frame","payload":{"maxSide":64,"quality":1,"zoom":{"x":0,"y":0,"w":10,"h":5},"ifChangedSince":3}}"#)))
    }

    func testInputActStepRules() {
        func act(_ step: String, extra: String = "") -> ErrorCode? {
            code(decode(#"{"v":1,"id":"i","type":"input.act","payload":{"actionId":"a1","intentRevision":0\#(extra),"step":\#(step)}}"#))
        }
        XCTAssertNil(act(#"{"kind":"click","x":1,"y":2,"clicks":2,"button":"right"}"#))
        XCTAssertNil(act(#"{"kind":"press","key":"return","modifiers":["cmd","shift"]}"#))
        XCTAssertNil(act(#"{"kind":"press","code":36}"#))
        XCTAssertNil(act(#"{"kind":"scroll","x":1,"y":2,"dy":-50}"#))
        XCTAssertNil(act(#"{"kind":"type","text":"hi\n"}"#, extra: #","ttlMs":500,"expect":{"bundleId":"com.apple.TextEdit"}"#))
        XCTAssertEqual(act(#"{"kind":"click","x":1,"y":2,"clicks":4}"#), .badRequest)
        XCTAssertEqual(act(#"{"kind":"click","x":1}"#), .badRequest)
        XCTAssertEqual(act(#"{"kind":"scroll","x":1,"y":2,"dy":51}"#), .badRequest)
        XCTAssertEqual(act(#"{"kind":"press","key":"return","modifiers":["hyper"]}"#), .badRequest)
        XCTAssertEqual(act(#"{"kind":"press","key":"notakeyatall"}"#), .badRequest)
        XCTAssertEqual(act(#"{"kind":"press","code":200}"#), .badRequest)
        XCTAssertEqual(act(#"{"kind":"press"}"#), .badRequest)
        XCTAssertEqual(act(#"{"kind":"shell","cmd":"rm"}"#), .badRequest)
        XCTAssertEqual(act(#"{"kind":"type","text":"\#(String(repeating: "a", count: 2001))"}"#), .badRequest)
        XCTAssertEqual(act(#"{"kind":"move","x":1,"y":2}"#, extra: #","ttlMs":0"#), .badRequest)
        XCTAssertEqual(act(#"{"kind":"move","x":1,"y":2}"#, extra: #","ttlMs":60001"#), .badRequest)
    }

    func testWaitUntilRules() {
        XCTAssertNil(code(decode(#"{"v":1,"id":"w","type":"wait.until","payload":{"predicate":{"kind":"stable","quietMs":200},"timeoutMs":2000}}"#)))
        XCTAssertEqual(code(decode(#"{"v":1,"id":"w","type":"wait.until","payload":{"predicate":{"kind":"stable"},"timeoutMs":10001}}"#)), .badRequest)
        XCTAssertEqual(code(decode(#"{"v":1,"id":"w","type":"wait.until","payload":{"predicate":{"kind":"sleep"},"timeoutMs":100}}"#)), .badRequest)
        XCTAssertEqual(code(decode(#"{"v":1,"id":"w","type":"wait.until","payload":{"predicate":{"kind":"frontApp"},"timeoutMs":100}}"#)), .badRequest)
        XCTAssertEqual(code(decode(#"{"v":1,"id":"w","type":"wait.until","payload":{"predicate":{"kind":"stable"}}}"#)), .badRequest)
    }

    func testApprovalRequiresIdAndTitle() {
        XCTAssertEqual(code(decode(#"{"v":1,"id":"p","type":"ui.approval","payload":{"title":"Send"}}"#)), .badRequest)
        XCTAssertNil(code(decode(#"{"v":1,"id":"p","type":"ui.approval","payload":{"approvalId":"x","title":"Send","rows":[{"label":"To","value":"a"}]}}"#)))
    }

    func testResponseAndEventEncoding() throws {
        let r = try JSON.parse(Envelope.response(re: "n-1", result: ["a": 1]).dropLast())
        XCTAssertEqual(r["re"]?.string, "n-1")
        XCTAssertEqual(r["ok"]?.bool, true)
        XCTAssertEqual(r["v"]?.int, 1)
        let e = try JSON.parse(Envelope.error(re: "n-2", DiveError(.paused, "why")).dropLast())
        XCTAssertEqual(e["ok"]?.bool, false)
        XCTAssertEqual(e["error"]?["code"]?.string, "paused")
        let ev = Envelope.event(.userStop, at: 1234.56, payload: ["source": "panel"])
        XCTAssertEqual(ev.last, 0x0A)
        let evj = try JSON.parse(ev.dropLast())
        XCTAssertEqual(evj["event"]?.string, "user.stop")
        XCTAssertEqual(evj["payload"]?["source"]?.string, "panel")
        XCTAssertFalse(String(decoding: Envelope.response(re: "x", result: ["b": "a/b"]), as: UTF8.self).contains(#"\/"#))
    }

    func testBooleansStayBooleans() throws {
        let j = try JSON.parse(line(#"{"a":true,"b":1,"c":0}"#))
        XCTAssertEqual(j["a"], .bool(true))
        XCTAssertEqual(j["b"], .number(1))
        XCTAssertEqual(j["c"]?.bool, nil)
    }
}

final class SizeCapTests: XCTestCase {
    func testLineBufferSplitsLines() throws {
        var b = LineBuffer()
        XCTAssertEqual(try b.append(line("{\"a\":1}\n{\"b\"")).count, 1)
        let rest = try b.append(line(":2}\r\n\n"))
        XCTAssertEqual(rest, [line("{\"b\":2}")])
        XCTAssertTrue(b.pending.isEmpty)
    }

    func testInboundCapClosesOnLongLine() {
        var b = LineBuffer(maxLine: 16)
        XCTAssertThrowsError(try b.append(Data(repeating: 0x61, count: 17)))
        var c = LineBuffer(maxLine: 16)
        XCTAssertThrowsError(try c.append(Data(repeating: 0x61, count: 20) + line("\n")))
        var d = LineBuffer(maxLine: 16)
        XCTAssertNoThrow(try d.append(Data(repeating: 0x61, count: 16) + line("\n")))
    }

    func testDefaultInboundCapIs256KiB() {
        XCTAssertEqual(Limits.maxInboundLine, 262_144)
        var b = LineBuffer()
        XCTAssertNoThrow(try b.append(Data(repeating: 0x61, count: 262_144)))
        XCTAssertThrowsError(try b.append(Data([0x61])))
        XCTAssertEqual(code(Envelope.decodeRequest(Data(repeating: 0x20, count: 262_145))), .badRequest)
    }

    func testOutboundCap() throws {
        XCTAssertEqual(Limits.maxOutboundLine, 16 * 1024 * 1024)
        let small = Envelope.response(re: "a")
        XCTAssertEqual(Envelope.capped(small, re: "a"), small)
        let big = Data(count: Limits.maxOutboundLine + 1)
        let capped = try JSON.parse(Envelope.capped(big, re: "a").dropLast())
        XCTAssertEqual(capped["error"]?["code"]?.string, "internal")
        XCTAssertEqual(capped["re"]?.string, "a")
    }
}

final class ReplayTests: XCTestCase {
    func testMessageIdsAreSingleUse() {
        var g = ReplayGuard()
        XCTAssertTrue(g.admit("n-1"))
        XCTAssertTrue(g.admit("n-2"))
        XCTAssertFalse(g.admit("n-1"))
        XCTAssertEqual(g.count, 2)
    }

    func testCapacityForgetsOldestOnly() {
        var g = ReplayGuard(capacity: 4)
        for i in 0..<5 { XCTAssertTrue(g.admit("m\(i)")) }
        XCTAssertFalse(g.admit("m4"))
        XCTAssertFalse(g.admit("m3"))
    }

    func testActionIdsAreSingleUsePerSession() {
        var s: SessionState? = SessionState(sessionId: "s", mode: .drive)
        let a = ActRequest(actionId: "a1", intentRevision: 0, ttlMs: nil, expectBundleId: nil, expectApp: nil, typesText: false)
        XCTAssertNil(ActGate.admit(&s, a))
        XCTAssertEqual(ActGate.admit(&s, a)?.code, .duplicateAction)
        // A new session starts with no used ids.
        var s2: SessionState? = SessionState(sessionId: "s2", mode: .drive)
        XCTAssertNil(ActGate.admit(&s2, a))
    }
}

final class GateTests: XCTestCase {
    func ctx(now: Double = 100, receivedAt: Double = 100, bundle: String? = "com.apple.TextEdit", app: String? = "TextEdit", secure: Bool = false, trusted: Bool = true) -> DispatchContext {
        DispatchContext(now: now, receivedAt: receivedAt, frontBundleId: bundle, frontApp: app, secureFocused: secure, trusted: trusted)
    }
    func act(_ id: String = "a", rev: Int = 0, ttl: Int? = nil, bundle: String? = nil, app: String? = nil, text: Bool = false) -> ActRequest {
        ActRequest(actionId: id, intentRevision: rev, ttlMs: ttl, expectBundleId: bundle, expectApp: app, typesText: text)
    }

    func testNoSession() {
        var s: SessionState? = nil
        XCTAssertEqual(ActGate.admit(&s, act())?.code, .noSession)
        XCTAssertEqual(ActGate.dispatch(nil, act(), ctx())?.code, .noSession)
    }

    func testPausedRefusesUntilResume() {
        let c = SessionController()
        c.start(sessionId: "s", mode: .drive, displayId: nil)
        XCTAssertTrue(c.pause(.takeover))
        XCTAssertFalse(c.pause(.takeover), "second pause does not report again")
        c.mutate { s in XCTAssertEqual(ActGate.admit(&s, act("a1"))?.code, .paused) }
        XCTAssertEqual(ActGate.dispatch(c.current, act("a1"), ctx())?.code, .paused)
        XCTAssertTrue(c.resume(intentRevision: 0))
        c.mutate { s in XCTAssertNil(ActGate.admit(&s, act("a2"))) }
        XCTAssertNil(ActGate.dispatch(c.current, act("a2"), ctx()))
    }

    func testStopOverridesPauseReason() {
        let c = SessionController()
        c.start(sessionId: "s", mode: .drive, displayId: nil)
        c.pause(.takeover)
        c.pause(.stop)
        XCTAssertEqual(c.current?.pauseReason, .stop)
    }

    func testRevisionGate() {
        let c = SessionController()
        c.start(sessionId: "s", mode: .drive, displayId: nil)
        XCTAssertEqual(c.setIntent(3), 3)
        XCTAssertEqual(c.setIntent(2), 3, "revision never goes back")
        c.mutate { s in XCTAssertEqual(ActGate.admit(&s, act("old", rev: 2))?.code, .staleRevision) }
        c.mutate { s in XCTAssertNil(ActGate.admit(&s, act("new", rev: 3))) }
        // Revision moves on while the action is queued.
        _ = c.setIntent(4)
        XCTAssertEqual(ActGate.dispatch(c.current, act("new", rev: 3), ctx())?.code, .staleRevision)
        XCTAssertTrue(c.resume(intentRevision: 6))
        XCTAssertEqual(c.current?.intentRevision, 6)
    }

    func testOnlyDrivePostsInput() {
        for mode in [Mode.dryRun, .guide] {
            var s: SessionState? = SessionState(sessionId: "s", mode: mode)
            XCTAssertEqual(ActGate.admit(&s, act())?.code, .badRequest)
            XCTAssertEqual(ActGate.dispatch(s, act(), ctx())?.code, .badRequest)
        }
    }

    func testExpiry() {
        let s = SessionState(sessionId: "s", mode: .drive)
        XCTAssertNil(ActGate.dispatch(s, act(ttl: 500), ctx(now: 1400, receivedAt: 1000)))
        XCTAssertEqual(ActGate.dispatch(s, act(ttl: 500), ctx(now: 1501, receivedAt: 1000))?.code, .expired)
    }

    func testWrongApp() {
        let s = SessionState(sessionId: "s", mode: .drive)
        XCTAssertNil(ActGate.dispatch(s, act(bundle: "com.apple.TextEdit"), ctx()))
        XCTAssertEqual(ActGate.dispatch(s, act(bundle: "com.apple.Mail"), ctx())?.code, .wrongApp)
        XCTAssertNil(ActGate.dispatch(s, act(app: "textedit"), ctx()))
        XCTAssertEqual(ActGate.dispatch(s, act(app: "Mail"), ctx())?.code, .wrongApp)
    }

    func testSecureFieldAndTrust() {
        let s = SessionState(sessionId: "s", mode: .drive)
        XCTAssertEqual(ActGate.dispatch(s, act(text: true), ctx(secure: true))?.code, .secureField)
        XCTAssertNil(ActGate.dispatch(s, act(text: false), ctx(secure: true)))
        XCTAssertEqual(ActGate.dispatch(s, act(), ctx(trusted: false))?.code, .notTrusted)
    }

    func testActRequestTypesText() {
        func req(_ step: JSON) -> ActRequest { ActRequest(["actionId": "a", "intentRevision": 0, "step": step])! }
        XCTAssertTrue(req(["kind": "type", "text": "x"]).typesText)
        XCTAssertTrue(req(["kind": "press", "key": "a"]).typesText)
        XCTAssertTrue(req(["kind": "press", "key": "a", "modifiers": ["shift"]]).typesText)
        XCTAssertFalse(req(["kind": "press", "key": "a", "modifiers": ["cmd"]]).typesText)
        XCTAssertFalse(req(["kind": "press", "key": "v", "modifiers": ["ctrl"]]).typesText)
        XCTAssertFalse(req(["kind": "press", "key": "return"]).typesText)
        XCTAssertFalse(req(["kind": "press", "key": "tab"]).typesText)
        XCTAssertFalse(req(["kind": "click", "x": 1, "y": 1]).typesText)
    }

    func testTakeoverWindow() {
        let c = SessionController()
        XCTAssertFalse(c.takeoverApplies(now: 0))
        c.start(sessionId: "s", mode: .drive, displayId: nil)
        XCTAssertFalse(c.takeoverApplies(now: 0), "no action yet")
        c.beginStep(now: 1000)
        XCTAssertTrue(c.takeoverApplies(now: 9000), "a step in flight")
        c.endStep(now: 1100)
        XCTAssertTrue(c.takeoverApplies(now: 3000))
        XCTAssertFalse(c.takeoverApplies(now: 3200))
        XCTAssertTrue(c.setMode(.guide))
        c.beginStep(now: 5000)
        XCTAssertFalse(c.takeoverApplies(now: 5000), "only drive sessions")
    }
}

final class KeyMapTests: XCTestCase {
    func testNamedKeys() {
        let expect: [String: UInt16] = [
            "return": 36, "enter": 76, "tab": 48, "space": 49, "delete": 51, "backspace": 51, "forwarddelete": 117,
            "escape": 53, "esc": 53, "left": 123, "right": 124, "down": 125, "up": 126, "home": 115, "end": 119,
            "pageup": 116, "pagedown": 121, "f1": 122, "f5": 96, "f12": 111, "Return": 36, "ESC": 53,
        ]
        for (k, c) in expect { XCTAssertEqual(KeyMap.lookup(k)?.code, c, k) }
        XCTAssertNil(KeyMap.lookup("f13"))
        XCTAssertNil(KeyMap.lookup("hyper"))
    }

    func testCharacters() {
        XCTAssertEqual(KeyMap.lookup("a"), KeyStroke(code: 0, character: true))
        XCTAssertEqual(KeyMap.lookup("A"), KeyStroke(code: 0, shift: true, character: true))
        XCTAssertEqual(KeyMap.lookup("s")?.code, 1)
        XCTAssertEqual(KeyMap.lookup("1")?.code, 18)
        XCTAssertEqual(KeyMap.lookup("0")?.code, 29)
        XCTAssertEqual(KeyMap.lookup("/")?.code, 44)
        XCTAssertEqual(KeyMap.lookup("?"), KeyStroke(code: 44, shift: true, character: true))
        XCTAssertEqual(KeyMap.lookup("!"), KeyStroke(code: 18, shift: true, character: true))
        XCTAssertEqual(KeyMap.lookup("`")?.code, 50)
        XCTAssertNil(KeyMap.lookup("é"))
    }

    func testResolvePressFlags() {
        let r = KeyMap.resolvePress(key: "s", code: nil, modifiers: [.cmd])!
        XCTAssertEqual(r.code, 1)
        XCTAssertEqual(r.flags, 0x10_0000)
        let r2 = KeyMap.resolvePress(key: "4", code: nil, modifiers: [.cmd, .shift])!
        XCTAssertEqual(r2.code, 21)
        XCTAssertEqual(r2.flags, 0x10_0000 | 0x2_0000)
        let r3 = KeyMap.resolvePress(key: "?", code: nil, modifiers: [])!
        XCTAssertEqual(r3.flags, 0x2_0000, "shifted character adds shift")
        let r4 = KeyMap.resolvePress(key: nil, code: 36, modifiers: [.option, .ctrl])!
        XCTAssertEqual(r4.code, 36)
        XCTAssertEqual(r4.flags, 0x8_0000 | 0x4_0000)
        XCTAssertFalse(r4.character)
        XCTAssertNil(KeyMap.resolvePress(key: "nope", code: nil, modifiers: []))
    }
}

final class ChangeDetectionTests: XCTestCase {
    let bounds = Region(x: 0, y: 0, w: 1600, h: 1000)

    func testIdenticalGridsHaveNoChange() {
        let a = LumaGrid(width: 160, height: 100, fill: 40)
        XCTAssertTrue(ChangeDetector().regions(a, a, bounds: bounds).isEmpty)
    }

    func testToleratesNoise() {
        let a = LumaGrid(width: 160, height: 100, fill: 100)
        var b = a
        var seed: UInt64 = 42
        for i in 0..<b.pixels.count {
            seed = seed &* 6364136223846793005 &+ 1442695040888963407
            b.pixels[i] = UInt8(Int(b.pixels[i]) + Int(seed >> 62) - 1) // ±1-2 levels
        }
        XCTAssertTrue(ChangeDetector().regions(a, b, bounds: bounds).isEmpty)
    }

    func testReportsChangedRegionInPoints() {
        let a = LumaGrid(width: 160, height: 100, fill: 30)
        var b = a
        for y in 40..<44 { for x in 80..<88 { b[x, y] = 200 } }
        let rs = ChangeDetector().regions(a, b, bounds: bounds)
        XCTAssertEqual(rs.count, 1)
        // Cells are 10 points; tiles of 4 cells are 40 points: x 80..88 → tiles 20,21 → 800..880.
        XCTAssertEqual(rs[0], Region(x: 800, y: 400, w: 80, h: 40))
    }

    func testOffsetBoundsAndSeparateRegions() {
        let a = LumaGrid(width: 160, height: 100, fill: 30)
        var b = a
        b[0, 0] = 250
        b[159, 99] = 250
        let rs = ChangeDetector().regions(a, b, bounds: Region(x: -1600, y: 100, w: 1600, h: 1000))
        XCTAssertEqual(rs.count, 2)
        XCTAssertTrue(rs.contains(Region(x: -1600, y: 100, w: 40, h: 40)))
        XCTAssertTrue(rs.contains(Region(x: -40, y: 1060, w: 40, h: 40)))
    }

    func testSmallTextChangeIsSeen() {
        // One cell changing by ~12 levels (a typed character) must count.
        let a = LumaGrid(width: 160, height: 100, fill: 230)
        var b = a
        b[10, 10] = 218
        XCTAssertFalse(ChangeDetector().regions(a, b, bounds: bounds).isEmpty)
    }

    func testChangedWithinRegion() {
        let a = LumaGrid(width: 160, height: 100, fill: 30)
        var b = a
        b[5, 5] = 255
        let d = ChangeDetector()
        XCTAssertTrue(d.changed(a, b, bounds: bounds))
        XCTAssertTrue(d.changed(a, b, bounds: bounds, within: Region(x: 0, y: 0, w: 100, h: 100)))
        XCTAssertFalse(d.changed(a, b, bounds: bounds, within: Region(x: 800, y: 500, w: 100, h: 100)))
    }

    func testRegionCountIsBounded() {
        let a = LumaGrid(width: 160, height: 100, fill: 0)
        var b = a
        for ty in stride(from: 0, to: 100, by: 8) { for tx in stride(from: 0, to: 160, by: 8) { b[tx, ty] = 255 } }
        let rs = ChangeDetector().regions(a, b, bounds: bounds, maxRegions: 16)
        XCTAssertEqual(rs.count, 16)
    }

    func testGridFromBGRA() {
        // 4×2 pixels: left half white, right half black.
        var px: [UInt8] = []
        for _ in 0..<2 { px += [255, 255, 255, 255, 255, 255, 255, 255, 0, 0, 0, 255, 0, 0, 0, 255] }
        let g = px.withUnsafeBufferPointer { LumaGrid.fromBGRA($0.baseAddress!, width: 4, height: 2, bytesPerRow: 16, gridWidth: 2, gridHeight: 1, step: 1) }
        XCTAssertEqual(g.pixels[0], 255)
        XCTAssertEqual(g.pixels[1], 0)
    }

    func testHistory() {
        var h = GridHistory(capacity: 2)
        h.add(frameId: 1, grid: LumaGrid(width: 1, height: 1, fill: 1))
        h.add(frameId: 2, grid: LumaGrid(width: 1, height: 1, fill: 2))
        h.add(frameId: 3, grid: LumaGrid(width: 1, height: 1, fill: 3))
        XCTAssertNil(h.grid(for: 1))
        XCTAssertEqual(h.grid(for: 2)?.pixels, [2])
        XCTAssertEqual(h.latest?.frameId, 3)
    }
}

final class FrameMathTests: XCTestCase {
    func testFullFrameAtMostOnePixelPerPoint() {
        let p = FrameMath.plan(display: Region(x: 0, y: 0, w: 1728, h: 1117), zoom: nil, maxSide: 4096)!
        XCTAssertEqual(p.scale, 1)
        XCTAssertEqual(p.width, 1728)
        let q = FrameMath.plan(display: Region(x: 0, y: 0, w: 1728, h: 1117), zoom: nil, maxSide: 864)!
        XCTAssertEqual(q.scale, 0.5)
        XCTAssertEqual(q.height, 559)
    }

    func testZoomUpToTwoAndClipped() {
        let p = FrameMath.plan(display: Region(x: 0, y: 0, w: 1000, h: 800), zoom: Region(x: 900, y: 700, w: 200, h: 200), maxSide: 1280)!
        XCTAssertEqual(p.region, Region(x: 900, y: 700, w: 100, h: 100))
        XCTAssertEqual(p.scale, 2)
        XCTAssertEqual(p.width, 200)
        XCTAssertNil(FrameMath.plan(display: Region(x: 0, y: 0, w: 1000, h: 800), zoom: Region(x: 2000, y: 0, w: 10, h: 10), maxSide: 1280))
    }
}

final class WaitTests: XCTestCase {
    func testParse() {
        XCTAssertEqual(try WaitPredicate.parse(["kind": "stable", "quietMs": 250]).get(), .stable(quietMs: 250))
        XCTAssertEqual(try WaitPredicate.parse(["kind": "frontApp", "bundleId": "x"]).get(), .frontApp(bundleId: "x", app: nil))
        XCTAssertEqual(try WaitPredicate.parse(["kind": "frameChange", "region": ["x": 1, "y": 2, "w": 3, "h": 4]]).get(),
                       .frameChange(region: Region(x: 1, y: 2, w: 3, h: 4)))
        XCTAssertEqual(try WaitPredicate.parse(["kind": "focusChange"]).get(), .focusChange)
        XCTAssertThrowsError(try WaitPredicate.parse(["kind": "stable", "quietMs": 20000]).get())
    }

    func testFrontApp() {
        let p = WaitPredicate.frontApp(bundleId: "com.apple.Notes", app: nil)
        let s = WaitObservation(now: 0, frontBundleId: "com.apple.Finder")
        XCTAssertFalse(WaitEval.met(p, start: s, now: s))
        XCTAssertTrue(WaitEval.met(p, start: s, now: WaitObservation(now: 10, frontBundleId: "com.apple.Notes")))
    }

    func testFrameChange() {
        let p = WaitPredicate.frameChange(region: nil)
        let s = WaitObservation(now: 0, frameId: 5)
        XCTAssertFalse(WaitEval.met(p, start: s, now: WaitObservation(now: 5, frameId: 5, changedSinceStart: false)))
        XCTAssertFalse(WaitEval.met(p, start: s, now: WaitObservation(now: 5, frameId: 6, changedSinceStart: false)), "a new frame outside the region")
        XCTAssertTrue(WaitEval.met(p, start: s, now: WaitObservation(now: 5, frameId: 6, changedSinceStart: true)))
    }

    func testStable() {
        let p = WaitPredicate.stable(quietMs: 300)
        let s = WaitObservation(now: 1000, frameId: 1, lastFrameAt: 900)
        XCTAssertFalse(WaitEval.met(p, start: s, now: WaitObservation(now: 1100, frameId: 1, lastFrameAt: 900)))
        XCTAssertTrue(WaitEval.met(p, start: s, now: WaitObservation(now: 1200, frameId: 1, lastFrameAt: 900)))
        XCTAssertFalse(WaitEval.met(p, start: s, now: WaitObservation(now: 1300, frameId: 2, lastFrameAt: 1250)))
    }

    func testFocusChange() {
        let s = WaitObservation(now: 0, focusToken: "a")
        XCTAssertFalse(WaitEval.met(.focusChange, start: s, now: WaitObservation(now: 1, focusToken: "a")))
        XCTAssertTrue(WaitEval.met(.focusChange, start: s, now: WaitObservation(now: 1, focusToken: "b")))
    }
}

final class AXFormatTests: XCTestCase {
    func testSecureValueNeverIncluded() {
        let e = AXFormat.element(.init(role: "AXTextField", subrole: "AXSecureTextField", title: "Password", value: "hunter2", x: 1, y: 2, w: 3, h: 4))!
        XCTAssertEqual(e["secure"], .bool(true))
        XCTAssertEqual(e["value"], .null)
        XCTAssertFalse(String(decoding: e.encoded(), as: UTF8.self).contains("hunter2"))
    }

    func testNameRuleAndFilter() {
        let b = AXFormat.element(.init(role: "AXButton", description: "button", roleDescription: "button", value: "x", x: 0, y: 0, w: 10, h: 10))!
        XCTAssertEqual(b["name"]?.string, "", "description equal to role description is dropped")
        XCTAssertEqual(b["value"], .null, "only text roles carry values")
        let t = AXFormat.element(.init(role: "AXStaticText", title: "", description: "Hello", value: String(repeating: "v", count: 100), x: 0, y: 0, w: 1, h: 1))!
        XCTAssertEqual(t["name"]?.string, "Hello")
        XCTAssertEqual(t["value"]?.string?.count, 80)
        XCTAssertNil(AXFormat.element(.init(role: "AXGroup", x: 0, y: 0, w: 10, h: 10)))
        XCTAssertNil(AXFormat.element(.init(role: "AXButton", x: 0, y: 0, w: 0, h: 10)))
    }
}
