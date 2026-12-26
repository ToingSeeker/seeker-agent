import Foundation

/// The control list format shared with the JXA reader in src/desktop.mjs (INFO_SCRIPT): the same roles are kept,
/// the same name rule, values only for text roles, never for a secure text field, strings cut to 80 characters.
public enum AXFormat {
    public static let keptRoles: Set<String> = [
        "AXButton", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXTextField", "AXTextArea",
        "AXComboBox", "AXLink", "AXTab", "AXSlider", "AXMenuItem", "AXCell", "AXRow", "AXImage", "AXStaticText",
        "AXHeading", "AXDisclosureTriangle", "AXIncrementor", "AXColorWell", "AXSearchField",
    ]
    public static let textRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXStaticText", "AXSearchField"]
    public static let maxDepth = 12
    public static let maxText = 80

    public struct Raw {
        public var role: String?
        public var subrole: String?
        public var title: String?
        public var description: String?
        public var roleDescription: String?
        public var value: Any?
        public var x: Double?, y: Double?, w: Double?, h: Double?
        public init(role: String? = nil, subrole: String? = nil, title: String? = nil, description: String? = nil, roleDescription: String? = nil, value: Any? = nil, x: Double? = nil, y: Double? = nil, w: Double? = nil, h: Double? = nil) {
            self.role = role; self.subrole = subrole; self.title = title; self.description = description
            self.roleDescription = roleDescription; self.value = value; self.x = x; self.y = y; self.w = w; self.h = h
        }
        public var secure: Bool { subrole == "AXSecureTextField" || role == "AXSecureTextField" }
    }

    static func cut(_ s: String) -> String { s.count > maxText ? String(s.prefix(maxText)) : s }

    /// The element to list, or nil when it is not kept (role not listed, or no size).
    public static func element(_ r: Raw) -> JSON? {
        guard let role = r.role, keptRoles.contains(role) || r.secure else { return nil }
        guard let x = r.x, let y = r.y, let w = r.w, let h = r.h, w > 0, h > 0 else { return nil }
        let secure = r.secure
        let desc = (r.description.map { $0 != r.roleDescription ? $0 : "" }) ?? ""
        let name = [r.title ?? "", desc].first { !$0.isEmpty } ?? ""
        var value: JSON = .null
        if !secure, textRoles.contains(role), let s = r.value as? String { value = .string(cut(s)) }
        return [
            "role": .string(role == "AXSecureTextField" ? "AXTextField" : role),
            "secure": .bool(secure),
            "name": .string(cut(name)),
            "value": value,
            "x": .num(x), "y": .num(y), "w": .num(w), "h": .num(h),
        ]
    }
}
