import AppKit
import WebKit

// Read only geometry from the isolated world. Keep whole scrolling tracks in
// WebKit so that scrolling/reordering never requires synchronizing individual tabs.
@MainActor final class HeaderMap: NSObject, WKScriptMessageHandler {
    weak var page: WKWebView?
    private var width: CGFloat = 0
    private var rows: [CGRect] = []
    private var controls: [CGRect] = []

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url == Dashboard.home,
              let web = message.webView, web.url == Dashboard.home else { return }
        page = web
        rows = []
        guard let data = message.body as? [String: Any], let viewport = data["width"] as? Double,
              let boxes = data["boxes"] as? [[Double]], (2...64).contains(boxes.count),
              boxes.allSatisfy({ $0.count == 4 && $0.allSatisfy({ $0.isFinite }) }) else { return }
        let rects = boxes.map { CGRect(x: $0[0], y: $0[1], width: $0[2], height: $0[3]) }
        width = viewport
        rows = Array(rects.prefix(2))
        controls = Array(rects.dropFirst(2))
    }

    func contains(_ point: CGPoint, in window: NSWindow) -> Bool {
        guard let web = page, web.window === window, !web.isHidden, web.url == Dashboard.home,
              abs(web.bounds.width - width) < 1 else { return false }
        var p = web.convert(point, from: nil)
        if !web.isFlipped { p.y = web.bounds.height - p.y }
        return p.y >= 2 && p.y < 100 && rows.contains { $0.contains(p) }
            && !controls.contains { $0.contains(p) }
    }
}

final class CanvasWindow: NSWindow {
    var chrome: HeaderMap?
    static let lights: [NSWindow.ButtonType] = [.closeButton, .miniaturizeButton, .zoomButton]

    func canDrag(at point: NSPoint) -> Bool {
        guard attachedSheet == nil, !styleMask.contains(.fullScreen),
              chrome?.contains(point, in: self) == true else { return false }
        for type in Self.lights {
            if let button = standardWindowButton(type),
               button.convert(button.bounds, to: nil).insetBy(dx: -2, dy: -2).contains(point) { return false }
        }
        return true
    }

    #if MINDFLOW_SMOKE
    // Stop at the AppKit boundary: synthetic events must not grab the user's mouse.
    private(set) var dragRequests = 0
    override func performDrag(with event: NSEvent) { dragRequests += 1 }
    #endif

    // Use the original mouseDown synchronously. No transparent overlay intercepts
    // hover, context menus, trackpad gestures or drags that started on a tab.
    override func sendEvent(_ event: NSEvent) {
        guard event.type == .leftMouseDown, !event.modifierFlags.contains(.control),
              canDrag(at: event.locationInWindow) else { return super.sendEvent(event) }
        if event.clickCount == 2 { performZoom(nil) }
        else { performDrag(with: event) }
    }
}

extension MindFlow: NSWindowDelegate {
    private var controlInset: Int {
        guard !window.styleMask.contains(.fullScreen), let content = window.contentView else { return 10 }
        let right = CanvasWindow.lights.compactMap { window.standardWindowButton($0) }
            .map { $0.convert($0.bounds, to: content).maxX }.max() ?? 0
        return right > 0 ? Int(ceil(right)) + 14 : 86
    }

    func configureChrome(_ config: WKWebViewConfiguration) {
        // Use the same CSS and native point dimensions (the dashboard has a 1:1 viewport).
        let source = """
        if (location.href === '\(Dashboard.home.absoluteString)') {
            const style = document.createElement('style');
            style.textContent = `
              .app-shell > .topbar { padding-left:var(--mf-controls, \(controlInset)px) !important; }
              .app-shell > .topbar > .brand-mark {
                display:inline-flex !important; width:116px; flex:none; white-space:nowrap;
              }`;
            document.head.appendChild(style);

            const rows = [...document.querySelectorAll('.app-shell > :is(.topbar,.subprojects)')];
            const channel = window.webkit.messageHandlers.headerMap;
            const resize = new ResizeObserver(report);
            let last, controls = [];
            function report() {
                const blocked = document.querySelector('dialog[open], [popover]:popover-open:not(#toast), #drop-create-popover:not([hidden])');
                const boxes = [];
                if (!blocked && rows.length === 2) {
                    for (const el of [...rows, ...controls]) {
                        const {x, y, width, height} = el.getBoundingClientRect();
                        boxes.push([x, y, width, height]);
                    }
                }
                const map = {width:innerWidth, boxes};
                const key = JSON.stringify(map);
                if (key !== last) channel.postMessage(map);
                last = key;
            }
            function observe() {
                resize.disconnect();
                controls = rows.flatMap(row => [...row.querySelectorAll(
                    '.tabs-track, button, input, select, a, [role=button], [data-action]'
                )].filter(el => el.matches('.tabs-track') || !el.closest('.tabs-track')));
                for (const el of [...rows, ...controls]) resize.observe(el);
                report();
            }
            const changes = new MutationObserver(records => {
                if (records.some(r => !r.target.closest('.tabs-track'))) observe();
            });
            for (const row of rows) changes.observe(row, {subtree:true, childList:true, attributes:true, attributeFilter:['hidden','class','style']});
            const modal = new MutationObserver(report);
            document.querySelectorAll('dialog,#drop-create-popover').forEach(el => modal.observe(el, {attributes:true, attributeFilter:['open','hidden']}));
            document.addEventListener('toggle', report, true);
            window.addEventListener('resize', report);
            observe();
        }
        """
        let map = HeaderMap()
        window.chrome = map
        config.userContentController.add(map, contentWorld: .defaultClient, name: "headerMap")
        config.userContentController.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentEnd,
                                                               forMainFrameOnly: true, in: .defaultClient))
    }

    func positionChrome() {
        guard let web, !web.isHidden, web.url == Dashboard.home else { return }
        let left = controlInset
        guard left != lastInset else { return }
        lastInset = left
        let js = """
        if (location.href === '\(Dashboard.home.absoluteString)')
            document.documentElement.style.setProperty('--mf-controls','\(left)px');
        """
        web.evaluateJavaScript(js, in: nil, in: .defaultClient, completionHandler: nil)
    }

    func windowDidResize(_ notification: Notification) { positionChrome() }
    func windowDidEnterFullScreen(_ notification: Notification) { positionChrome() }
    func windowDidExitFullScreen(_ notification: Notification) { positionChrome() }
    func windowDidChangeScreen(_ notification: Notification) { positionChrome() }
}
