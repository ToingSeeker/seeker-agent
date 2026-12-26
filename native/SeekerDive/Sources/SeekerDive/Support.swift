import AppKit
import SwiftUI
import SeekerDiveCore

/// The companion's monotonic clock in ms (the `at` of events).
@inline(__always) func nowMs() -> Double { ProcessInfo.processInfo.systemUptime * 1000 }

enum Paths {
    static let home = FileManager.default.homeDirectoryForCurrentUser
    /// SEEKER's home: SEEKER_HOME when set (as SEEKER itself reads it, src/config.mjs), else ~/.seeker.
    static let seekerHome: URL = {
        if let custom = ProcessInfo.processInfo.environment["SEEKER_HOME"], !custom.isEmpty {
            return URL(fileURLWithPath: custom, isDirectory: true)
        }
        return home.appendingPathComponent(".seeker", isDirectory: true)
    }()
    static let dir = seekerHome.appendingPathComponent("dive", isDirectory: true)
    static let socket = dir.appendingPathComponent("native.sock")
    static let token = dir.appendingPathComponent("native.token")
    static let companion = dir.appendingPathComponent("companion.json")
}

func log(_ s: @autoclosure () -> String) {
    if ProcessInfo.processInfo.environment["SEEKER_DIVE_DEBUG"] != nil {
        FileHandle.standardError.write(Data("[dive] \(s())\n".utf8))
    }
}

/// Graphite Amber tokens (PRD §10).
enum Theme {
    static let base = Color(hex: 0x181A1E)
    static let elevated = Color(hex: 0x22252A)
    static let text = Color(hex: 0xF5F4F1)
    static let secondary = Color(hex: 0xA6ABB3)
    static let amber = Color(hex: 0xF59E0B)
    static let amberDeep = Color(hex: 0xB86E00)
    static let cyan = Color(hex: 0x56BDD0)
    static let success = Color(hex: 0x50C699)
    static let warning = Color(hex: 0xE8B05D)
    static let destructive = Color(hex: 0xF27E79)
    static let stroke = Color.white.opacity(0.08)

    static let panelRadius: CGFloat = 16
    static let controlRadius: CGFloat = 9

    static func mono(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
        .system(size: size, weight: weight, design: .monospaced)
    }
}

extension Color {
    init(hex: UInt32, alpha: Double = 1) {
        self.init(.sRGB, red: Double((hex >> 16) & 0xFF) / 255, green: Double((hex >> 8) & 0xFF) / 255, blue: Double(hex & 0xFF) / 255, opacity: alpha)
    }
}

extension NSColor {
    convenience init(hex: UInt32, alpha: CGFloat = 1) {
        self.init(srgbRed: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255, blue: CGFloat(hex & 0xFF) / 255, alpha: alpha)
    }
}

// MARK: - The robot

/// The SEEKER robot from src/mascot.mjs as an 11×8 pixel grid: amber head/body (c), deep-amber ears/arms (b),
/// a dark face (k) with >_< on it, grey antenna/feet (o), a cyan chest light (y).
enum Robot {
    static let grid = [
        "...o...o...",
        "..ccccccc..",
        "bckkkkkkkcb",
        "bckkkkkkkcb",
        "..ccccccc..",
        "...ccccc...",
        "..bccyccb..",
        "...oo.oo...",
    ]
    static let columns = 11
    static let rows = 8

