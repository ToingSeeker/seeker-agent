import AppKit
import ApplicationServices
import SeekerDiveCore

/// Reads the front window's controls with the AX API, keeps a cache invalidated by app activation, AX notifications
/// and posted input, and answers the focus questions the input gate and waiter ask.
final class AXReader {
    let queue = DispatchQueue(label: "dev.seeker.dive.ax", qos: .userInitiated)
    private let lock = NSLock()
    private var version = 1
    private var cache: (key: String, version: Int, at: Double, result: [String: JSON])?
    private var observer: AXObserver?
    private var observedPid: pid_t = 0
    private var activationToken: NSObjectProtocol?
    static let messagingTimeout: Float = 0.25

    private static let attrs = [
        kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXRoleDescriptionAttribute,
        kAXValueAttribute, kAXPositionAttribute, kAXSizeAttribute, kAXChildrenAttribute,
    ] as [String]

    var currentVersion: Int { lock.locked { version } }

    func invalidate() { lock.locked { version += 1 } }

    /// Starts watching app activation; must be called on the main thread.
    func startObserving() {
        activationToken = NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] note in
            self?.invalidate()
            if let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication {
                self?.observe(pid: app.processIdentifier)
            }
        }
        if let front = NSWorkspace.shared.frontmostApplication { observe(pid: front.processIdentifier) }
    }

    /// Installs an AXObserver for the app (main thread run loop).
    private func observe(pid: pid_t) {
        guard AXIsProcessTrusted(), pid != observedPid else { return }
        if let old = observer {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(old), .defaultMode)
        }
        observer = nil
        observedPid = pid
        var obs: AXObserver?
        let callback: AXObserverCallback = { _, _, _, refcon in
            guard let refcon else { return }
            Unmanaged<AXReader>.fromOpaque(refcon).takeUnretainedValue().invalidate()
        }
        guard AXObserverCreate(pid, callback, &obs) == .success, let obs else { return }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, Self.messagingTimeout)
        let me = Unmanaged.passUnretained(self).toOpaque()
        for n in [kAXFocusedUIElementChangedNotification, kAXFocusedWindowChangedNotification, kAXWindowCreatedNotification,
                  kAXValueChangedNotification, "AXLayoutChanged", kAXUIElementDestroyedNotification, kAXWindowMovedNotification,
                  kAXWindowResizedNotification] {
            AXObserverAddNotification(obs, app, n as CFString, me)
        }
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(obs), .defaultMode)
        observer = obs
    }

    // MARK: Focus

    struct Front {
        let pid: pid_t
        let name: String
        let bundleId: String?
    }

    static func front() -> Front? {
        guard let app = NSWorkspace.shared.frontmostApplication else { return nil }
        return Front(pid: app.processIdentifier, name: app.localizedName ?? "", bundleId: app.bundleIdentifier)
    }

    static func focusedElement(pid: pid_t) -> AXUIElement? {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, messagingTimeout)
        var v: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &v) == .success, let v,
              CFGetTypeID(v) == AXUIElementGetTypeID() else { return nil }
        return (v as! AXUIElement)
    }

    static func string(_ el: AXUIElement, _ attr: String) -> String? {
        var v: CFTypeRef?
        guard AXUIElementCopyAttributeValue(el, attr as CFString, &v) == .success else { return nil }
        return v as? String
    }

    /// Whether the focused element of the front app is a password field.
    static func secureFieldFocused() -> Bool {
        guard let f = front(), let el = focusedElement(pid: f.pid) else { return false }
        AXUIElementSetMessagingTimeout(el, messagingTimeout)
        return string(el, kAXSubroleAttribute) == "AXSecureTextField" || string(el, kAXRoleAttribute) == "AXSecureTextField"
    }

    /// A token that changes when focus moves to another element (or app).
    static func focusToken() -> String? {
        guard let f = front() else { return nil }
        guard let el = focusedElement(pid: f.pid) else { return "\(f.pid):none" }
        return "\(f.pid):\(CFHash(el))"
    }

    // MARK: Snapshot

    struct Options {
        var max = 150
        var budgetMs = 1500
        var elements = true
    }

    func snapshot(_ o: Options, completion: @escaping (Result<JSON, DiveError>) -> Void) {
        queue.async { [self] in completion(.success(.object(read(o)))) }
    }

    private func read(_ o: Options) -> [String: JSON] {
        let started = nowMs()
        guard let front = Self.front() else {
            return ["version": .num(currentVersion), "app": "", "bundleId": .null, "pid": 0, "elements": [], "partial": false, "cached": false, "ageMs": 0, "axError": "no front app"]
        }
        let key = "\(front.pid)|\(o.elements)|\(o.max)"
        let v = currentVersion
        if let c = lock.locked({ cache }), c.key == key, c.version == v, started - c.at < 5000 {
            var r = c.result
            r["cached"] = true
            r["ageMs"] = .num((started - c.at).rounded())
            r["ms"] = .num((nowMs() - started).rounded())
            return r
        }
        var out: [String: JSON] = [
            "version": .num(v), "app": .string(front.name), "bundleId": .opt(front.bundleId), "pid": .num(Int(front.pid)),
            "cached": false, "ageMs": 0, "partial": false,
        ]
        guard AXIsProcessTrusted() else {
            out["elements"] = []
            out["axError"] = "Seeker Dive needs Accessibility (System Settings → Privacy & Security → Accessibility)"
            return out
        }
        let app = AXUIElementCreateApplication(front.pid)
        AXUIElementSetMessagingTimeout(app, Self.messagingTimeout)

        if let f = Self.focusedElement(pid: front.pid) {
            AXUIElementSetMessagingTimeout(f, Self.messagingTimeout)
            out["focus"] = ["role": .opt(Self.string(f, kAXRoleAttribute)), "subrole": .opt(Self.string(f, kAXSubroleAttribute))]
        }
        var win: AXUIElement?
        var wv: CFTypeRef?
        if AXUIElementCopyAttributeValue(app, kAXFocusedWindowAttribute as CFString, &wv) == .success, let wv, CFGetTypeID(wv) == AXUIElementGetTypeID() {
            win = (wv as! AXUIElement)
        } else if AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &wv) == .success, let list = wv as? [AXUIElement], let first = list.first {
            win = first
        } else if AXUIElementCopyAttributeValue(app, kAXRoleAttribute as CFString, &wv) != .success {
            let err = AXUIElementCopyAttributeValue(app, kAXRoleAttribute as CFString, &wv)
            out["axError"] = .string("the app did not answer (AXError \(err.rawValue))")
        }
        var list: [JSON] = []
        var partial = false
        var outOfTime = false
        if let win {
            AXUIElementSetMessagingTimeout(win, Self.messagingTimeout)
            let raw = Self.fetch(win)
            out["window"] = ["name": .string(raw.title ?? ""), "x": .num(raw.x ?? 0), "y": .num(raw.y ?? 0), "w": .num(raw.w ?? 0), "h": .num(raw.h ?? 0)]
            if o.elements {
                let until = started + Double(o.budgetMs)
                walk(raw.children, depth: 0, max: o.max, until: until, list: &list, partial: &partial, outOfTime: &outOfTime)
            }
        }
        out["elements"] = .array(list)
        out["partial"] = .bool(partial)
        out["ms"] = .num((nowMs() - started).rounded())
        // A walk cut short by the time budget, or a failed one, is not cached: the next call tries again.
        // One that stopped at `max` is complete for that `max`, so it is.
        if !outOfTime && out["axError"] == nil {
            lock.locked { cache = (key, v, nowMs(), out) }
        }
        return out
    }

    private struct Fetched {
        var role: String?, subrole: String?, title: String?, desc: String?, roleDesc: String?
        var value: Any?
        var x: Double?, y: Double?, w: Double?, h: Double?
        var children: [AXUIElement] = []
    }

    private static func fetch(_ el: AXUIElement) -> Fetched {
        var values: CFArray?
        var f = Fetched()
        guard AXUIElementCopyMultipleAttributeValues(el, attrs as CFArray, AXCopyMultipleAttributeOptions(rawValue: 0), &values) == .success,
              let arr = values as? [AnyObject], arr.count == attrs.count else { return f }
        func str(_ i: Int) -> String? { arr[i] as? String }
        f.role = str(0); f.subrole = str(1); f.title = str(2); f.desc = str(3); f.roleDesc = str(4)
        // The value is kept only as a string, and never for a password field.
        if f.subrole != "AXSecureTextField", f.role != "AXSecureTextField", let s = arr[5] as? String { f.value = s }
        if CFGetTypeID(arr[6]) == AXValueGetTypeID() {
            var p = CGPoint.zero
            if AXValueGetValue(arr[6] as! AXValue, .cgPoint, &p) { f.x = p.x; f.y = p.y }
        }
        if CFGetTypeID(arr[7]) == AXValueGetTypeID() {
            var s = CGSize.zero
            if AXValueGetValue(arr[7] as! AXValue, .cgSize, &s) { f.w = s.width; f.h = s.height }
        }
        if let kids = arr[8] as? [AXUIElement] { f.children = kids }
        return f
    }

    private func walk(_ kids: [AXUIElement], depth: Int, max: Int, until: Double, list: inout [JSON], partial: inout Bool, outOfTime: inout Bool) {
        if depth > AXFormat.maxDepth { return }
        for kid in kids {
            if list.count >= max { partial = true; return }
            if nowMs() > until { partial = true; outOfTime = true; return }
            AXUIElementSetMessagingTimeout(kid, Self.messagingTimeout)
            let f = Self.fetch(kid)
            if f.role == nil && f.children.isEmpty { continue }
            let raw = AXFormat.Raw(role: f.role, subrole: f.subrole, title: f.title, description: f.desc, roleDescription: f.roleDesc,
                                   value: f.value, x: f.x, y: f.y, w: f.w, h: f.h)
            if let e = AXFormat.element(raw) { list.append(e) }
            walk(f.children, depth: depth + 1, max: max, until: until, list: &list, partial: &partial, outOfTime: &outOfTime)
            if partial { return }
        }
    }
}
