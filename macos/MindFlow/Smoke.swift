#if MINDFLOW_SMOKE
// From the repository root, in a logged-in macOS GUI session:
// d=$(mktemp -d)
// xcrun swiftc -target "$(uname -m)-apple-macosx13.0" -D MINDFLOW_SMOKE macos/MindFlow/*.swift -framework AppKit -framework WebKit -o "$d/Smoke"
// HOME="$d" CFFIXED_USER_HOME="$d" "$d/Smoke"
import AppKit
import Network
import WebKit
#if MINDFLOW_SHOTS
// Optional: add -D MINDFLOW_SHOTS to save only this fixture window in $d.
import ScreenCaptureKit
#endif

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
        client.receive(minimumIncompleteLength: 22, maximumLength: 8192) { data, _, _, _ in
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
                case 4:
                    client.cancel()
                    return
                default: body = #"{"ok":true,"service":"context-dock-local"}"#
                }
            } else if request.hasPrefix("GET / ") {
                pages += 1
                type = "text/html"
                guard let html = try? String(contentsOfFile: "mindflow-hub/public/index.html", encoding: .utf8) else {
                    fail("run from the repository root")
                }
                body = html
            } else if request.hasPrefix("GET /api/events ") {
                status = "204 No Content"
                type = "text/event-stream"
                body = ""
            } else if request.hasPrefix("POST /api/request ") {
                type = "application/json"
                body = """
                {"ok":true,"output":{"hubMode":"standalone","shelf":[],"plans":[],"orcaSessions":[],
                  "catalog":{"projects":[],"hosts":[{"id":"local","label":"示例设备","online":true}],"models":[]},
                  "activePageId":"demo","pages":[{"id":"demo","title":"版本发布","customPage":true,
                    "nodes":[{"id":"root","title":"星笺 v2.4 · 发布准备","host":"local","liveState":"done","inputs":[],"outputs":[]},
                             {"id":"qa","parentId":"root","title":"离线编辑 · 回归测试","host":"local","liveState":"done","inputs":[],"outputs":[]}]}]}}
                """
            } else { fail("unexpected request") }
            let reply = "HTTP/1.1 \(status)\r\nContent-Type: \(type)\r\nContent-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n\(body)"
            client.send(content: Data(reply.utf8), completion: .contentProcessed { _ in client.cancel() })
        }
    }

    private static func fail(_ reason: String) -> Never {
        FileHandle.standardError.write(Data("FAIL: \(reason)\n".utf8))
        exit(1)
    }

    @MainActor private static func checkDrag(_ window: CanvasWindow, _ web: WKWebView) async throws -> NSPoint {
        let points = try await web.evaluateJavaScript("""
        (() => {
            const rect = s => document.querySelector(s).getBoundingClientRect();
            const plus = rect('#add-group-tab-btn'), logo = rect('.brand-mark');
            const work = rect('#ws-tabs'), add = rect('#add-ws-tab-btn'), right = rect('.top-right');
            const start = Math.max(work.right, add.right);
            const result = {
              logo:[logo.left+20,20], lightsGap:[logo.left-6,16],
              beforePlus:[plus.left-3,20], afterPlus:[plus.right+3,20],
              projectSpace:[(plus.right+innerWidth)/2,20],
              workspaceSpace:[(start+right.left)/2,work.top+work.height/2],
              canvas:[innerWidth/2,150]
            };
            for (const selector of ['#group-tabs','#ws-tabs','#add-group-tab-btn','#add-ws-tab-btn','#mf-guide','#notif-btn','#theme-toggle-btn']) {
                const r = rect(selector);
                if (r.width) result[selector] = [r.left+r.width/2,r.top+r.height/2];
            }
            return result;
        })()
        """) as! [String: [Double]]
        func point(_ name: String) -> NSPoint {
            let p = points[name]!
            return web.convert(NSPoint(x: p[0], y: web.isFlipped ? p[1] : web.bounds.height-p[1]), to: nil)
        }
        for name in points.keys {
            let expected = !name.hasPrefix("#") && name != "canvas"
            guard window.canDrag(at: point(name)) == expected else { fail("drag hit \(name) \(points)") }
            if expected {
                let count = window.dragRequests
                let event = NSEvent.mouseEvent(with: .leftMouseDown, location: point(name), modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                    context: nil, eventNumber: 1, clickCount: 1, pressure: 1)!
                window.sendEvent(event)
                guard window.dragRequests == count + 1 else { fail("drag dispatch " + name) }
            }
        }
        let space = point("workspaceSpace")
        func expect(_ script: String, _ hit: Bool) async throws {
            _ = try await web.evaluateJavaScript(script)
            for _ in 0..<40 {
                if window.canDrag(at: space) == hit { return }
                try await Task.sleep(for: .milliseconds(20))
            }
            fail("drag after " + script)
        }
        try await expect("document.querySelector('#pop-menu').showPopover()", false)
        try await expect("document.querySelector('#pop-menu').hidePopover()", true)
        try await expect("""
            (() => {
                const tabs = document.querySelector('#ws-tabs');
                const probe = tabs.querySelector('.ws-tab').cloneNode(true);
                probe.id = 'smoke-probe';
                probe.style.minWidth = '1800px';
                tabs.append(probe);
                tabs.scrollLeft = 400;
            })()
        """, false)
        guard try await web.evaluateJavaScript("document.querySelector('#ws-tabs').scrollLeft") as? Double ?? 0 > 0
            else { fail("horizontal tab scroll") }
        try await expect("document.querySelector('#smoke-probe').remove()", true)
        try await click("#ws-tabs .ws-tab.active", in: web)
        return space
    }

    @MainActor private static func checkEdges(_ web: WKWebView) async throws {
        // Measure actual screen bounds independently of the SVG transform matrix.
        let aligned = try await web.callAsyncJavaScript("""
            const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
            const stage = document.querySelector('#stage');
            for (const [deltaY, percent] of [[1,'55%'],[-1,'140%']]) {
                for (let i=0;i<16;i++) stage.dispatchEvent(new WheelEvent('wheel',
                    {bubbles:true,ctrlKey:true,deltaY,clientX:340,clientY:220}));
                await frame();
                document.querySelector('#theme-toggle-btn').click();
                await frame();
                const rect = s => document.querySelector(s).getBoundingClientRect();
                const line = rect('path[data-edge-child="qa"]');
                const a = rect('#wf-node-root'), b = rect('#wf-node-qa');
                if (document.querySelector('#zoom-readout').textContent !== percent ||
                    Math.abs(a.right-line.left)>1 || Math.abs(b.left-line.right)>1 ||
                    Math.abs(a.top+a.height/2-line.top)>1) return false;
            }
            document.querySelector('[data-action=zoom-reset]').click();
            return true;
            """, arguments: [:], in: nil, contentWorld: .page)
        guard aligned as? Bool == true else { fail("canvas edge drift after zoom") }
    }

    @MainActor private static func checkChrome(_ app: MindFlow, _ web: WKWebView) async throws {
        let window = app.window
        guard !Dashboard.isExternal(URL(string: "file:///example")!),
              !Dashboard.isExternal(URL(string: "custom://test")!),
              !Dashboard.isExternal(serverURL.appendingPathComponent("api/health")) else { fail("link policy") }
        for width in [1240, 640] {
            window.setContentSize(NSSize(width: width, height: 720))
            window.center()
            try await Task.sleep(for: .milliseconds(500))
            guard web.frame.minY == 0, web.frame.height == window.frame.height,
                  window.titlebarAppearsTransparent, window.titleVisibility == .hidden,
                  window.styleMask.contains([.fullSizeContentView, .resizable]) else { fail("title bar") }
            guard let inset = app.lastInset else { fail("missing inset") }
            for button in CanvasWindow.lights {
                guard let control = window.standardWindowButton(button), !control.isHidden,
                      !window.canDrag(at: control.convert(NSPoint(x: control.bounds.midX, y: control.bounds.midY), to: nil)),
                      control.convert(control.bounds, to: web).maxX < CGFloat(inset) else { fail("controls") }
            }
            let geometry = try await web.evaluateJavaScript("""
            (() => {
              const rect = selector => document.querySelector(selector).getBoundingClientRect();
              const logo = rect('.brand-mark'), plus = rect('#add-group-tab-btn');
              return rect('.topbar').top === 0 && innerWidth === \(width) &&
                logo.left === \(inset) && logo.right === \(inset + 116) &&
                rect('.tabs-bar-group').left >= logo.right && plus.right <= innerWidth &&
                rect('#inspector').right - rect('#ins-messages').right >= 6 &&
                plus.width > 0 && document.querySelector('.wf-node') !== null;
            })()
            """)
            guard geometry as? Bool == true else { fail("header layout \(width)") }
            let space = try await checkDrag(window, web)
            if width == 1240 {
                try await checkEdges(web)
                _ = try await web.evaluateJavaScript("""
                  document.querySelector('#theme-toggle-btn').addEventListener('click', () => {
                    window.open('https://example.invalid/test', '_blank', 'noopener')
                  }, {once:true})
                """)
            }
            for _ in 0..<2 {
                let theme = try await web.evaluateJavaScript("document.documentElement.dataset.theme") as! String
                #if MINDFLOW_SHOTS
                if #available(macOS 14.4, *) { try await capture(window, "\(theme)-\(width)") }
                #endif
                try await click("#theme-toggle-btn", in: web)
                let changed = try await web.evaluateJavaScript("document.documentElement.dataset.theme")
                guard changed as? String != theme else { fail("theme click \(width)") }
            }
            for _ in 0..<30 where app.externalLinks.isEmpty { try await Task.sleep(for: .milliseconds(20)) }
            guard app.externalLinks.map({ $0.absoluteString }) == ["https://example.invalid/test"] else { fail("external link") }
            try await click("#add-group-tab-btn", in: web)
            let focus = try await web.evaluateJavaScript("document.activeElement.id")
            guard focus as? String == "quick-group-title" else { fail("first row click/focus \(width): \(String(describing: focus))") }
            guard !window.canDrag(at: space) else { fail("modal drag") }
            if width == 1240 { _ = try await web.evaluateJavaScript("document.querySelector('#modal-backdrop').close()") }
            print("PASS: \(width) x 720, both themes, both drag strips, menu, redraw, modal, traffic lights, project button and focus")
        }
    }

    // Deliver ordinary mouse events to this test window only. No global event tap.
    @MainActor private static func click(_ selector: String, in web: WKWebView) async throws {
        let pos = try await web.evaluateJavaScript("""
          (()=>{const r=document.querySelector('\(selector)').getBoundingClientRect();
          return [r.left+r.width/2,r.top+r.height/2]})()
        """) as! [Double]
        let point = web.convert(NSPoint(x: pos[0], y: web.isFlipped ? pos[1] : web.bounds.height-pos[1]), to: nil)
        let window = web.window!
        guard (window as? CanvasWindow)?.canDrag(at: point) == false,
              let target = window.contentView?.hitTest(point), target === web || target.isDescendant(of: web) else {
            fail("native overlay intercepting " + selector)
        }
        // WK may defer a mouseDown across a focus/size change. Sending mouseUp
        // immediately can deliver it first. Wait for actual DOM delivery of each.
        for (type, name) in [(NSEvent.EventType.leftMouseDown, "mousedown"), (.leftMouseUp, "click")] {
            _ = try await web.evaluateJavaScript("""
              window.smokeDelivered = false;
              document.querySelector('\(selector)').addEventListener('\(name)', () => {
                window.smokeDelivered = true;
              }, {capture:true, once:true})
            """)
            let event = NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                context: nil, eventNumber: 1, clickCount: 1, pressure: 1)!
            if type == .leftMouseDown { target.mouseDown(with: event) }
            else { target.mouseUp(with: event) }
            for attempt in 0...80 {
                if try await web.evaluateJavaScript("window.smokeDelivered") as? Bool == true { break }
                if attempt == 80 { fail("missing \(name) on \(selector)") }
                try await Task.sleep(for: .milliseconds(20))
            }
        }
    }

    #if MINDFLOW_SHOTS
    @available(macOS 14.4, *)
    @MainActor private static func capture(_ window: NSWindow, _ name: String) async throws {
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
        try await Task.sleep(for: .milliseconds(300))
        let content = try await SCShareableContent.currentProcess
        guard let own = content.windows.first(where: { $0.windowID == window.windowNumber }) else { fail("window") }
        let filter = SCContentFilter(desktopIndependentWindow: own)
        let config = SCStreamConfiguration()
        config.width = Int(window.frame.width * window.backingScaleFactor)
        config.height = Int(window.frame.height * window.backingScaleFactor)
        config.scalesToFit = true
        config.showsCursor = false
        config.ignoreShadowsSingleWindow = true
        let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        let data = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])!
        try data.write(to: URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent(name + ".png"))
    }
    #endif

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
                    try await Task.sleep(for: .milliseconds(250))
                    guard let web = app.web, web.url == serverURL, web.title?.contains("MindFlow") == true,
                          web.configuration.websiteDataStore.isPersistent == false,
                          app.window.isVisible, pages == 1, probes == 5 else { fail("load title=\(app.web?.title ?? "" ) pages=\(pages) probes=\(probes)") }
                    try await checkChrome(app, web)
                    _ = try await web.evaluateJavaScript("document.querySelector('#quick-group-title').value='kept'; location.href='/blocked'")
                    try await Task.sleep(for: .milliseconds(250))
                    guard web.url == serverURL, app.web === web else { fail("unexpected navigation") }
                    app.window.performClose(nil)
                    guard !app.window.isVisible else { fail("close") }
                    _ = app.applicationShouldHandleReopen(NSApp, hasVisibleWindows: false)
                    let value = try await web.evaluateJavaScript("document.querySelector('#quick-group-title').value")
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
