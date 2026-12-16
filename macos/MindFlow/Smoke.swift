#if MINDFLOW_SMOKE
// From the repository root, in a logged-in macOS GUI session:
// d=$(mktemp -d)
// xcrun swiftc -target "$(uname -m)-apple-macosx13.0" -D MINDFLOW_SMOKE macos/MindFlow/*.swift -framework AppKit -framework WebKit -o "$d/Smoke"
// HOME="$d" CFFIXED_USER_HOME="$d" "$d/Smoke"
import AppKit
import Network
import WebKit

enum Smoke {
    private static let listener: NWListener = {
        let config = NWParameters.tcp
        config.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        return try! NWListener(using: config)
    }()
    static var serverURL: URL { URL(string: "http://127.0.0.1:\(listener.port!.rawValue)/")! }
    private static var probes = 0
    private static var pages = 0

    private static func serve(_ client: NWConnection) {
        client.start(queue: .main)
        client.receive(minimumIncompleteLength: 14, maximumLength: 8192) { data, _, _, _ in
            let request = String(decoding: data ?? Data(), as: UTF8.self)
            var status = "200 OK"
            let body: String
            let type: String
            if request.hasPrefix("GET /api/health ") {
                probes += 1
                type = "application/json"
                switch probes {
                case 1: body = #"{"ok":true,"service":"other"}"#
                case 2: body = #"{"ok":false,"service":"context-dock-local"}"#
                case 3:
                    status = "302 Found\r\nLocation: /blocked"
                    body = ""
                default: body = #"{"ok":true,"service":"context-dock-local"}"#
                }
            } else if request.hasPrefix("GET / ") {
                pages += 1
                type = "text/html"
                body = "<!doctype html><title>Fixture</title><input id='draft' value='sample'>"
            } else { fail("unexpected request") }
            let reply = "HTTP/1.1 \(status)\r\nContent-Type: \(type)\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
            client.send(content: Data(reply.utf8), completion: .contentProcessed { _ in client.cancel() })
        }
    }

    private static func fail(_ reason: String) -> Never {
        FileHandle.standardError.write(Data("FAIL: \(reason)\n".utf8))
        exit(1)
    }

    @MainActor static func run(_ app: MindFlow) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 20) { fail("timed out") }
        listener.newConnectionHandler = { serve($0) }
        listener.stateUpdateHandler = { state in
            if case .failed(let error) = state { fail(error.localizedDescription) }
            guard case .ready = state else { return }
            Task { @MainActor in
                do {
                    for _ in 1...3 {
                        app.connect()
                        while !app.canRetry { try await Task.sleep(for: .milliseconds(40)) }
                        guard pages == 0, app.web == nil, app.window.isVisible else { fail("invalid service accepted") }
                    }
                    app.connect()
                    while app.web?.isHidden != false { try await Task.sleep(for: .milliseconds(40)) }
                    guard let web = app.web, web.url == serverURL, web.title == "Fixture",
                          web.configuration.websiteDataStore.isPersistent == false,
                          app.window.isVisible, pages == 1, probes == 4 else { fail("load") }
                    _ = try await web.evaluateJavaScript("document.querySelector('#draft').value='kept'; location.href='/blocked'")
                    try await Task.sleep(for: .milliseconds(250))
                    guard web.url == serverURL, app.web === web else { fail("unexpected navigation") }
                    app.window.performClose(nil)
                    guard !app.window.isVisible else { fail("close") }
                    _ = app.applicationShouldHandleReopen(NSApp, hasVisibleWindows: false)
                    let value = try await web.evaluateJavaScript("document.querySelector('#draft').value")
                    guard app.window.isVisible, app.web === web, web.window === app.window,
                          value as? String == "kept", pages == 1 else { fail("reopen") }
                    print("PASS: rejected wrong service, retried, loaded WKWebView, reopened same window with draft")
                    listener.cancel()
                    exit(0)
                } catch { fail(error.localizedDescription) }
            }
        }
        listener.start(queue: .main)
    }
}
#endif
