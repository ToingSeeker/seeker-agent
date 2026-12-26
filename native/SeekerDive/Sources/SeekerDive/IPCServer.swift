import Foundation
import Security
import SeekerDiveCore

protocol IPCServerDelegate: AnyObject {
    /// Called on the IPC queue for each authenticated request. `reply` may be called from any thread, once.
    func handle(_ request: Request, receivedAt: Double, reply: @escaping (Result<JSON, DiveError>) -> Void)
    func clientConnected(_ hello: Request)
    func clientDisconnected()
}

/// One client: framing, hello, replay guard, serialized writes.
final class ClientConnection {
    let fd: Int32
    let generation: Int
    private let writeQueue: DispatchQueue
    var readSource: DispatchSourceRead?
    var buffer = LineBuffer()
    var authenticated = false
    var messageIds = ReplayGuard()
    private(set) var closed = false
    private let closeLock = NSLock()

    init(fd: Int32, generation: Int) {
        self.fd = fd
        self.generation = generation
        self.writeQueue = DispatchQueue(label: "dev.seeker.dive.ipc.write.\(generation)", qos: .userInteractive)
    }

    var isClosed: Bool { closeLock.lock(); defer { closeLock.unlock() }; return closed }

    func write(_ data: Data) {
        writeQueue.async { [self] in
            guard !isClosed else { return }
            let ok = data.withUnsafeBytes { raw -> Bool in
                var off = 0
                while off < raw.count {
                    let n = Darwin.write(fd, raw.baseAddress! + off, raw.count - off)
                    if n > 0 { off += n; continue }
                    if n < 0 && errno == EINTR { continue }
                    return false
                }
                return true
            }
            if !ok { log("write failed: errno \(errno)"); shutdownSocket() }
        }
    }

    /// Closes after everything queued so far has been written.
    func closeAfterFlush() {
        writeQueue.async { [self] in shutdownSocket() }
    }

    /// Stops reading and writing; the read source's cancel handler closes the descriptor.
    func shutdownSocket() {
        closeLock.lock()
        let was = closed
        closed = true
        closeLock.unlock()
        guard !was else { return }
        Darwin.shutdown(fd, SHUT_RDWR)
        if let s = readSource { s.cancel() } else { Darwin.close(fd) }
    }
}

final class IPCServer {
    let queue = DispatchQueue(label: "dev.seeker.dive.ipc", qos: .userInteractive)
    weak var delegate: IPCServerDelegate?
    private var listenFD: Int32 = -1
    private var acceptSource: DispatchSourceRead?
    private var client: ClientConnection?
    private var generation = 0
    private(set) var token = ""

    enum StartError: Error, CustomStringConvertible {
        case alreadyRunning, system(String)
        var description: String {
            switch self {
            case .alreadyRunning: return "another Seeker Dive is already listening on \(Paths.socket.path)"
            case .system(let s): return s
            }
        }
    }

    /// Whether a client has said hello. Safe from any thread.
    var hasClient: Bool { queue.sync { client?.authenticated == true && client?.isClosed == false } }

