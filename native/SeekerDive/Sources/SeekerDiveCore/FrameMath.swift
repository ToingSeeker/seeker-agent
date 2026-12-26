import Foundation

/// Picture sizes for capture.frame: the same rule as src/desktop.mjs (at most 1 image pixel per point for the whole
/// screen, up to 2 for a zoom), fitted into maxSide.
public enum FrameMath {
    public struct Plan: Equatable {
        /// The captured area in global points.
        public var region: Region
        /// Image pixels per point.
        public var scale: Double
        public var width: Int
        public var height: Int
    }

    /// `display` is the display's bounds in global points. `zoom` (global points) is clipped to it.
    public static func plan(display: Region, zoom: Region?, maxSide: Int) -> Plan? {
        var r = display
        if let z = zoom {
            let x0 = max(z.x, display.x), y0 = max(z.y, display.y)
            let x1 = min(z.x + z.w, display.x + display.w), y1 = min(z.y + z.h, display.y + display.h)
            guard x1 - x0 >= 1, y1 - y0 >= 1 else { return nil }
            r = Region(x: x0, y: y0, w: x1 - x0, h: y1 - y0)
        }
        let cap = zoom == nil ? 1.0 : 2.0
        let scale = min(cap, Double(maxSide) / max(r.w, r.h))
        let width = max(1, Int((r.w * scale).rounded()))
        let height = max(1, Int((r.h * scale).rounded()))
        return Plan(region: r, scale: scale, width: width, height: height)
    }
}
