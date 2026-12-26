import AppKit
import Carbon.HIToolbox
import CoreGraphics
import SeekerDiveCore

/// A listen-only event tap: physical mouse or keyboard input (eventSourceUserData ≠ the companion's magic) while a
/// drive step runs, or soon after one, is a takeover.
final class TakeoverMonitor {
    private var tap: CFMachPort?
    private var source: CFRunLoopSource?
    private var globalMonitor: Any?
    /// Called on the main thread with "mouse" or "keyboard".
    var onPhysicalInput: ((String) -> Void)?
    private(set) var usingTap = false

    func start() {
        guard tap == nil else { return }
        let types: [CGEventType] = [.mouseMoved, .leftMouseDown, .rightMouseDown, .otherMouseDown, .keyDown, .leftMouseDragged, .scrollWheel]
        let mask = types.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
        let me = Unmanaged.passUnretained(self).toOpaque()
        let callback: CGEventTapCallBack = { _, type, event, refcon in
            guard let refcon else { return Unmanaged.passUnretained(event) }
            let monitor = Unmanaged<TakeoverMonitor>.fromOpaque(refcon).takeUnretainedValue()
            if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
                if let t = monitor.tap { CGEvent.tapEnable(tap: t, enable: true) }
                return Unmanaged.passUnretained(event)
            }
            if event.getIntegerValueField(.eventSourceUserData) != syntheticEventMagic {
                monitor.onPhysicalInput?(type == .keyDown ? "keyboard" : "mouse")
            }
            return Unmanaged.passUnretained(event)
        }
        if let t = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
                                     eventsOfInterest: mask, callback: callback, userInfo: me) {
            tap = t
            source = CFMachPortCreateRunLoopSource(nil, t, 0)
            CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
            CGEvent.tapEnable(tap: t, enable: true)
            usingTap = true
        } else {
            // Without an event tap, fall back to a global monitor (it sees other apps' events; synthetic ones are
            // told apart by the same user data where the NSEvent carries its CGEvent).
            globalMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved, .leftMouseDown, .rightMouseDown, .keyDown, .scrollWheel]) { [weak self] e in
                if let cg = e.cgEvent, cg.getIntegerValueField(.eventSourceUserData) == syntheticEventMagic { return }
                self?.onPhysicalInput?(e.type == .keyDown ? "keyboard" : "mouse")
            }
        }
    }

    func stop() {
        if let s = source { CFRunLoopRemoveSource(CFRunLoopGetMain(), s, .commonModes) }
        if let t = tap { CGEvent.tapEnable(tap: t, enable: false) }
        tap = nil
        source = nil
        if let g = globalMonitor { NSEvent.removeMonitor(g) }
        globalMonitor = nil
        usingTap = false
    }
}

/// The stop hotkey, ⌃⌥D, registered with Carbon (works without Accessibility).
final class StopHotKey {
    private var ref: EventHotKeyRef?
    private var handler: EventHandlerRef?
    var onPress: (() -> Void)?
    static let display = "⌃⌥D"

    func register() {
        var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let me = Unmanaged.passUnretained(self).toOpaque()
        InstallEventHandler(GetApplicationEventTarget(), { _, _, refcon in
            guard let refcon else { return noErr }
            let hk = Unmanaged<StopHotKey>.fromOpaque(refcon).takeUnretainedValue()
            DispatchQueue.main.async { hk.onPress?() }
            return noErr
        }, 1, &spec, me, &handler)
        let id = EventHotKeyID(signature: OSType(0x5345_4B44), id: 1) // 'SEKD'
        RegisterEventHotKey(UInt32(kVK_ANSI_D), UInt32(controlKey | optionKey), id, GetApplicationEventTarget(), 0, &ref)
    }

    func unregister() {
        if let ref { UnregisterEventHotKey(ref) }
        if let handler { RemoveEventHandler(handler) }
        ref = nil
        handler = nil
    }
}
