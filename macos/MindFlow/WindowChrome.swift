import AppKit
import WebKit

// This view occupies only the non-interactive logo, never the tabs or traffic lights.
final class BrandHandle: NSView {
    override var acceptsFirstResponder: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {
        guard let window else { return }
        if event.clickCount == 2 {
            if !window.styleMask.contains(.fullScreen) { window.performZoom(nil) }
        } else {
            window.performDrag(with: event)
        }
    }
}

extension MindFlow: NSWindowDelegate {
    private var controlInset: Int {
        guard !window.styleMask.contains(.fullScreen), let content = window.contentView else { return 10 }
        let buttons: [NSWindow.ButtonType] = [.closeButton, .miniaturizeButton, .zoomButton]
        let right = buttons.compactMap { window.standardWindowButton($0) }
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
        }
        """
        config.userContentController.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentEnd,
                                                               forMainFrameOnly: true, in: .defaultClient))
    }

    func positionChrome() {
        guard let web, !web.isHidden, web.url == Dashboard.home, let content = window.contentView else { return }
        let left = controlInset
        if brand.superview == nil { content.addSubview(brand, positioned: .above, relativeTo: web) }
        brand.frame = NSRect(x: left, y: Int(content.bounds.height) - 42, width: 116, height: 42)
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