    /// Draws the robot into `rect` (top-left origin context). `template` draws one opaque colour with the face cut out.
    static func draw(_ cg: CGContext, in rect: CGRect, template: Bool = false, lit: Bool = false, eyesClosed: Bool = false) {
        let u = min(rect.width / CGFloat(columns), rect.height / CGFloat(rows))
        let ox = rect.minX + (rect.width - u * CGFloat(columns)) / 2
        let oy = rect.minY + (rect.height - u * CGFloat(rows)) / 2
        func color(_ ch: Character) -> CGColor? {
            if template {
                return ch == "." || ch == "k" ? nil : NSColor.black.cgColor
            }
            switch ch {
            case "c": return NSColor(hex: 0xF59E0B).cgColor
            case "b": return NSColor(hex: 0xB86E00).cgColor
            case "k": return NSColor(hex: 0x22252A).cgColor
            case "o": return (lit ? NSColor(hex: 0x56BDD0) : NSColor(hex: 0xA6ABB3)).cgColor
            case "y": return NSColor(hex: 0x56BDD0).cgColor
            default: return nil
            }
        }
        for (r, row) in grid.enumerated() {
            for (c, ch) in row.enumerated() {
                guard let col = color(ch) else { continue }
                cg.setFillColor(col)
                // A hair of overlap so the pixels don't show seams when scaled.
                let seam = max(0.3, u * 0.04)
                cg.fill(CGRect(x: ox + CGFloat(c) * u, y: oy + CGFloat(r) * u, width: u + seam, height: u + seam))
            }
        }
        // The face: > _ < on the screen (rows 2-3, columns 2-8).
        let eye = template ? NSColor.black.cgColor : NSColor(hex: 0xF5F4F1).cgColor
        let cursor = template ? NSColor.black.cgColor : NSColor(hex: 0xF59E0B).cgColor
        let top = oy + 2 * u, mid = oy + 3 * u, bottom = oy + 4 * u
        cg.setLineWidth(max(1, u * 0.42))
        cg.setLineCap(.square)
        cg.setLineJoin(.miter)
        cg.setStrokeColor(eye)
        if eyesClosed {
            cg.move(to: CGPoint(x: ox + 3.1 * u, y: mid)); cg.addLine(to: CGPoint(x: ox + 4.1 * u, y: mid))
            cg.move(to: CGPoint(x: ox + 6.9 * u, y: mid)); cg.addLine(to: CGPoint(x: ox + 7.9 * u, y: mid))
        } else {
            cg.move(to: CGPoint(x: ox + 3.1 * u, y: top + 0.45 * u))
            cg.addLine(to: CGPoint(x: ox + 4.2 * u, y: mid))
            cg.addLine(to: CGPoint(x: ox + 3.1 * u, y: bottom - 0.45 * u))
            cg.move(to: CGPoint(x: ox + 7.9 * u, y: top + 0.45 * u))
            cg.addLine(to: CGPoint(x: ox + 6.8 * u, y: mid))
            cg.addLine(to: CGPoint(x: ox + 7.9 * u, y: bottom - 0.45 * u))
        }
        cg.strokePath()
        cg.setFillColor(cursor)
        cg.fill(CGRect(x: ox + 5.05 * u, y: bottom - 0.75 * u, width: 0.9 * u, height: 0.35 * u))
    }

    /// The app icon as a PNG of `pixels`×`pixels`: the robot on a dark rounded tile, on macOS's icon grid
    /// (an 824-of-1024 tile with a 185 corner radius, centred).
    static func appIconPNG(pixels: Int) -> Data? {
        let s = CGFloat(pixels)
        guard let cg = CGContext(data: nil, width: pixels, height: pixels, bitsPerComponent: 8, bytesPerRow: 0,
                                 space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                 bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        // Draw with a top-left origin, as draw(_:in:) expects.
        cg.translateBy(x: 0, y: s)
        cg.scaleBy(x: 1, y: -1)
        let k = s / 1024
        let tile = CGRect(x: 100 * k, y: 100 * k, width: 824 * k, height: 824 * k)
        let shape = CGPath(roundedRect: tile, cornerWidth: 185 * k, cornerHeight: 185 * k, transform: nil)
        cg.addPath(shape)
        cg.setFillColor(NSColor(hex: 0x181A1E).cgColor)
        cg.fillPath()
        cg.addPath(shape)
        cg.setStrokeColor(NSColor.white.withAlphaComponent(0.08).cgColor)
        cg.setLineWidth(max(1, 4 * k))
        cg.strokePath()
        draw(cg, in: tile.insetBy(dx: 150 * k, dy: 150 * k))
        guard let image = cg.makeImage() else { return nil }
        return NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])
    }

    /// Writes the PNGs `iconutil -c icns` expects into `dir` (an `.iconset` folder).
    static func writeIconset(to dir: URL) throws {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        for base in [16, 32, 128, 256, 512] {
            for scale in [1, 2] {
                let name = scale == 1 ? "icon_\(base)x\(base).png" : "icon_\(base)x\(base)@2x.png"
                guard let png = appIconPNG(pixels: base * scale) else { throw CocoaError(.fileWriteUnknown) }
                try png.write(to: dir.appendingPathComponent(name))
            }
        }
    }

    /// The menu bar icon: a template image so it follows the menu bar's appearance.
    static func templateImage(size: CGFloat = 18) -> NSImage {
        let img = NSImage(size: NSSize(width: size, height: size), flipped: true) { rect in
            guard let cg = NSGraphicsContext.current?.cgContext else { return false }
            draw(cg, in: rect.insetBy(dx: 0, dy: 1), template: true)
            return true
        }
        img.isTemplate = true
        img.accessibilityDescription = "Seeker Dive"
        return img
    }
}

