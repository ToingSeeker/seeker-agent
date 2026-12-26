import Foundation

/// A small luminance picture of a frame (one byte per cell), used to tell which parts of the screen changed.
public struct LumaGrid: Equatable {
    public let width: Int
    public let height: Int
    public var pixels: [UInt8]
    public init(width: Int, height: Int, pixels: [UInt8]) {
        precondition(pixels.count == width * height, "grid size mismatch")
        self.width = width
        self.height = height
        self.pixels = pixels
    }
    public init(width: Int, height: Int, fill: UInt8 = 0) {
        self.init(width: width, height: height, pixels: [UInt8](repeating: fill, count: width * height))
    }
    public subscript(x: Int, y: Int) -> UInt8 {
        get { pixels[y * width + x] }
        set { pixels[y * width + x] = newValue }
    }

    /// Builds a grid from BGRA rows by box-averaging. `bytes` points at the first row; rows are `bytesPerRow` apart.
    public static func fromBGRA(_ bytes: UnsafePointer<UInt8>, width: Int, height: Int, bytesPerRow: Int, gridWidth: Int, gridHeight: Int, step: Int = 3) -> LumaGrid {
        var out = [UInt8](repeating: 0, count: gridWidth * gridHeight)
        let s = max(1, step)
        for gy in 0..<gridHeight {
            let y0 = gy * height / gridHeight, y1 = max(y0 + 1, (gy + 1) * height / gridHeight)
            for gx in 0..<gridWidth {
                let x0 = gx * width / gridWidth, x1 = max(x0 + 1, (gx + 1) * width / gridWidth)
                var sum = 0, n = 0
                var y = y0
                while y < y1 {
                    let row = bytes + y * bytesPerRow
                    var x = x0
                    while x < x1 {
                        let p = row + x * 4
                        // BT.601 luma from B, G, R.
                        sum += (Int(p[2]) * 77 + Int(p[1]) * 150 + Int(p[0]) * 29) >> 8
                        n += 1
                        x += s
                    }
                    y += s
                }
                out[gy * gridWidth + gx] = UInt8(n > 0 ? sum / n : 0)
            }
        }
        return LumaGrid(width: gridWidth, height: gridHeight, pixels: out)
    }
}

public struct Region: Equatable {
    public var x: Double, y: Double, w: Double, h: Double
    public init(x: Double, y: Double, w: Double, h: Double) {
        self.x = x; self.y = y; self.w = w; self.h = h
    }
    public func intersects(_ o: Region) -> Bool {
        x < o.x + o.w && o.x < x + w && y < o.y + o.h && o.y < y + h
    }
    public var json: JSON { ["x": .num(x), "y": .num(y), "w": .num(w), "h": .num(h)] }
}

/// Compares two luminance grids tile by tile and reports the changed areas in screen points.
public struct ChangeDetector {
    /// Grid cells per tile side.
    public var tile: Int
    /// A tile changes when its mean absolute difference is above this (0-255)…
    public var meanThreshold: Double
    /// …or when this share of its cells differ by more than `cellThreshold`.
    public var cellThreshold: Int
    public var cellShare: Double

    /// Screen frames are exact pixels, so the defaults are sensitive: one typed character changes a cell by ~10.
    public init(tile: Int = 4, meanThreshold: Double = 2.0, cellThreshold: Int = 5, cellShare: Double = 0.05) {
        self.tile = tile
        self.meanThreshold = meanThreshold
        self.cellThreshold = cellThreshold
        self.cellShare = cellShare
    }

