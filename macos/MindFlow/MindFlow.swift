import AppKit
import WebKit

@main @MainActor
final class MindFlow: NSObject, NSApplicationDelegate {
    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1240, height: 800),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                          backing: .buffered, defer: false)
    private(set) var web: WKWebView?
    private var probe: Task<Void, Never>?
    private var starting = false
    private let status = NSStackView()
    private let heading = NSTextField(labelWithString: "")
    private let detail = NSTextField(wrappingLabelWithString: "")
    private let spinner = NSProgressIndicator()
    private lazy var retry = NSButton(title: "重试连接", target: self, action: #selector(connect))
    #if MINDFLOW_SMOKE
    var canRetry: Bool { !retry.isHidden }
    var externalLinks: [URL] = []
    #endif
    let downloads = Downloads()
    let brand = BrandHandle()
    var lastInset: Int?

    static func main() {
        let app = NSApplication.shared
        let delegate = MindFlow()
        app.setActivationPolicy(.regular)
        app.delegate = delegate
        withExtendedLifetime(delegate) { app.run() }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        installMenus()
        window.title = "MindFlow"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.titlebarSeparatorStyle = .none
        window.collectionBehavior.insert(.fullScreenPrimary)
        window.delegate = self
        window.isReleasedWhenClosed = false
        window.minSize = NSSize(width: 640, height: 460)
        window.center()
        let parent = window.contentView!
        let icon = NSImageView(image: NSApp.applicationIconImage)
        icon.imageScaling = .scaleProportionallyUpOrDown
        heading.font = .systemFont(ofSize: 22, weight: .semibold)
        detail.textColor = .secondaryLabelColor
        detail.alignment = .center
        spinner.style = .spinning
        spinner.controlSize = .small
        retry.keyEquivalent = "\r"
        status.orientation = .vertical
        status.alignment = .centerX
        status.spacing = 14
        status.translatesAutoresizingMaskIntoConstraints = false
        for view in [icon, heading, detail, spinner, retry] as [NSView] { status.addArrangedSubview(view) }
        parent.addSubview(status)
        NSLayoutConstraint.activate([
            status.centerXAnchor.constraint(equalTo: parent.centerXAnchor),
            status.centerYAnchor.constraint(equalTo: parent.centerYAnchor),
            icon.widthAnchor.constraint(equalToConstant: 84), icon.heightAnchor.constraint(equalToConstant: 84),
            detail.widthAnchor.constraint(equalToConstant: 400)
        ])
        #if MINDFLOW_SMOKE
        Smoke.run(self)
        #else
        connect()
        NSApp.activate(ignoringOtherApps: true)
        #endif
    }

    @objc func showWindow() {
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        if let web, !web.isHidden { window.makeFirstResponder(web) }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        if !flag && web == nil && probe == nil { connect() }
        else { showWindow() }
        return false
    }

    private func showStatus(_ failure: String? = nil) {
        status.isHidden = false
        heading.stringValue = failure == nil ? "正在打开 MindFlow" : "无法打开 MindFlow"
        detail.stringValue = failure ?? "正在连接本机 ContextDock…"
        retry.isHidden = failure == nil
        spinner.isHidden = failure != nil
        if failure == nil { spinner.startAnimation(nil) }
        else { spinner.stopAnimation(nil) }
    }

    @objc func connect() {
        showWindow()
        probe?.cancel()
        detachPage()
        showStatus()
        probe = Task {
            do {
                try await Dashboard.check()
                guard !Task.isCancelled else { return }
                probe = nil
                loadPage()
            } catch {
                guard !Task.isCancelled else { return }
                probe = nil
                showStatus((error as? Dashboard.Failure ?? .unavailable).localizedDescription)
            }
        }
    }

    private func loadPage() {
        let config = WKWebViewConfiguration()
        #if MINDFLOW_SMOKE
        config.websiteDataStore = .nonPersistent()
        #endif
        configureChrome(config)
        let page = WKWebView(frame: window.contentView!.bounds, configuration: config)
        page.autoresizingMask = [.width, .height]
        page.navigationDelegate = self
        page.uiDelegate = self
        page.isHidden = true
        window.contentView!.addSubview(page)
        web = page
        starting = true
        page.load(URLRequest(url: Dashboard.home, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15))
    }

    private func detachPage() {
        starting = false
        brand.removeFromSuperview()
        lastInset = nil
        web?.navigationDelegate = nil
        web?.uiDelegate = nil
        web?.stopLoading()
        web?.removeFromSuperview()
        web = nil
    }

    @objc private func openInBrowser() {
        Task {
            do {
                try await Dashboard.check()
                NSWorkspace.shared.open(Dashboard.home)
            } catch {
                let alert = NSAlert()
                alert.messageText = "无法在浏览器中打开"
                alert.informativeText = (error as? Dashboard.Failure ?? .unavailable).localizedDescription
                showWindow()
                _ = await alert.beginSheetModal(for: window)
            }
        }
    }

    private func installMenus() {
        let bar = NSMenu()
        func menu(_ title: String) -> NSMenu {
            let item = NSMenuItem()
            bar.addItem(item)
            let result = NSMenu(title: title)
            item.submenu = result
            return result
        }
        let app = menu("MindFlow")
        app.addItem(withTitle: "关于 MindFlow", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(withTitle: "隐藏 MindFlow", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        app.addItem(withTitle: "退出 MindFlow", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let file = menu("文件")
        file.addItem(withTitle: "在浏览器中打开", action: #selector(openInBrowser), keyEquivalent: "o").target = self
        file.addItem(withTitle: "重新加载", action: #selector(connect), keyEquivalent: "r").target = self
        file.addItem(.separator())
        file.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        let edit = menu("编辑")
        edit.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        edit.addItem(.separator())
        edit.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        let windows = menu("窗口")
        windows.addItem(withTitle: "最小化", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windows.addItem(withTitle: "缩放", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        windows.addItem(withTitle: "显示 MindFlow", action: #selector(showWindow), keyEquivalent: "1").target = self
        NSApp.windowsMenu = windows
        NSApp.mainMenu = bar
    }
}

extension MindFlow: WKNavigationDelegate {
    func routeExternal(_ page: WKWebView, _ action: WKNavigationAction) {
        guard page === web, !page.isHidden, page.url == Dashboard.home, action.sourceFrame.isMainFrame,
              action.navigationType == .linkActivated || action.targetFrame == nil,
              let url = action.request.url, Dashboard.isExternal(url) else { return }
        #if MINDFLOW_SMOKE
        externalLinks.append(url)
        #else
        NSWorkspace.shared.open(url)
        #endif
    }

    func webView(_ page: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard page === web, let url = action.request.url else { return decisionHandler(.cancel) }
        if starting, action.targetFrame?.isMainFrame == true, url == Dashboard.home {
            starting = false
            return decisionHandler(.allow)
        }
        // No subframe, custom scheme, scripted redirect or arbitrary local route.
        if !page.isHidden, action.sourceFrame.isMainFrame, page.url == Dashboard.home {
            if action.shouldPerformDownload && Dashboard.isDownload(url) {
                return decisionHandler(.download)
            }
            routeExternal(page, action)
        }
        decisionHandler(.cancel)
    }

    func webView(_ page: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard page === web, response.isForMainFrame, response.response.url == Dashboard.home,
              (response.response as? HTTPURLResponse)?.statusCode == 200,
              response.response.mimeType == "text/html" else {
            decisionHandler(.cancel)
            return failed(page)
        }
        decisionHandler(.allow)
    }

    func webView(_ page: WKWebView, didReceiveServerRedirectForProvisionalNavigation navigation: WKNavigation!) {
        failed(page)
    }

    func webView(_ page: WKWebView, didFinish navigation: WKNavigation!) {
        guard page === web, page.url == Dashboard.home else { return }
        let features = """
        CSS.supports('color', 'light-dark(black, white)') &&
        typeof HTMLElement.prototype.showPopover === 'function' &&
        typeof HTMLElement.prototype.hidePopover === 'function'
        """
        page.evaluateJavaScript(features, in: nil, in: .defaultClient) { [weak self, weak page] result in
            guard let self, let page, page === self.web else { return }
            guard (try? result.get() as? Bool) == true else {
                self.detachPage()
                self.showStatus("当前 WebKit 不支持画布所需的配色或弹出菜单。请更新 Safari 或 macOS，或选择「文件」中的「在浏览器中打开」。")
                return
            }
            self.spinner.stopAnimation(nil)
            self.status.isHidden = true
            page.isHidden = false
            self.positionChrome()
            self.window.makeFirstResponder(page)
        }
    }

    private func failed(_ page: WKWebView) {
        guard page === web else { return }
        detachPage()
        showStatus("本机画布加载失败。请检查 Dashboard 和原安装仓库，运行 node scripts/setup-macos.mjs --doctor 诊断。")
    }

    func webView(_ page: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed(page) }
    func webView(_ page: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        failed(page)
    }
    func webViewWebContentProcessDidTerminate(_ page: WKWebView) { failed(page) }

    func webView(_ page: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = downloads
    }
}
