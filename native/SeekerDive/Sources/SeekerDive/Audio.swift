import AVFoundation
import Speech
import SeekerDiveCore

/// Microphone → speech recognition (V3-01). Nothing is written to disk: buffers go straight to the recognizer.
final class AudioListener {
    private let engine = AVAudioEngine()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var recognizer: SFSpeechRecognizer?
    private var lastLevelAt = 0.0
    private(set) var listening = false
    private let queue = DispatchQueue(label: "dev.seeker.dive.audio")

    /// Events out: (name, payload).
    var emit: ((EventName, JSON) -> Void)?

    static func recognizer(for locale: String?) -> SFSpeechRecognizer? {
        let wanted = [locale, "id-ID", "en-US"].compactMap { $0 }
        for id in wanted {
            if let r = SFSpeechRecognizer(locale: Locale(identifier: id)), r.isAvailable { return r }
        }
        return SFSpeechRecognizer()
    }

    /// Asks for microphone and speech permission (only now, when listening is first wanted).
    static func authorize(_ done: @escaping (Bool, String?) -> Void) {
        AVCaptureDevice.requestAccess(for: .audio) { mic in
            guard mic else { done(false, "Microphone access was denied"); return }
            SFSpeechRecognizer.requestAuthorization { status in
                done(status == .authorized, status == .authorized ? nil : "Speech Recognition access was denied")
            }
        }
    }

    func start(locale: String?, completion: @escaping (Result<Bool, DiveError>) -> Void) {
        queue.async { [self] in
            if listening { completion(.success(true)); return }
            Self.authorize { ok, why in
                self.queue.async {
                    guard ok else { completion(.failure(DiveError(.notTrusted, why ?? "not authorized"))); return }
                    do {
                        try self.begin(locale: locale)
                        completion(.success(true))
                    } catch let e as DiveError {
                        completion(.failure(e))
                    } catch {
                        completion(.failure(DiveError(.internal, error.localizedDescription)))
                    }
                }
            }
        }
    }

    private func begin(locale: String?) throws {
        guard let rec = Self.recognizer(for: locale) else { throw DiveError(.internal, "no speech recognizer for this locale") }
        recognizer = rec
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0 else { throw DiveError(.internal, "no microphone input") }
        newRequest()
        input.removeTap(onBus: 0)
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in
            guard let self else { return }
            self.request?.append(buffer)
            self.level(buffer)
        }
        engine.prepare()
        try engine.start()
        listening = true
    }

    private func newRequest() {
        guard let rec = recognizer else { return }
        let req = SFSpeechAudioBufferRecognitionRequest()
        req.shouldReportPartialResults = true
        if rec.supportsOnDeviceRecognition { req.requiresOnDeviceRecognition = true }
        request = req
        task = rec.recognitionTask(with: req) { [weak self] result, error in
            guard let self else { return }
            if let result {
                let text = result.bestTranscription.formattedString
                if result.isFinal {
                    self.emit?(.speechFinal, ["text": .string(text)])
                    // A recognition task ends after a final result; keep listening with a new one.
                    self.queue.async { if self.listening { self.task = nil; self.request?.endAudio(); self.newRequest() } }
                } else if !text.isEmpty {
                    self.emit?(.speechPartial, ["text": .string(text)])
                }
            } else if let error {
                let ns = error as NSError
                // 1110 "no speech detected" and cancellations are routine.
                if ns.code != 1110 && ns.code != 216 && ns.code != 301 {
                    self.emit?(.speechError, ["message": .string(error.localizedDescription)])
                }
                self.queue.async { if self.listening && self.task?.state != .running { self.newRequest() } }
            }
        }
    }

    private func level(_ buffer: AVAudioPCMBuffer) {
        let now = nowMs()
        guard now - lastLevelAt >= 100, let ch = buffer.floatChannelData?[0] else { return }
        lastLevelAt = now
        let n = Int(buffer.frameLength)
        guard n > 0 else { return }
        var sum: Float = 0
        for i in 0..<n { sum += ch[i] * ch[i] }
        let rms = sqrt(sum / Float(n))
        let db = rms > 0 ? max(-80, 20 * log10(Double(rms))) : -80
        emit?(.speechLevel, ["db": .num((db * 10).rounded() / 10)])
    }

    func stop() {
        queue.async { [self] in
            guard listening else { return }
            listening = false
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
            request?.endAudio()
            task?.cancel()
            task = nil
            request = nil
            recognizer = nil
        }
    }
}