    /// Tiles that changed, as a tilesX × tilesY boolean map.
    public func changedTiles(_ a: LumaGrid, _ b: LumaGrid) -> (map: [Bool], tilesX: Int, tilesY: Int) {
        guard a.width == b.width, a.height == b.height else {
            let tx = (b.width + tile - 1) / tile, ty = (b.height + tile - 1) / tile
            return ([Bool](repeating: true, count: tx * ty), tx, ty)
        }
        let tx = (a.width + tile - 1) / tile, ty = (a.height + tile - 1) / tile
        var map = [Bool](repeating: false, count: tx * ty)
        for ty0 in 0..<ty {
            for tx0 in 0..<tx {
                var sum = 0, n = 0, big = 0
                for y in (ty0 * tile)..<min(a.height, (ty0 + 1) * tile) {
                    for x in (tx0 * tile)..<min(a.width, (tx0 + 1) * tile) {
                        let i = y * a.width + x
                        let d = abs(Int(a.pixels[i]) - Int(b.pixels[i]))
                        sum += d
                        n += 1
                        if d > cellThreshold { big += 1 }
                    }
                }
                guard n > 0 else { continue }
                if Double(sum) / Double(n) > meanThreshold || Double(big) / Double(n) >= cellShare {
                    map[ty0 * tx + tx0] = true
                }
            }
        }
        return (map, tx, ty)
    }

    /// Changed regions in points. `bounds` is the area the grid covers (global points). Touching changed tiles are
    /// merged into one bounding box; at most `maxRegions` are returned (the rest are folded into the last).
    public func regions(_ a: LumaGrid, _ b: LumaGrid, bounds: Region, maxRegions: Int = 16) -> [Region] {
        let (map, tx, ty) = changedTiles(a, b)
        var seen = [Bool](repeating: false, count: map.count)
        var boxes: [(Int, Int, Int, Int)] = []
        for start in 0..<map.count where map[start] && !seen[start] {
            var stack = [start]
            seen[start] = true
            var minX = tx, minY = ty, maxX = -1, maxY = -1
            while let i = stack.popLast() {
                let x = i % tx, y = i / tx
                minX = min(minX, x); maxX = max(maxX, x); minY = min(minY, y); maxY = max(maxY, y)
                for dy in -1...1 {
                    for dx in -1...1 where dx != 0 || dy != 0 {
                        let nx = x + dx, ny = y + dy
                        guard nx >= 0, ny >= 0, nx < tx, ny < ty else { continue }
                        let j = ny * tx + nx
                        if map[j] && !seen[j] { seen[j] = true; stack.append(j) }
                    }
                }
            }
            boxes.append((minX, minY, maxX, maxY))
        }
        if boxes.count > maxRegions {
            let tail = boxes[(maxRegions - 1)...]
            let merged = (tail.map { $0.0 }.min()!, tail.map { $0.1 }.min()!, tail.map { $0.2 }.max()!, tail.map { $0.3 }.max()!)
            boxes = Array(boxes[..<(maxRegions - 1)]) + [merged]
        }
        let cellW = bounds.w / Double(b.width), cellH = bounds.h / Double(b.height)
        return boxes.map { (x0, y0, x1, y1) in
            let gx0 = x0 * tile, gy0 = y0 * tile
            let gx1 = min(b.width, (x1 + 1) * tile), gy1 = min(b.height, (y1 + 1) * tile)
            return Region(x: bounds.x + Double(gx0) * cellW, y: bounds.y + Double(gy0) * cellH,
                          w: Double(gx1 - gx0) * cellW, h: Double(gy1 - gy0) * cellH)
        }
    }

    /// Whether anything changed, optionally only inside `within` (points).
    public func changed(_ a: LumaGrid, _ b: LumaGrid, bounds: Region, within: Region? = nil) -> Bool {
        let rs = regions(a, b, bounds: bounds, maxRegions: 64)
        guard let w = within else { return !rs.isEmpty }
        return rs.contains { $0.intersects(w) }
    }
}

/// Keeps the grids of recent frames so a change can be reported against the frame Node saw last.
public struct GridHistory {
    public let capacity: Int
    private var items: [(frameId: Int, grid: LumaGrid)] = []
    public init(capacity: Int = 90) { self.capacity = capacity }

    public mutating func add(frameId: Int, grid: LumaGrid) {
        items.append((frameId, grid))
        if items.count > capacity { items.removeFirst(items.count - capacity) }
    }
    public func grid(for frameId: Int) -> LumaGrid? { items.last { $0.frameId == frameId }?.grid }
    public var latest: (frameId: Int, grid: LumaGrid)? { items.last }
    public mutating func removeAll() { items.removeAll() }
}
