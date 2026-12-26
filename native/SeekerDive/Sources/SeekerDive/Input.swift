import AppKit
import CoreGraphics
import SeekerDiveCore

/// Posts mouse and keyboard events. Every event carries eventSourceUserData = 0x5EECD1FE so the takeover tap can
/// tell it from physical input. `shouldAbort` is checked between the parts of a long step (drag, typing).
final class InputEngine {
    let queue = DispatchQueue(label: "dev.seeker.dive.input", qos: .userInteractive)
    private let source: CGEventSource? = {
        let s = CGEventSource(stateID: .hidSystemState)
        s?.userData = syntheticEventMagic
        return s
    }()

    struct Aborted: Error {}

    static func mouseLocation() -> CGPoint {
        CGEvent(source: nil)?.location ?? .zero
    }

    static func onSomeDisplay(_ p: CGPoint) -> Bool {
        var count: UInt32 = 0
        var id: CGDirectDisplayID = 0
        return CGGetDisplaysWithPoint(p, 1, &id, &count) == .success && count > 0
    }

    private func post(_ e: CGEvent?) {
        guard let e else { return }
        e.setIntegerValueField(.eventSourceUserData, value: syntheticEventMagic)
        e.post(tap: .cghidEventTap)
    }

    private func mouse(_ type: CGEventType, _ p: CGPoint, _ button: CGMouseButton = .left, clicks: Int64 = 0) {
        let e = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: p, mouseButton: button)
        if clicks > 0 { e?.setIntegerValueField(.mouseEventClickState, value: clicks) }
        post(e)
    }

    private func key(_ code: UInt16, down: Bool, flags: UInt64) {
        let e = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down)
        e?.flags = CGEventFlags(rawValue: flags)
        post(e)
    }

    /// Runs one step. Returns nothing; throws Aborted when `shouldAbort` turned true midway, or DiveError.
    func perform(_ step: [String: JSON], shouldAbort: () -> Bool) throws {
        guard let kind = step["kind"]?.string.flatMap(StepKind.init(rawValue:)) else { throw DiveError(.badRequest, "bad step") }
        func point(_ xk: String = "x", _ yk: String = "y") throws -> CGPoint {
            let p = CGPoint(x: step[xk]?.double ?? 0, y: step[yk]?.double ?? 0)
            guard Self.onSomeDisplay(p) else { throw DiveError(.badRequest, "point (\(Int(p.x)), \(Int(p.y))) is not on any display") }
            return p
        }
        switch kind {
        case .move:
            mouse(.mouseMoved, try point())
        case .click:
            let p = try point()
            let right = step["button"]?.string == "right"
            let clicks = Int64(step["clicks"]?.int ?? 1)
            mouse(.mouseMoved, p)
            usleep(30_000)
            for n in 1...clicks {
                mouse(right ? .rightMouseDown : .leftMouseDown, p, right ? .right : .left, clicks: n)
                mouse(right ? .rightMouseUp : .leftMouseUp, p, right ? .right : .left, clicks: n)
            }
        case .drag:
            let a = try point(), b = try point("tx", "ty")
            mouse(.mouseMoved, a)
            usleep(20_000)
            mouse(.leftMouseDown, a, clicks: 1)
            var aborted = false
            for s in 1...12 {
                if shouldAbort() { aborted = true; break }
                let t = CGFloat(s) / 12
                mouse(.leftMouseDragged, CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t))
                usleep(12_000)
            }
            // The button is always released, even when aborted, so it never stays down.
            mouse(.leftMouseUp, aborted ? Self.mouseLocation() : b, clicks: 1)
            if aborted { throw Aborted() }
        case .scroll:
            let p = try point()
            mouse(.mouseMoved, p)
            let dy = Int32(step["dy"]?.int ?? 0), dx = Int32(step["dx"]?.int ?? 0)
            let e = CGEvent(scrollWheelEvent2Source: source, units: .line, wheelCount: 2, wheel1: -dy, wheel2: -dx, wheel3: 0)
            post(e)
        case .type:
            try type(step["text"]?.string ?? "", shouldAbort: shouldAbort)
        case .press:
            let mods = (step["modifiers"]?.array ?? []).compactMap { $0.string.flatMap(Modifier.init(rawValue:)) }
            guard let r = KeyMap.resolvePress(key: step["key"]?.string, code: step["code"]?.int, modifiers: mods) else {
                throw DiveError(.badRequest, "unknown key")
            }
            key(r.code, down: true, flags: r.flags)
            key(r.code, down: false, flags: r.flags)
        }
    }

    /// Types text in chunks of up to 20 UTF-16 units per event; a newline presses Return.
    private func type(_ text: String, shouldAbort: () -> Bool) throws {
        let lines = text.components(separatedBy: "\n")
        for (i, line) in lines.enumerated() {
            if i > 0 {
                if shouldAbort() { throw Aborted() }
                key(KeyMap.returnCode, down: true, flags: 0)
                key(KeyMap.returnCode, down: false, flags: 0)
            }
            var units = Array(line.utf16)
            while !units.isEmpty {
                if shouldAbort() { throw Aborted() }
                var n = min(20, units.count)
                // Don't split a surrogate pair.
                if n < units.count, UTF16.isLeadSurrogate(units[n - 1]) { n -= 1 }
                let chunk = Array(units[0..<n])
                units.removeFirst(n)
                for down in [true, false] {
                    let e = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: down)
                    e?.flags = []
                    chunk.withUnsafeBufferPointer { e?.keyboardSetUnicodeString(stringLength: n, unicodeString: $0.baseAddress) }
                    post(e)
                }
                usleep(2_000)
            }
        }
    }
}
