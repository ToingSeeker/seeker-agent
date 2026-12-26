import AppKit
import CoreImage
import CoreMedia
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers
import SeekerDiveCore

struct DisplayInfo {
    let id: CGDirectDisplayID
    let bounds: CGRect   // global points, top-left origin
    let scale: Double
    let main: Bool

    var region: Region { Region(x: bounds.minX, y: bounds.minY, w: bounds.width, h: bounds.height) }

    var json: JSON {
        ["id": .num(Int(id)), "x": .num(bounds.minX), "y": .num(bounds.minY), "w": .num(bounds.width), "h": .num(bounds.height), "scale": .num(scale), "main": .bool(main)]
    }

    var name: String {
        for s in NSScreen.screens where s.displayID == id { return s.localizedName }
        return main ? "Main display" : "Display \(id)"
    }

    static func all() -> [DisplayInfo] {
        var count: UInt32 = 0
        CGGetActiveDisplayList(0, nil, &count)
        var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
        CGGetActiveDisplayList(count, &ids, &count)
        return ids.prefix(Int(count)).map(info)
    }

    static func info(_ id: CGDirectDisplayID) -> DisplayInfo {
        let b = CGDisplayBounds(id)
        var scale = 1.0
        if let mode = CGDisplayCopyDisplayMode(id), mode.width > 0 { scale = Double(mode.pixelWidth) / Double(mode.width) }
        return DisplayInfo(id: id, bounds: b, scale: scale, main: CGDisplayIsMain(id) != 0)
    }
}

extension NSScreen {
    var displayID: CGDirectDisplayID {
        (deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value ?? 0
    }
}

/// A frame kept by the capture engine.
struct HeldFrame {
    let buffer: CVPixelBuffer
    let frameId: Int
    let capturedAt: Double  // monotonic ms
    let display: DisplayInfo
}

/// A persistent ScreenCaptureKit stream on one display that keeps only the latest complete frame.
final class CaptureEngine: NSObject, SCStreamOutput, SCStreamDelegate {
    private let frameQueue = DispatchQueue(label: "dev.seeker.dive.capture", qos: .userInteractive)
    private let encodeQueue = DispatchQueue(label: "dev.seeker.dive.encode", qos: .userInitiated)
    private let lock = NSLock()
    private var stream: SCStream?
    private var latest: HeldFrame?
    private var frameCounter = 0
    private var history = GridHistory(capacity: 240)
    private var display: DisplayInfo?
    private(set) var fps = 30
    private var running = false
    private let ciContext = CIContext(options: [.cacheIntermediates: false, .workingColorSpace: CGColorSpace(name: CGColorSpace.sRGB)!])
    private let detector = ChangeDetector()
    /// Called (on the frame queue) when the stream stops on its own.
    var onStopped: ((String) -> Void)?
    /// Windows of this app to keep visible in capture (the fixture).
    var includedWindowNumbers: () -> [Int] = { [] }

    static let gridWidth = 192

    var isRunning: Bool { lock.lock(); defer { lock.unlock() }; return running }
    var currentDisplay: DisplayInfo? { lock.lock(); defer { lock.unlock() }; return display }

    /// Newest frame id, its time and grid.
    func latestInfo() -> (frameId: Int, at: Double, grid: LumaGrid?)? {
        lock.lock(); defer { lock.unlock() }
        guard let f = latest else { return nil }
        return (f.frameId, f.capturedAt, history.latest?.grid)
    }

    func grid(for frameId: Int) -> LumaGrid? {
        lock.lock(); defer { lock.unlock() }
        return history.grid(for: frameId)
    }

