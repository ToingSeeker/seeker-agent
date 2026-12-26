import Foundation

/// A JSON value. Messages are small and typed loosely by the protocol, so they are handled as values
/// and checked by `Envelope` rather than decoded into Codable types.
public enum JSON: Equatable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSON])
    case object([String: JSON])

    // MARK: Accessors

    public subscript(key: String) -> JSON? {
        if case .object(let o) = self { return o[key] }
        return nil
    }

    public var string: String? { if case .string(let s) = self { return s }; return nil }
    public var bool: Bool? { if case .bool(let b) = self { return b }; return nil }
    public var double: Double? { if case .number(let n) = self { return n }; return nil }
    public var object: [String: JSON]? { if case .object(let o) = self { return o }; return nil }
    public var array: [JSON]? { if case .array(let a) = self { return a }; return nil }

    /// An integer value: a number with no fractional part that fits in Int.
    public var int: Int? {
        guard case .number(let n) = self, n.isFinite, n.rounded() == n, abs(n) < 9.0e15 else { return nil }
        return Int(n)
    }

    public var isNull: Bool { if case .null = self { return true }; return false }

    // MARK: Foundation bridging

    /// Converts a JSONSerialization result into a JSON value. Booleans are told from numbers by CFBoolean.
    public init(foundation value: Any) {
        switch value {
        case let s as String: self = .string(s)
        case let n as NSNumber:
            if CFGetTypeID(n) == CFBooleanGetTypeID() { self = .bool(n.boolValue) } else { self = .number(n.doubleValue) }
        case let a as [Any]: self = .array(a.map { JSON(foundation: $0) })
        case let o as [String: Any]: self = .object(o.mapValues { JSON(foundation: $0) })
        default: self = .null
        }
    }

    /// The value as Foundation objects for JSONSerialization.
    public var foundation: Any {
        switch self {
        case .null: return NSNull()
        case .bool(let b): return b
        case .number(let n):
            if n.isFinite, n.rounded() == n, abs(n) < 9.0e15 { return Int(n) }
            return n.isFinite ? n : 0
        case .string(let s): return s
        case .array(let a): return a.map { $0.foundation }
        case .object(let o): return o.mapValues { $0.foundation }
        }
    }

    public static func parse(_ data: Data) throws -> JSON {
        let any = try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed])
        return JSON(foundation: any)
    }

    /// Compact UTF-8 encoding without a trailing newline. Slashes are not escaped (base64 has many).
    public func encoded() -> Data {
        let any = foundation
        if JSONSerialization.isValidJSONObject(any),
           let d = try? JSONSerialization.data(withJSONObject: any, options: [.withoutEscapingSlashes, .fragmentsAllowed]) {
            return d
        }
        if let d = try? JSONSerialization.data(withJSONObject: any, options: [.withoutEscapingSlashes, .fragmentsAllowed]) {
            return d
        }
        return Data("null".utf8)
    }
}

extension JSON: ExpressibleByStringLiteral, ExpressibleByBooleanLiteral, ExpressibleByIntegerLiteral,
    ExpressibleByFloatLiteral, ExpressibleByArrayLiteral, ExpressibleByDictionaryLiteral, ExpressibleByNilLiteral {
    public init(stringLiteral value: String) { self = .string(value) }
    public init(booleanLiteral value: Bool) { self = .bool(value) }
    public init(integerLiteral value: Int) { self = .number(Double(value)) }
    public init(floatLiteral value: Double) { self = .number(value) }
    public init(arrayLiteral elements: JSON...) { self = .array(elements) }
    public init(dictionaryLiteral elements: (String, JSON)...) {
        var o: [String: JSON] = [:]
        for (k, v) in elements { o[k] = v }
        self = .object(o)
    }
    public init(nilLiteral: ()) { self = .null }
}

public extension JSON {
    static func num(_ v: Double) -> JSON { .number(v) }
    static func num(_ v: Int) -> JSON { .number(Double(v)) }
    static func num(_ v: CGFloat) -> JSON { .number(Double(v)) }
    static func opt(_ s: String?) -> JSON { s.map { .string($0) } ?? .null }
    static func rect(_ r: CGRect) -> JSON {
        ["x": .num(r.origin.x), "y": .num(r.origin.y), "w": .num(r.size.width), "h": .num(r.size.height)]
    }
}