struct RobotView: View {
    var size: CGFloat = 28
    var lit: Bool = false
    var body: some View {
        Canvas { ctx, sz in
            ctx.withCGContext { cg in
                Robot.draw(cg, in: CGRect(origin: .zero, size: sz), lit: lit)
            }
        }
        .frame(width: size, height: size * CGFloat(Robot.rows) / CGFloat(Robot.columns))
        .accessibilityHidden(true)
    }
}

// MARK: - Small shared views

struct StateDot: View {
    var color: Color
    var body: some View {
        Circle().fill(color).frame(width: 8, height: 8).accessibilityHidden(true)
    }
}

struct AmberButtonStyle: ButtonStyle {
    var prominent = true
    var color: Color = Theme.amber
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 13, weight: .semibold))
            .padding(.horizontal, 14).padding(.vertical, 7)
            .foregroundColor(prominent ? Color.black.opacity(0.85) : Theme.text)
            .background(
                RoundedRectangle(cornerRadius: Theme.controlRadius)
                    .fill(prominent ? color.opacity(configuration.isPressed ? 0.8 : 1) : Theme.elevated.opacity(configuration.isPressed ? 0.7 : 1))
            )
            .overlay(RoundedRectangle(cornerRadius: Theme.controlRadius).stroke(prominent ? Color.clear : Theme.stroke))
    }
}

struct StopButtonStyle: ButtonStyle {
    var filled = true
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 13, weight: .semibold))
            .padding(.horizontal, 14).padding(.vertical, 7)
            .foregroundColor(filled ? .white : Theme.destructive)
            .background(RoundedRectangle(cornerRadius: Theme.controlRadius)
                .fill(filled ? Color(hex: 0xD9443C).opacity(configuration.isPressed ? 0.75 : 1) : Theme.destructive.opacity(configuration.isPressed ? 0.2 : 0.08)))
            .overlay(RoundedRectangle(cornerRadius: Theme.controlRadius).stroke(filled ? Color.clear : Theme.destructive.opacity(0.6)))
    }
}

/// A segmented control in the Graphite Amber look (amber for the selected item; the selected item is also bold
/// and announced as selected, so colour is not the only cue).
struct Segmented<T: Hashable>: View {
    let items: [(T, String)]
    @Binding var selection: T
    var label: String
    var body: some View {
        HStack(spacing: 2) {
            ForEach(items, id: \.0) { item in
                let on = item.0 == selection
                Button { selection = item.0 } label: {
                    Text(item.1)
                        .font(.system(size: 12, weight: on ? .semibold : .regular))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 5)
                        .foregroundColor(on ? .black.opacity(0.85) : Theme.text)
                        .background(RoundedRectangle(cornerRadius: 7).fill(on ? Theme.amber : Color.clear))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(item.1)
                .accessibilityAddTraits(on ? [.isSelected, .isButton] : .isButton)
            }
        }
        .padding(2)
        .background(RoundedRectangle(cornerRadius: Theme.controlRadius).fill(Theme.base))
        .overlay(RoundedRectangle(cornerRadius: Theme.controlRadius).stroke(Theme.stroke))
        .accessibilityElement(children: .contain)
        .accessibilityLabel(label)
    }
}

extension Mode {
    var title: String {
        switch self {
        case .dryRun: return "Dry run"
        case .guide: return "Guide"
        case .drive: return "Drive"
        }
    }
}

/// Companion windows are kept out of screen capture. SEEKER_DIVE_VISIBLE_IN_CAPTURE=1 shows them (for screenshots
/// while developing the UI).
let privateSharing: NSWindow.SharingType =
    ProcessInfo.processInfo.environment["SEEKER_DIVE_VISIBLE_IN_CAPTURE"] == "1" ? .readOnly : .none