    func start(displayId: CGDirectDisplayID, fps: Int, completion: @escaping (Result<DisplayInfo, DiveError>) -> Void) {
        stop()
        let info = DisplayInfo.info(displayId)
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { [weak self] content, error in
            guard let self else { return }
            guard let content else {
                completion(.failure(DiveError(.noCapture, "Screen Recording is not available: \(error?.localizedDescription ?? "unknown error")")))
                return
            }
            guard let scDisplay = content.displays.first(where: { $0.displayID == displayId }) else {
                completion(.failure(DiveError(.noCapture, "display \(displayId) is not available")))
                return
            }
            let filter = self.makeFilter(content: content, display: scDisplay)
            let config = SCStreamConfiguration()
            config.width = max(1, Int(Double(scDisplay.width) * info.scale))
            config.height = max(1, Int(Double(scDisplay.height) * info.scale))
            config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(max(1, min(60, fps))))
            config.queueDepth = 3
            config.showsCursor = false
            config.pixelFormat = kCVPixelFormatType_32BGRA
            config.colorSpaceName = CGColorSpace.sRGB
            let stream = SCStream(filter: filter, configuration: config, delegate: self)
            do {
                try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: self.frameQueue)
            } catch {
                completion(.failure(DiveError(.noCapture, "could not add the stream output: \(error.localizedDescription)")))
                return
            }
            stream.startCapture { error in
                if let error {
                    completion(.failure(DiveError(.noCapture, "capture did not start: \(error.localizedDescription)")))
                    return
                }
                self.lock.lock()
                self.stream = stream
                self.display = info
                self.fps = fps
                self.running = true
                self.history.removeAll()
                self.latest = nil
                self.lock.unlock()
                completion(.success(info))
            }
        }
    }

    private func makeFilter(content: SCShareableContent, display: SCDisplay) -> SCContentFilter {
        let pid = ProcessInfo.processInfo.processIdentifier
        let mine = content.applications.filter { $0.processID == pid }
        let keep = Set(includedWindowNumbers())
        let excepted = content.windows.filter { keep.contains(Int($0.windowID)) }
        return SCContentFilter(display: display, excludingApplications: mine, exceptingWindows: excepted)
    }

    /// Re-applies the filter (after the fixture window opens).
    func refreshFilter() {
        guard let stream = lock.locked({ self.stream }), let d = currentDisplay else { return }
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { [weak self] content, _ in
            guard let self, let content, let scd = content.displays.first(where: { $0.displayID == d.id }) else { return }
            stream.updateContentFilter(self.makeFilter(content: content, display: scd)) { _ in }
        }
    }

    func stop() {
        lock.lock()
        let s = stream
        stream = nil
        running = false
        latest = nil
        history.removeAll()
        lock.unlock()
        s?.stopCapture { _ in }
    }

    // MARK: SCStreamOutput

    func stream(_ stream: SCStream, didOutputSampleBuffer sb: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sb.isValid else { return }
        guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sb, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
              let info = attachments.first,
              let raw = info[.status] as? Int, let status = SCFrameStatus(rawValue: raw), status == .complete,
              let pb = CMSampleBufferGetImageBuffer(sb) else { return }
        var at = nowMs()
        if let mach = info[.displayTime] as? UInt64 { at = Self.machToMs(mach) }
        let grid = Self.grid(of: pb)
        lock.lock()
        guard let d = display, self.stream === stream else { lock.unlock(); return }
        frameCounter += 1
        latest = HeldFrame(buffer: pb, frameId: frameCounter, capturedAt: at, display: d)
        if let grid { history.add(frameId: frameCounter, grid: grid) }
        lock.unlock()
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        lock.lock()
        let mine = self.stream === stream
        if mine { self.stream = nil; running = false; latest = nil }
        lock.unlock()
        if mine { onStopped?(error.localizedDescription) }
    }

    private static let timebase: mach_timebase_info_data_t = {
        var t = mach_timebase_info_data_t()
        mach_timebase_info(&t)
        return t
    }()

    static func machToMs(_ t: UInt64) -> Double {
        Double(t) * Double(timebase.numer) / Double(timebase.denom) / 1_000_000
    }

    static func grid(of pb: CVPixelBuffer) -> LumaGrid? {
        guard CVPixelBufferGetPixelFormatType(pb) == kCVPixelFormatType_32BGRA else { return nil }
        CVPixelBufferLockBaseAddress(pb, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(pb, .readOnly) }
        guard let base = CVPixelBufferGetBaseAddress(pb) else { return nil }
        let w = CVPixelBufferGetWidth(pb), h = CVPixelBufferGetHeight(pb)
        let gw = gridWidth, gh = max(1, Int((Double(gridWidth) * Double(h) / Double(max(1, w))).rounded()))
        return LumaGrid.fromBGRA(base.assumingMemoryBound(to: UInt8.self), width: w, height: h,
                                 bytesPerRow: CVPixelBufferGetBytesPerRow(pb), gridWidth: gw, gridHeight: gh, step: 3)
    }

    // MARK: capture.frame

    struct FrameRequest {
        var maxSide = 1440
        var quality = 0.7
        var zoom: Region?
        var ifChangedSince: Int?
    }

    /// Answers capture.frame from the latest frame (waiting briefly for the first one after a start), or from a
    /// one-shot screenshot when no stream runs.
    func frame(_ req: FrameRequest, completion: @escaping (Result<JSON, DiveError>) -> Void) {
        encodeQueue.async { [self] in
            if isRunning {
                let deadline = nowMs() + 1000
                var held = lock.locked { latest }
                while held == nil && nowMs() < deadline && isRunning {
                    usleep(10_000)
                    held = lock.locked { latest }
                }
                guard let f = held else {
                    completion(.failure(DiveError(.noCapture, "no frame has arrived yet")))
                    return
                }
                completion(encode(f, req))
                return
            }
            oneShot(req, completion: completion)
        }
    }

    private func encode(_ f: HeldFrame, _ req: FrameRequest) -> Result<JSON, DiveError> {
        let now = nowMs()
        let d = f.display
        guard let plan = FrameMath.plan(display: d.region, zoom: req.zoom, maxSide: req.maxSide) else {
            return .failure(DiveError(.badRequest, "zoom is outside the captured display"))
        }
        var out: [String: JSON] = [
            "frameId": .num(f.frameId), "capturedAt": .num((f.capturedAt * 10).rounded() / 10),
            "ageMs": .num(max(0, (now - f.capturedAt).rounded())),
            "displayId": .num(Int(d.id)), "pointsW": .num(plan.region.w), "pointsH": .num(plan.region.h),
            "width": .num(plan.width), "height": .num(plan.height), "scale": .num(plan.scale),
        ]
        if let since = req.ifChangedSince {
            if since == f.frameId {
                out["changed"] = false
                return .success(.object(out))
            }
            if let old = grid(for: since), let cur = grid(for: f.frameId) {
                out["changedRegions"] = .array(detector.regions(old, cur, bounds: d.region).map { $0.json })
            }
        }
        out["changed"] = true
        let image = CIImage(cvPixelBuffer: f.buffer)
        guard let jpeg = jpeg(image, pixelsPerPoint: image.extent.width / d.bounds.width, display: d, plan: plan, quality: req.quality) else {
            return .failure(DiveError(.internal, "could not encode the frame"))
        }
        out["jpeg"] = .string(jpeg.base64EncodedString())
        out["bytes"] = .num(jpeg.count)
        out["encodeMs"] = .num((nowMs() - now).rounded())
        return .success(.object(out))
    }

    private func jpeg(_ image: CIImage, pixelsPerPoint ppp: CGFloat, display d: DisplayInfo, plan: FrameMath.Plan, quality: Double) -> Data? {
        let r = plan.region
        let crop = CGRect(x: (r.x - d.bounds.minX) * ppp,
                          y: image.extent.height - (r.y - d.bounds.minY + r.h) * ppp,
                          width: r.w * ppp, height: r.h * ppp)
        var img = image.cropped(to: crop).transformed(by: CGAffineTransform(translationX: -crop.minX, y: -crop.minY))
        let s = CGFloat(plan.width) / crop.width
        if abs(s - 1) > 0.001 {
            img = img.applyingFilter("CILanczosScaleTransform", parameters: [kCIInputScaleKey: s, kCIInputAspectRatioKey: (CGFloat(plan.height) / crop.height) / s])
        }
        let target = CGRect(x: 0, y: 0, width: plan.width, height: plan.height)
        guard let cg = ciContext.createCGImage(img, from: target, format: .RGBA8, colorSpace: CGColorSpace(name: CGColorSpace.sRGB)) else { return nil }
        let data = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
        CGImageDestinationAddImage(dest, cg, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return data as Data
    }

    private func oneShot(_ req: FrameRequest, completion: @escaping (Result<JSON, DiveError>) -> Void) {
        guard #available(macOS 14.0, *) else {
            completion(.failure(DiveError(.noCapture, "no capture session is running")))
            return
        }
        let displayId = CGMainDisplayID()
        let d = DisplayInfo.info(displayId)
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { [self] content, error in
            guard let content, let scd = content.displays.first(where: { $0.displayID == displayId }) else {
                completion(.failure(DiveError(.noCapture, "Screen Recording is not available: \(error?.localizedDescription ?? "no display")")))
                return
            }
            let config = SCStreamConfiguration()
            config.width = Int(Double(scd.width) * d.scale)
            config.height = Int(Double(scd.height) * d.scale)
            config.showsCursor = false
            config.pixelFormat = kCVPixelFormatType_32BGRA
            SCScreenshotManager.captureImage(contentFilter: makeFilter(content: content, display: scd), configuration: config) { cg, error in
                self.encodeQueue.async {
                    guard let cg else {
                        completion(.failure(DiveError(.noCapture, "screenshot failed: \(error?.localizedDescription ?? "unknown")")))
                        return
                    }
                    let at = nowMs()
                    guard let plan = FrameMath.plan(display: d.region, zoom: req.zoom, maxSide: req.maxSide) else {
                        completion(.failure(DiveError(.badRequest, "zoom is outside the display")))
                        return
                    }
                    let image = CIImage(cgImage: cg)
                    guard let jpeg = self.jpeg(image, pixelsPerPoint: image.extent.width / d.bounds.width, display: d, plan: plan, quality: req.quality) else {
                        completion(.failure(DiveError(.internal, "could not encode the screenshot")))
                        return
                    }
                    completion(.success([
                        "frameId": 0, "capturedAt": .num(at.rounded()), "ageMs": 0, "displayId": .num(Int(d.id)),
                        "pointsW": .num(plan.region.w), "pointsH": .num(plan.region.h), "width": .num(plan.width), "height": .num(plan.height),
                        "scale": .num(plan.scale), "changed": true, "oneShot": true, "jpeg": .string(jpeg.base64EncodedString()), "bytes": .num(jpeg.count),
                    ]))
                }
            }
        }
    }
}

extension NSLock {
    func locked<T>(_ body: () -> T) -> T {
        lock(); defer { unlock() }
        return body()
    }
}