    func start() throws {
        try prepareFolder()
        if Self.socketIsLive() { throw StartError.alreadyRunning }
        unlink(Paths.socket.path)
        token = try Self.randomHex(32)
        try writeToken(token)

        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw StartError.system("socket: \(String(cString: strerror(errno)))") }
        var addr = Self.address(Paths.socket.path)
        let old = umask(0o177)
        let rc = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        umask(old)
        guard rc == 0 else { close(fd); throw StartError.system("bind: \(String(cString: strerror(errno)))") }
        chmod(Paths.socket.path, 0o600)
        guard listen(fd, 4) == 0 else { close(fd); throw StartError.system("listen: \(String(cString: strerror(errno)))") }
        _ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK)
        listenFD = fd
        let src = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        src.setEventHandler { [weak self] in self?.acceptPending() }
        src.setCancelHandler { close(fd) }
        src.resume()
        acceptSource = src
        log("listening on \(Paths.socket.path)")
    }

    func stop() {
        queue.sync {
            client?.shutdownSocket()
            client = nil
            acceptSource?.cancel()
            acceptSource = nil
        }
        unlink(Paths.socket.path)
    }

    /// Sends an event to the connected client (dropped when none has said hello).
    func send(_ event: EventName, payload: JSON = .object([:])) {
        let line = Envelope.event(event, at: nowMs(), payload: payload)
        queue.async { [weak self] in
            guard let c = self?.client, c.authenticated, !c.isClosed else { return }
            c.write(line)
        }
    }

    /// Closes the connection (used when the app quits).
    func disconnect() {
        queue.sync { client?.shutdownSocket() }
    }

    // MARK: Accepting

    private func acceptPending() {
        while true {
            let fd = accept(listenFD, nil, nil)
            if fd < 0 { return }
            var uid: uid_t = 0, gid: gid_t = 0
            guard getpeereid(fd, &uid, &gid) == 0, uid == getuid() else {
                log("refused a peer of another user")
                close(fd)
                continue
            }
            _ = fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) & ~O_NONBLOCK)
            var on: Int32 = 1
            setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
            // A client that stops reading for 10 s is dropped rather than blocking every writer.
            var tv = timeval(tv_sec: 10, tv_usec: 0)
            setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
            if let c = client, !c.isClosed {
                let busy = Envelope.line(["v": 1, "ok": false, "error": ["code": "busy", "message": "another client is connected"]])
                _ = busy.withUnsafeBytes { Darwin.write(fd, $0.baseAddress!, $0.count) }
                close(fd)
                continue
            }
            generation += 1
            let conn = ClientConnection(fd: fd, generation: generation)
            client = conn
            let src = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
            src.setEventHandler { [weak self, weak conn] in
                guard let self, let conn else { return }
                self.readable(conn)
            }
            src.setCancelHandler { [weak self, weak conn] in
                close(fd)
                guard let self, let conn else { return }
                self.connectionClosed(conn)
            }
            conn.readSource = src
            src.resume()
        }
    }

    private func connectionClosed(_ conn: ClientConnection) {
        let wasAuthed = conn.authenticated
        if client === conn { client = nil }
        if wasAuthed { delegate?.clientDisconnected() }
    }

    private func readable(_ conn: ClientConnection) {
        var buf = [UInt8](repeating: 0, count: 64 * 1024)
        let n = buf.withUnsafeMutableBytes { read(conn.fd, $0.baseAddress!, $0.count) }
        if n <= 0 {
            if n < 0 && errno == EINTR { return }
            conn.shutdownSocket()
            return
        }
        let lines: [Data]
        do {
            lines = try conn.buffer.append(Data(buf[0..<n]))
        } catch {
            log("line over 256 KiB; closing")
            conn.shutdownSocket()
            return
        }
        for line in lines {
            if conn.isClosed { return }
            process(line, conn)
        }
    }

    private func process(_ line: Data, _ conn: ClientConnection) {
        let receivedAt = nowMs()
        let decoded = Envelope.decodeRequest(line)
        if !conn.authenticated {
            // The first message must be hello with the right token; anything else closes the connection.
            guard case .success(let r) = decoded, r.type == .hello, let t = r["token"]?.string,
                  Self.constantTimeEqual(t, token) else {
                var id: String?
                if case .failure(let e) = decoded { id = e.id }
                if case .success(let r) = decoded { id = r.id }
                if let id { conn.write(Envelope.error(re: id, DiveError(.unauthorized, "the first message must be hello with the token"))) }
                conn.closeAfterFlush()
                return
            }
            _ = conn.messageIds.admit(r.id)
            guard r["protocolVersion"]?.int == protocolVersion else {
                conn.write(Envelope.error(re: r.id, DiveError(.badRequest, "protocolVersion \(r["protocolVersion"]?.int ?? -1) is not supported; this companion speaks \(protocolVersion)")))
                conn.closeAfterFlush()
                return
            }
            conn.authenticated = true
            delegate?.clientConnected(r)
            dispatch(r, receivedAt: receivedAt, conn)
            return
        }
        let id: String? = {
            switch decoded {
            case .success(let r): return r.id
            case .failure(let e): return e.id
            }
        }()
        if let id, !conn.messageIds.admit(id) {
            conn.write(Envelope.error(re: id, DiveError(.duplicateMessage, "id \(id) was already used on this connection")))
            return
        }
        switch decoded {
        case .failure(let e):
            conn.write(Envelope.error(re: e.id, e.error))
        case .success(let r):
            if r.type == .hello {
                conn.write(Envelope.error(re: r.id, DiveError(.badRequest, "hello was already said")))
                return
            }
            dispatch(r, receivedAt: receivedAt, conn)
        }
    }

    private func dispatch(_ r: Request, receivedAt: Double, _ conn: ClientConnection) {
        let replied = Atomic(false)
        delegate?.handle(r, receivedAt: receivedAt) { [weak conn] result in
            guard let conn, !conn.isClosed, replied.exchange(true) == false else { return }
            switch result {
            case .success(let json): conn.write(Envelope.capped(Envelope.response(re: r.id, result: json), re: r.id))
            case .failure(let e): conn.write(Envelope.error(re: r.id, e))
            }
        }
    }

    // MARK: Files

    private func prepareFolder() throws {
        let fm = FileManager.default
        try fm.createDirectory(at: Paths.dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        chmod(Paths.dir.path, 0o700)
    }

    private func writeToken(_ t: String) throws {
        let tmp = Paths.dir.appendingPathComponent(".native.token.\(getpid())")
        unlink(tmp.path)
        let fd = open(tmp.path, O_WRONLY | O_CREAT | O_EXCL, 0o600)
        guard fd >= 0 else { throw StartError.system("token: \(String(cString: strerror(errno)))") }
        let data = Data((t + "\n").utf8)
        _ = data.withUnsafeBytes { Darwin.write(fd, $0.baseAddress!, $0.count) }
        fchmod(fd, 0o600)
        close(fd)
        guard rename(tmp.path, Paths.token.path) == 0 else { throw StartError.system("token rename: \(String(cString: strerror(errno)))") }
    }

    static func randomHex(_ bytes: Int) throws -> String {
        var b = [UInt8](repeating: 0, count: bytes)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes, &b) == errSecSuccess else { throw StartError.system("no randomness") }
        return b.map { String(format: "%02x", $0) }.joined()
    }

    static func constantTimeEqual(_ a: String, _ b: String) -> Bool {
        let x = Array(a.utf8), y = Array(b.utf8)
        guard x.count == y.count else { return false }
        var d: UInt8 = 0
        for i in 0..<x.count { d |= x[i] ^ y[i] }
        return d == 0
    }

    static func address(_ path: String) -> sockaddr_un {
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let bytes = Array(path.utf8)
        withUnsafeMutableBytes(of: &addr.sun_path) { raw in
            for (i, b) in bytes.prefix(raw.count - 1).enumerated() { raw[i] = b }
        }
        return addr
    }

    /// Whether something accepts connections on the socket path now.
    static func socketIsLive() -> Bool {
        guard FileManager.default.fileExists(atPath: Paths.socket.path) else { return false }
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return false }
        defer { close(fd) }
        var addr = address(Paths.socket.path)
        let rc = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        return rc == 0
    }
}

/// A tiny lock-protected value.
final class Atomic<T> {
    private let lock = NSLock()
    private var value: T
    init(_ v: T) { value = v }
    func get() -> T { lock.lock(); defer { lock.unlock() }; return value }
    func set(_ v: T) { lock.lock(); value = v; lock.unlock() }
    func exchange(_ v: T) -> T { lock.lock(); defer { lock.unlock() }; let old = value; value = v; return old }
    func mutate<R>(_ f: (inout T) -> R) -> R { lock.lock(); defer { lock.unlock() }; return f(&value) }
}
