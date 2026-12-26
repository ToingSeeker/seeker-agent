import Foundation

public enum Modifier: String, CaseIterable {
    case cmd, shift, option, ctrl

    /// CGEventFlags raw value.
    public var flag: UInt64 {
        switch self {
        case .cmd: return 0x0010_0000   // maskCommand
        case .shift: return 0x0002_0000 // maskShift
        case .option: return 0x0008_0000 // maskAlternate
        case .ctrl: return 0x0004_0000  // maskControl
        }
    }

    public static func flags(_ mods: [Modifier]) -> UInt64 {
        mods.reduce(0) { $0 | $1.flag }
    }
}

/// A key to press: a virtual key code (ANSI layout) and whether shift is part of the character.
public struct KeyStroke: Equatable {
    public let code: UInt16
    public let shift: Bool
    /// A key that types a character (letters, digits, punctuation, space) rather than a named control key.
    public let character: Bool
    public init(code: UInt16, shift: Bool = false, character: Bool = false) {
        self.code = code
        self.shift = shift
        self.character = character
    }
}

/// Key names and characters → macOS virtual key codes for the ANSI layout.
public enum KeyMap {
    public static let returnCode: UInt16 = 36

    static let named: [String: UInt16] = [
        "return": 36, "enter": 76, "tab": 48, "space": 49,
        "delete": 51, "backspace": 51, "forwarddelete": 117,
        "escape": 53, "esc": 53,
        "left": 123, "right": 124, "down": 125, "up": 126,
        "arrowleft": 123, "arrowright": 124, "arrowdown": 125, "arrowup": 126,
        "home": 115, "end": 119, "pageup": 116, "pagedown": 121,
        "f1": 122, "f2": 120, "f3": 99, "f4": 118, "f5": 96, "f6": 97,
        "f7": 98, "f8": 100, "f9": 101, "f10": 109, "f11": 103, "f12": 111,
    ]

    /// Unshifted characters on the ANSI layout.
    static let plain: [Character: UInt16] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
        "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26,
        "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35,
        "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44,
        "n": 45, "m": 46, ".": 47, "`": 50, " ": 49,
    ]

    /// Characters typed with shift, mapped to their unshifted key.
    static let shifted: [Character: Character] = [
        "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
        "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", "\"": "'", "<": ",", ">": ".", "?": "/", "~": "`",
    ]

    /// The key for a name (`return`, `pageup`, `f5`) or a single character (`a`, `A`, `?`). Names are case-insensitive;
    /// an upper-case letter means shift.
    public static func lookup(_ key: String) -> KeyStroke? {
        let lower = key.lowercased()
        if key.count > 1 {
            if let c = named[lower] { return KeyStroke(code: c, character: lower == "space") }
            return nil
        }
        guard let ch = key.first else { return nil }
        if let c = plain[ch] { return KeyStroke(code: c, character: true) }
        if ch.isLetter, ch.isUppercase, let lc = lower.first, let c = plain[lc] {
            return KeyStroke(code: c, shift: true, character: true)
        }
        if let base = shifted[ch], let c = plain[base] { return KeyStroke(code: c, shift: true, character: true) }
        return nil
    }

    /// Resolves a press step: explicit `code` wins; otherwise `key`. Returns the key code and full flag set.
    public static func resolvePress(key: String?, code: Int?, modifiers: [Modifier]) -> (code: UInt16, flags: UInt64, character: Bool)? {
        var flags = Modifier.flags(modifiers)
        if let c = code, c >= 0, c <= 127 {
            let character = key.flatMap { lookup($0) }?.character ?? (plain.values.contains(UInt16(c)))
            return (UInt16(c), flags, character)
        }
        guard let k = key, let stroke = lookup(k) else { return nil }
        if stroke.shift { flags |= Modifier.shift.flag }
        return (stroke.code, flags, stroke.character)
    }

    /// Whether a press would type text into the focused field: a character key without cmd or ctrl.
    public static func pressTypesText(key: String?, code: Int?, modifiers: [Modifier]) -> Bool {
        if modifiers.contains(.cmd) || modifiers.contains(.ctrl) { return false }
        guard let r = resolvePress(key: key, code: code, modifiers: modifiers) else { return false }
        return r.character
    }
}
