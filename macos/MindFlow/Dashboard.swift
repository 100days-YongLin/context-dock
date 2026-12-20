import Foundation

// A loopback health probe, never a script launcher. A different process may own
// the port, so neither redirects nor an arbitrary 200 response are sufficient.
enum Dashboard {
    #if MINDFLOW_SMOKE
    static let home = Smoke.serverURL
    #else
    static let home = URL(string: "http://127.0.0.1:18960/")!
    #endif

    private struct Health: Decodable {
        let ok: Bool
        let service: String
    }

    private final class DirectOnly: NSObject, URLSessionTaskDelegate {
        func urlSession(_ session: URLSession, task: URLSessionTask,
                        willPerformHTTPRedirection response: HTTPURLResponse,
                        newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
            completionHandler(nil)
        }
    }

    enum Failure: LocalizedError {
        case unexpected, unavailable
        var errorDescription: String? {
            switch self {
            case .unexpected: return "本机端口返回了其他服务或无效响应。为保护工作区，已停止加载。"
            case .unavailable: return "请检查本机 Dashboard 是否在运行，原安装仓库是否仍在原位。可在原仓库中运行 node scripts/setup-macos.mjs --doctor 诊断。"
            }
        }
    }

    static func check() async throws {
        try await check(probe: probe)
    }

    static func check(probe: () async throws -> Void) async throws {
        // A refused loopback connection can become ready as soon as launchd
        // finishes starting the server. Keep the original 350/1250 ms checks.
        let start = ContinuousClock.now
        var attempts = 0
        let checkpoints = [75, 175, 350, 500, 700, 950, 1250]
        while true {
            try Task.checkCancellation()
            attempts += 1
            do { return try await probe() }
            catch let error as URLError {
                switch error.code {
                case .cannotConnectToHost:
                    let elapsed = start.duration(to: .now)
                    guard let next = checkpoints.first(where: { .milliseconds($0) > elapsed }) else { throw error }
                    try await Task.sleep(until: start + .milliseconds(next), clock: .continuous)
                case .networkConnectionLost, .timedOut:
                    guard attempts < 3 else { throw error }
                    try await Task.sleep(for: .milliseconds(attempts == 1 ? 350 : 900))
                default:
                    throw error
                }
            }
        }
    }

    private static func probe() async throws {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 2
        config.timeoutIntervalForResource = 3
        config.urlCredentialStorage = nil
        config.urlCache = nil
        let session = URLSession(configuration: config, delegate: DirectOnly(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let url = home.appendingPathComponent("api/health")
        let (bytes, response) = try await session.bytes(from: url)
        guard let http = response as? HTTPURLResponse, http.statusCode == 200,
              http.url == url else { throw Failure.unexpected }
        var data = Data()
        for try await byte in bytes {
            guard data.count < 4096 else { throw Failure.unexpected }
            data.append(byte)
        }
        guard let health = try? JSONDecoder().decode(Health.self, from: data),
              health.ok, health.service == "context-dock-local" else { throw Failure.unexpected }
    }

    static func isExternal(_ url: URL) -> Bool {
        guard ["https", "http"].contains(url.scheme?.lowercased()),
              let host = url.host, !host.isEmpty, url.user == nil, url.password == nil else { return false }
        return host != home.host || url.port != home.port
    }

    static func isDownload(_ url: URL) -> Bool {
        if url.scheme == "data" { return true }
        if url.scheme == "blob" { return url.absoluteString.hasPrefix("blob:" + home.absoluteString) }
        return url.absoluteString.hasPrefix(home.absoluteString)
    }
}
